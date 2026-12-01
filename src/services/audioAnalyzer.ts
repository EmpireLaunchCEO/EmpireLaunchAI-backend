import ffmpeg from 'fluent-ffmpeg';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SilenceRegion {
  start: number;    // seconds
  end: number;      // seconds
  duration: number; // seconds
}

export interface NoiseSpike {
  start: number;       // seconds
  end: number;         // seconds
  peakDb: number;      // approximate peak dB above mean
  probableCause: 'no-speech' | 'drowned-speech';
}

/**
 * WHY the sound could not be pulled out of a clip. "No sound track" is the one a
 * client can actually answer ("is it muted?"); the other two are ours.
 */
export type AudioExtractFailureReason = 'file_missing' | 'no_audio_stream' | 'extraction_failed';

export interface AudioExtractFailure {
  ok: false;
  reason: AudioExtractFailureReason;
  /** Exactly what happened — written to the log and to the record. */
  detail: string;
}

export type AudioExtractOutcome = { ok: true; path: string } | AudioExtractFailure;

// ─── Audio Analyzer ─────────────────────────────────────────────────────────

/**
 * Audio analysis utilities: silence detection and audio extraction.
 * Uses FFmpeg's silencedetect filter for pause detection.
 */
export class AudioAnalyzer {
  private tempDir: string;

  constructor() {
    this.tempDir = path.join(process.cwd(), 'temp', 'audio');
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * Extract the sound track, and say WHY when it cannot.
   *
   * The clip is probed FIRST: a file with no audio stream at all (muted, or a
   * silent screen recording) is not an ffmpeg failure and must not be reported
   * as one — it is a clip with no sound, which is a question for the client.
   */
  async extractAudioDetailed(videoPath: string): Promise<AudioExtractOutcome> {
    if (!fs.existsSync(videoPath)) {
      return this.fail('file_missing', `The clip is not on disk: ${videoPath}`);
    }

    const probe = await new Promise<{ streams?: any[]; error?: string }>((resolve) => {
      ffmpeg.ffprobe(videoPath, (err, data) => {
        if (err) resolve({ error: err.message });
        else resolve({ streams: data?.streams || [] });
      });
    });

    if (probe.error) {
      return this.fail('extraction_failed', `The clip could not be read: ${probe.error}`);
    }

    const audioStreams = (probe.streams || []).filter((s: any) => s.codec_type === 'audio');
    if (audioStreams.length === 0) {
      return this.fail('no_audio_stream', `The clip has no sound track at all (${(probe.streams || []).length} stream(s), none of them audio)`);
    }

    const outputPath = path.join(this.tempDir, `audio_${uuidv4().slice(0, 8)}.mp3`);

    return new Promise<AudioExtractOutcome>((resolve) => {
      ffmpeg(videoPath)
        .outputOptions([
          '-vn',           // No video
          '-acodec', 'libmp3lame',
          '-ar', '16000',  // 16kHz mono (good enough for Whisper)
          '-ac', '1',
          '-q:a', '4',
        ])
        .on('end', () => {
          const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
          if (size === 0) {
            resolve(this.fail('extraction_failed', `ffmpeg reported success but wrote an empty audio file: ${outputPath}`));
            return;
          }
          console.log(`[AudioAnalyzer] Extracted audio: ${outputPath} (${size} bytes)`);
          resolve({ ok: true, path: outputPath });
        })
        .on('error', (err) => {
          resolve(this.fail('extraction_failed', `ffmpeg could not extract the sound: ${err.message}`));
        })
        .save(outputPath);
    });
  }

  private fail(reason: AudioExtractFailureReason, detail: string): AudioExtractFailure {
    console.error(`[AudioAnalyzer] ${reason}: ${detail}`);
    return { ok: false, reason, detail };
  }

  /**
   * Extract audio track from a video file.
   * Returns path to extracted MP3 file, or null — use `extractAudioDetailed`
   * when the reason matters.
   */
  async extractAudio(videoPath: string): Promise<string | null> {
    const outcome = await this.extractAudioDetailed(videoPath);
    return outcome.ok ? outcome.path : null;
  }

  /**
   * Detect silence regions in an audio file using FFmpeg silencedetect.
   * Returns regions of silence/pauses > minDuration seconds.
   */
  async detectSilences(audioPath: string, minDuration: number = 1.5): Promise<SilenceRegion[]> {
    if (!fs.existsSync(audioPath)) {
      console.warn(`[AudioAnalyzer] Audio not found: ${audioPath}`);
      return [];
    }

    return new Promise((resolve) => {
      const regions: SilenceRegion[] = [];
      let stderr = '';

      ffmpeg(audioPath)
        .audioFilters(`silencedetect=n=-30dB:d=${minDuration}`)
        .outputOptions(['-f', 'null'])
        .output('/dev/null')
        .on('stderr', (line) => {
          stderr += line + '\n';
        })
        .on('end', () => {
          // Parse FFmpeg silencedetect output:
          // [silencedetect @ ...] silence_start: 1.5
          // [silencedetect @ ...] silence_end: 3.2 | silence_duration: 1.7
          const lines = stderr.split('\n');
          let currentStart: number | null = null;

          for (const line of lines) {
            const startMatch = line.match(/silence_start:\s*([\d.]+)/);
            if (startMatch) {
              currentStart = parseFloat(startMatch[1]);
            }

            const endMatch = line.match(/silence_end:\s*([\d.]+)/);
            const durMatch = line.match(/silence_duration:\s*([\d.]+)/);
            if (endMatch && currentStart !== null) {
              const end = parseFloat(endMatch[1]);
              const duration = durMatch ? parseFloat(durMatch[1]) : end - currentStart;
              regions.push({ start: currentStart, end, duration });
              currentStart = null;
            }
          }

          console.log(`[AudioAnalyzer] Detected ${regions.length} silences >${minDuration}s`);
          resolve(regions);
        })
        .on('error', (err) => {
          console.warn('[AudioAnalyzer] Silence detection failed:', err.message);
          // Try to parse whatever we got from stderr
          resolve(regions);
        })
        .run();
    });
  }

  /**
   * Detect background noise spikes (screams, barks, slams, sirens).
   *
   * Strategy: volume-spike + speech-gap cross-reference.
   *   1. Get per-second RMS levels via FFmpeg astats filter
   *   2. Flag chunks where RMS > 3x the median RMS
   *   3. Cross-reference with Whisper word timestamps:
   *      - no-speech: loud chunk has zero word overlap → pure noise
   *      - drowned-speech: loud chunk overlaps low-confidence words (<0.5)
   */
  async detectNoiseSpikes(
    audioPath: string,
    words: Array<{ start: number; end: number; confidence: number }>,
  ): Promise<NoiseSpike[]> {
    if (!fs.existsSync(audioPath)) {
      console.warn(`[AudioAnalyzer] Audio not found: ${audioPath}`);
      return [];
    }

    // 1. Get per-second RMS levels via FFmpeg astats
    interface RmsChunk { time: number; rms: number }
    const chunks: RmsChunk[] = [];

    try {
      await new Promise<void>((resolve) => {
        let stderr = '';
        ffmpeg(audioPath)
          .audioFilters('astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level')
          .outputOptions(['-f', 'null'])
          .output('/dev/null')
          .on('stderr', (line) => { stderr += line + '\n'; })
          .on('end', () => {
            // Parse: frame:N pts:X pts_time:T \n lavfi.astats.Overall.RMS_level=-25.3
            const lines = stderr.split('\n');
            let currentTime = -1;
            for (const line of lines) {
              const timeMatch = line.match(/pts_time:([\d.]+)/);
              if (timeMatch) {
                currentTime = parseFloat(timeMatch[1]);
              }
              const rmsMatch = line.match(/RMS_level=([\-\d.]+)/);
              if (rmsMatch && currentTime >= 0) {
                const rms = parseFloat(rmsMatch[1]);
                if (!isNaN(rms)) {
                  chunks.push({ time: currentTime, rms });
                }
              }
            }
            resolve();
          })
          .on('error', () => resolve())
          .run();
      });
    } catch {
      console.warn('[AudioAnalyzer] Noise spike detection failed — astats unavailable');
      return [];
    }

    if (chunks.length < 4) return []; // Too few chunks to analyze

    // 2. Compute median RMS, flag chunks >3x median
    const sortedRms = [...chunks].map(c => c.rms).sort((a, b) => a - b);
    const medianRms = sortedRms[Math.floor(sortedRms.length / 2)];

    // RMS is in dB (negative values). "3x louder" ≈ +10dB above median.
    // Use a threshold of median + 10dB to catch significant spikes.
    const threshold = medianRms + 10;

    const flagged = chunks
      .map((c, i) => ({ ...c, index: i, flagged: c.rms > threshold }))
      .filter(c => c.flagged);

    if (flagged.length === 0) return [];

    // 3. Merge adjacent flagged chunks into contiguous noise regions
    const regions: Array<{ start: number; end: number; peakRms: number }> = [];
    let currentRegion = { start: flagged[0].time, end: flagged[0].time + 1, peakRms: flagged[0].rms };

    for (let i = 1; i < flagged.length; i++) {
      if (flagged[i].time <= currentRegion.end + 0.5) {
        // Adjacent or close — merge
        currentRegion.end = flagged[i].time + 1;
        currentRegion.peakRms = Math.max(currentRegion.peakRms, flagged[i].rms);
      } else {
        regions.push({ ...currentRegion });
        currentRegion = { start: flagged[i].time, end: flagged[i].time + 1, peakRms: flagged[i].rms };
      }
    }
    regions.push(currentRegion);

    // 4. Cross-reference with Whisper words
    const spikes: NoiseSpike[] = [];
    for (const region of regions) {
      // Filter to noise-only: regions shorter than 3 seconds
      const duration = region.end - region.start;
      if (duration > 3) continue; // Too long — probably not a transient noise

      // Check word overlap
      const overlappingWords = words.filter(w =>
        w.end >= region.start - 0.1 && w.start <= region.end + 0.1,
      );

      if (overlappingWords.length === 0) {
        // No speech in this region — pure noise
        spikes.push({
          start: region.start,
          end: region.end,
          peakDb: Math.round(region.peakRms - medianRms),
          probableCause: 'no-speech',
        });
      } else {
        // Check if overlapping words are low-confidence (< 0.5)
        const allLowConfidence = overlappingWords.every(w => w.confidence < 0.5);
        if (allLowConfidence && overlappingWords.length <= 3) {
          spikes.push({
            start: Math.min(region.start, overlappingWords[0].start),
            end: Math.max(region.end, overlappingWords[overlappingWords.length - 1].end),
            peakDb: Math.round(region.peakRms - medianRms),
            probableCause: 'drowned-speech',
          });
        }
      }
    }

    console.log(`[AudioAnalyzer] Detected ${spikes.length} noise spikes (${spikes.filter(s => s.probableCause === 'no-speech').length} no-speech, ${spikes.filter(s => s.probableCause === 'drowned-speech').length} drowned-speech)`);
    return spikes;
  }

  /**
   * Get video duration in seconds via FFprobe.
   */
  async getDuration(videoPath: string): Promise<number> {
    return new Promise((resolve) => {
      ffmpeg.ffprobe(videoPath, (err, metadata) => {
        if (err || !metadata?.format?.duration) {
          resolve(0);
        } else {
          resolve(metadata.format.duration);
        }
      });
    });
  }

  /** Clean up temp audio files. */
  cleanup(audioPath: string): void {
    try {
      if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
    } catch {}
  }
}

export const audioAnalyzer = new AudioAnalyzer();
