import ffmpeg from 'fluent-ffmpeg';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { transcriptionService, WordTimestamp } from './transcriptionService.js';
import { audioAnalyzer, SilenceRegion, NoiseSpike } from './audioAnalyzer.js';
import { r2Storage } from './r2StorageService.js';
import { reasoningEngine } from './reasoningEngine.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface EditDecision {
  type: 'cut' | 'trim';
  cutStart: number;  // seconds — start of region to remove
  cutEnd: number;    // seconds — end of region to remove
  reason: string;    // human-readable reason
}

interface FillerCandidate {
  wordIndex: number;   // index into words[] for single-word filler
  endIndex: number;    // index of last word (same as wordIndex for singles; +1 for bigrams)
  text: string;        // the candidate word/phrase
  context: string;     // ±5 words of surrounding context
}

/**
 * Every way an edit can fail to read the clip. A failure must name its cause, so
 * the record and the log say which of these it was instead of one sentence that
 * fits none of them.
 */
export type CleanupFailureReason =
  | 'file_missing'
  | 'no_audio_stream'
  | 'extraction_failed'
  | 'key_missing'
  | 'audio_missing'
  | 'provider_rejected'
  | 'empty_transcript'
  | 'unreachable'
  | 'apply_failed'
  | 'unknown';

/** Plain words for the record, one per cause. */
export function cleanupFailureLabel(reason: CleanupFailureReason): string {
  switch (reason) {
    case 'file_missing':
      return 'the uploaded clip could not be found on the server';
    case 'no_audio_stream':
      return 'that clip has no sound track';
    case 'extraction_failed':
      return 'the sound could not be pulled out of that clip';
    case 'key_missing':
      return 'this server cannot transcribe audio yet (no transcription key)';
    case 'audio_missing':
      return 'the extracted sound file went missing before it was read';
    case 'provider_rejected':
      return 'the transcription service refused the request';
    case 'empty_transcript':
      return 'no words were heard in that clip';
    case 'unreachable':
      return 'the transcription service could not be reached';
    case 'apply_failed':
      return 'the cuts could not be written to the file';
    default:
      return 'the edit failed for an unnamed reason';
  }
}

export interface CleanupResult {
  success: boolean;
  outputPath?: string;
  r2Key?: string;
  r2Url?: string;
  editsApplied: number;
  cuts: EditDecision[];
  error?: string;
  /** WHICH cause, machine-readable, so the record names it. */
  failureReason?: CleanupFailureReason;
  /** The raw detail (provider status + body, ffmpeg message, …). */
  failureDetail?: string;
}

/** What `analyzeVideo` returns: the analysis, or the cause it could not happen. */
export type AnalysisOutcome =
  | {
      ok: true;
      transcription: Awaited<ReturnType<typeof transcriptionService.transcribe>>;
      silences: SilenceRegion[];
      edits: EditDecision[];
    }
  | { ok: false; reason: CleanupFailureReason; detail: string };

// ─── Known filler words ─────────────────────────────────────────────────────

const FILLER_WORDS = new Set([
  'um', 'uh', 'er', 'ah', 'hmm', 'hm',
  'like', 'you know', 'i mean', 'sort of', 'kind of',
  'basically', 'literally', 'actually', 'so', 'right',
]);

/**
 * Words that are a filler in EVERY context — they carry no grammatical role, so
 * they are cut without asking a model. The old code sent all of them to the
 * classifier, which meant a dead classifier (no key, timeout, unparseable
 * reply) silently left every "um" in the delivered video. The ambiguous ones
 * ("like", "so", "right", …) still go to the classifier.
 */
const ALWAYS_FILLER_WORDS = new Set(['um', 'umm', 'uh', 'uhh', 'er', 'erm', 'ah', 'hmm', 'hm']);

/**
 * Owner, Nov 30: "any frozen space will be deleted up to half a second before
 * they start talking again." This is that half second, as a setting — the air
 * that SURVIVES a cut is the air immediately before the next speech starts.
 */
export const AIR_BEFORE_SPEECH_SECONDS = 0.5;

/**
 * A gap shorter than this is a breath between words, not frozen space — it is
 * left alone. Anything longer is trimmed back to AIR_BEFORE_SPEECH_SECONDS.
 */
export const PAUSE_TRIM_THRESHOLD_SECONDS = 1.0;

/**
 * Owner, Nov 30: "if they see they want the edit tighter, or a breath taken once
 * the video started it should be able to be cut further." A SECOND pass lowers
 * the threshold into breath territory (0.6s–1.0s gaps) while the half second of
 * air before speech stays untouched — so the second pass is strictly tighter
 * than the first, never a different edit.
 */
export const FURTHER_PASS_PAUSE_THRESHOLD_SECONDS = 0.6;

export interface CleanupOptions {
  /** Gap length that counts as frozen space on this pass (default 1.0s). */
  pauseThresholdSeconds?: number;
}

// ─── Speech Cleanup Service ─────────────────────────────────────────────────

/**
 * Intelligent speech cleanup pipeline.
 *
 * Analyzes video audio, detects issues (pauses, fillers, false starts),
 * builds an Edit Decision List, and applies cuts via FFmpeg.
 */
export class SpeechCleanupService {
  private tempDir: string;

  constructor() {
    this.tempDir = path.join(process.cwd(), 'temp', 'cleanup');
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * Full analysis: extract audio, transcribe, detect silences, build EDL.
   *
   * Every way this can fail now NAMES ITSELF. The old version returned `null`
   * for three unrelated causes and the caller wrote one sentence that fitted
   * none of them, so a real production failure was undiagnosable from the
   * client's screen, the record and the log alike.
   */
  async analyzeVideo(videoPath: string, options: CleanupOptions = {}): Promise<AnalysisOutcome> {
    const pauseThreshold = options.pauseThresholdSeconds ?? PAUSE_TRIM_THRESHOLD_SECONDS;

    // 1. Extract audio — the probe says whether there was any sound to read.
    const audio = await audioAnalyzer.extractAudioDetailed(videoPath);
    if (!audio.ok) {
      console.error(`[SpeechCleanup] Analysis failed — ${audio.reason}: ${audio.detail}`);
      return { ok: false, reason: audio.reason, detail: audio.detail };
    }
    const audioPath = audio.path;

    // 2. Transcribe — the service says which of its causes it was.
    const transcription = await transcriptionService.transcribeDetailed(audioPath);
    if (!transcription.ok) {
      console.error(`[SpeechCleanup] Analysis failed — ${transcription.reason}: ${transcription.detail}`);
      audioAnalyzer.cleanup(audioPath);
      return { ok: false, reason: transcription.reason, detail: transcription.detail };
    }

    // 3. Detect silences
    const silences = await audioAnalyzer.detectSilences(audioPath, pauseThreshold);

    // 4. Build Edit Decision List (needs audioPath for Pass D: noise detection)
    const edits = await this.buildEditDecisionList(transcription.result.words, silences, audioPath);

    // Clean up temp audio AFTER EDL is built (Pass D needs it)
    audioAnalyzer.cleanup(audioPath);

    console.log(`[SpeechCleanup] Analysis complete: ${edits.length} edit decisions`);

    return { ok: true, transcription: transcription.result, silences, edits };
  }

  /**
   * Build an Edit Decision List from transcription + silence data.
   *
   * Four cleanup passes:
   *   A. Long pauses — trim >2s silences to 0.5s, cut >5s entirely
   *   B. Filler words — context-aware removal via Gemini classification
   *   C. False starts — detect restarted phrases
   *   D. Background noise — volume-spike + speech-gap cross-reference
   */
  async buildEditDecisionList(words: WordTimestamp[], silences: SilenceRegion[], audioPath: string): Promise<EditDecision[]> {
    const edits: EditDecision[] = [];

    // ── Pass A: Frozen space (dead air) ──────────────────────────────
    // The air that SURVIVES a pause is its LAST half second — the air right
    // before they start talking again. The old code kept the FIRST half second,
    // which left a hole after the speaker stopped and still dropped them
    // straight back into the next word with no breath in front of it.
    for (const silence of silences) {
      const keep = Math.min(AIR_BEFORE_SPEECH_SECONDS, silence.duration);
      const cutStart = Math.max(0, silence.start);
      const cutEnd = silence.end - keep;
      if (cutEnd - cutStart < 0.1) continue; // nothing worth cutting
      edits.push({
        type: 'cut',
        cutStart,
        cutEnd,
        reason: `Dead air ${silence.duration.toFixed(1)}s → ${keep.toFixed(1)}s before speech`,
      });
    }

    // ── Pass B: Filler words (context-aware via Gemini) ──────────────
    // Phase 1: Collect candidates with surrounding context
    const candidates: FillerCandidate[] = [];
    const certainFillers: FillerCandidate[] = [];

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const lower = word.text.toLowerCase().replace(/[^a-z']/g, '');

      // Single-word filler candidates
      if (FILLER_WORDS.has(lower) && lower.length <= 6) {
        const ctxStart = Math.max(0, i - 5);
        const ctxEnd = Math.min(words.length, i + 6);
        const context = words.slice(ctxStart, ctxEnd).map(w => w.text).join(' ');
        const candidate = { wordIndex: i, endIndex: i, text: word.text, context };
        // "um"/"uh"/"er"/"ah"/"hmm" carry no grammatical role in any sentence —
        // cut them without a model call so a dead classifier cannot leave them in.
        if (ALWAYS_FILLER_WORDS.has(lower)) certainFillers.push(candidate);
        else candidates.push(candidate);
      }

      // Multi-word fillers: "you know", "i mean", "sort of", "kind of"
      if (i + 1 < words.length) {
        const bigram = `${lower} ${words[i + 1].text.toLowerCase().replace(/[^a-z']/g, '')}`;
        if (FILLER_WORDS.has(bigram)) {
          const ctxStart = Math.max(0, i - 5);
          const ctxEnd = Math.min(words.length, i + 7);
          const context = words.slice(ctxStart, ctxEnd).map(w => w.text).join(' ');
          candidates.push({ wordIndex: i, endIndex: i + 1, text: bigram, context });
          i++; // Skip next word
        }
      }
    }

    // Phase 2: the unambiguous fillers, cut outright.
    for (const c of certainFillers) {
      const startWord = words[c.wordIndex];
      const endWord = words[c.endIndex];
      edits.push({
        type: 'cut',
        cutStart: Math.max(0, startWord.start - 0.05),
        cutEnd: endWord.end + 0.05,
        reason: `Filler: "${c.text}"`,
      });
    }

    // Phase 3: Classify the ambiguous candidates via Gemini, add cuts only for
    // FILLER-classified ones.
    if (candidates.length > 0) {
      const fillerIndices = await this.classifyFillerCandidates(candidates);

      for (const idx of fillerIndices) {
        const c = candidates[idx];
        const startWord = words[c.wordIndex];
        const endWord = words[c.endIndex];
        edits.push({
          type: 'cut',
          cutStart: Math.max(0, startWord.start - 0.05),
          cutEnd: endWord.end + 0.05,
          reason: `Filler: "${c.text}"`,
        });
      }
    }

    // ── Pass C: False starts ──────────────────────────────────────────
    const phrases = transcriptionService.groupIntoPhrases(words, 0.5);

    for (let i = 0; i < phrases.length - 1; i++) {
      const current = phrases[i];
      const next = phrases[i + 1];

      const gap = next.start - current.end;
      if (gap < 0 || gap > 1.0) continue; // No gap or too large gap

      // Jaccard similarity on word sets
      const currentWords = new Set(current.text.toLowerCase().split(/\s+/));
      const nextWords = new Set(next.text.toLowerCase().split(/\s+/));

      const intersection = [...currentWords].filter(w => nextWords.has(w));
      const union = new Set([...currentWords, ...nextWords]);
      const jaccard = union.size > 0 ? intersection.length / union.size : 0;

      // If >60% overlap AND current is shorter, it's a false start
      if (jaccard > 0.6 && current.text.length < next.text.length) {
        edits.push({
          type: 'cut',
          cutStart: current.start,
          cutEnd: current.end + (gap > 0 ? gap : 0),
          reason: `False start: "${current.text.slice(0, 50)}..." → "${next.text.slice(0, 50)}..."`,
        });
      }
    }

    // ── Edge case: filler + pause + restart ──────────────────────────
    // Find patterns where a filler word is followed by >1s silence, then a restart
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const lower = word.text.toLowerCase();
      if (!FILLER_WORDS.has(lower)) continue;

      // Look ahead for a silence > 1s after this filler
      for (const silence of silences) {
        if (silence.start >= word.end - 0.1 && silence.start <= word.end + 0.3 && silence.duration > 1) {
          // Check if the phrase after the silence is a restart
          const afterSilence = words.filter(w => w.start >= silence.end);
          if (afterSilence.length < 3) continue;

          const prePhrase = words.filter(w => w.end < word.start).slice(-8);
          const preText = prePhrase.map(w => w.text).join(' ').toLowerCase();
          const postText = afterSilence.slice(0, 8).map(w => w.text).join(' ').toLowerCase();

          // Quick overlap check
          const preSet = new Set(preText.split(/\s+/));
          const postSet = new Set(postText.split(/\s+/));
          const overlap = [...preSet].filter(w => postSet.has(w)).length;
          const maxSize = Math.max(preSet.size, postSet.size);

          if (maxSize > 0 && overlap / maxSize > 0.4) {
            edits.push({
              type: 'cut',
              cutStart: word.start,
              cutEnd: silence.end,
              reason: `Filler + pause + restart: "${word.text}" + ${silence.duration.toFixed(1)}s pause`,
            });
            break; // One match per filler
          }
        }
      }
    }

    // ── Pass D: Background Noise ──────────────────────────────────────
    // Volume-spike + speech-gap cross-reference: detect screams, barks, slams, sirens
    try {
      const noiseSpikes = await audioAnalyzer.detectNoiseSpikes(audioPath, words);

      // Safety check: if >30% of video duration is flagged as noise, skip entirely
      // (probably an outdoor recording — cutting everything would destroy it)
      const duration = words.length > 0 ? words[words.length - 1].end : 60;
      const totalNoiseTime = noiseSpikes.reduce((sum, s) => sum + (s.end - s.start), 0);
      const noisePercent = duration > 0 ? (totalNoiseTime / duration) * 100 : 0;

      if (noisePercent > 30) {
        console.warn(`[SpeechCleanup] Skipping noise removal — ${noisePercent.toFixed(0)}% of audio flagged (likely outdoor recording)`);
      } else {
        for (const spike of noiseSpikes) {
          const padding = 0.1;
          if (spike.probableCause === 'no-speech') {
            edits.push({
              type: 'cut',
              cutStart: Math.max(0, spike.start - padding),
              cutEnd: spike.end + padding,
              reason: `Background noise: no speech detected (+${spike.peakDb}dB)`,
            });
          } else {
            // drowned-speech: cut noise + the garbled word
            edits.push({
              type: 'cut',
              cutStart: Math.max(0, spike.start - padding),
              cutEnd: spike.end + padding,
              reason: `Background noise: drowned speech (+${spike.peakDb}dB)`,
            });
          }
        }
      }
    } catch (noiseErr: any) {
      console.warn('[SpeechCleanup] Noise detection failed, skipping Pass D:', noiseErr.message);
    }

    // Deduplicate overlapping cuts and sort by start time, then make sure every
    // cut leaves half a second of air in front of the next word spoken.
    return this.leaveAirBeforeSpeech(this.deduplicateEdits(edits), words);
  }

  /**
   * Snap every cut's END so exactly AIR_BEFORE_SPEECH_SECONDS of air survives in
   * front of the next word that is actually heard (owner, Nov 30: "deleted up to
   * half a second before they start talking again").
   *
   * Pulls the cut back when it lands on top of the next word, and pushes it
   * forward into silence when it stops too early. A filler butted straight
   * against the next word has no air to keep, so it is cut whole rather than
   * left in.
   */
  private leaveAirBeforeSpeech(
    cuts: EditDecision[],
    words: WordTimestamp[],
    air: number = AIR_BEFORE_SPEECH_SECONDS,
  ): EditDecision[] {
    if (words.length === 0 || cuts.length === 0) return cuts;

    const snapped = cuts.map(cut => {
      const next = words.find(w => w.start >= cut.cutEnd - 0.05);
      if (!next) return cut; // nothing is spoken after this cut
      const airStart = next.start - air;
      if (airStart <= cut.cutStart + 0.1) return cut; // no room: cut whole
      if (Math.abs(airStart - cut.cutEnd) < 0.05) return cut;
      return {
        ...cut,
        cutEnd: airStart,
        reason: `${cut.reason}; ${air.toFixed(1)}s of air kept before speech`,
      };
    });

    // Two cuts with NOTHING SPOKEN between them are one hole, not two: keeping
    // half a second in front of each would stack into a full second of frozen
    // space — exactly the dead air the owner asked to be deleted. Merge them, so
    // the half second is kept once, in front of the word that follows.
    const merged: EditDecision[] = [];
    for (const cut of snapped) {
      const prev = merged[merged.length - 1];
      if (prev && cut.cutStart > prev.cutEnd) {
        const spokenBetween = words.some(w => w.start >= prev.cutEnd - 0.02 && w.start < cut.cutStart - 0.02);
        if (!spokenBetween) {
          prev.cutEnd = Math.max(prev.cutEnd, cut.cutEnd);
          prev.reason = `${prev.reason}; ${cut.reason}`;
          continue;
        }
      }
      merged.push({ ...cut });
    }
    return merged;
  }

  /**
   * Apply edits to a video using FFmpeg trim + concat filters.
   * Builds a complex filter that cuts out the unwanted segments and
   * concatenates the kept segments.
   */
  async applyEdits(videoPath: string, edits: EditDecision[], outputPath: string): Promise<boolean> {
    if (edits.length === 0) {
      // No edits — just copy the file
      fs.copyFileSync(videoPath, outputPath);
      return true;
    }

    // Get video duration
    const duration = await audioAnalyzer.getDuration(videoPath);

    // Build keep segments: the inverse of cut segments
    const cuts = edits
      .filter(e => e.type === 'cut')
      .sort((a, b) => a.cutStart - b.cutStart);

    // Merge overlapping cuts
    const mergedCuts: { start: number; end: number }[] = [];
    for (const cut of cuts) {
      const last = mergedCuts[mergedCuts.length - 1];
      if (last && cut.cutStart <= last.end) {
        last.end = Math.max(last.end, cut.cutEnd);
      } else {
        mergedCuts.push({ start: cut.cutStart, end: cut.cutEnd });
      }
    }

    // Build keep segments (inverse of cuts)
    const keepSegments: { start: number; end: number }[] = [];
    let cursor = 0;
    for (const cut of mergedCuts) {
      if (cut.start > cursor + 0.05) {
        keepSegments.push({ start: cursor, end: cut.start });
      }
      cursor = Math.max(cursor, cut.end);
    }
    if (cursor < duration - 0.05) {
      keepSegments.push({ start: cursor, end: duration });
    }

    if (keepSegments.length === 0) {
      console.warn('[SpeechCleanup] No keep segments — nothing to output');
      return false;
    }

    // If only one segment and it's the whole video, just copy
    if (keepSegments.length === 1 && keepSegments[0].start < 0.05 && keepSegments[0].end > duration - 0.05) {
      fs.copyFileSync(videoPath, outputPath);
      return true;
    }

    // Build FFmpeg command with trim + concat
    return new Promise((resolve) => {
      const filterParts: string[] = [];
      const inputLabels: string[] = [];

      for (let i = 0; i < keepSegments.length; i++) {
        const seg = keepSegments[i];
        const label = `[v${i}]`;
        const aLabel = `[a${i}]`;
        inputLabels.push(label);
        filterParts.push(
          `[0:v]trim=start=${seg.start}:end=${seg.end},setpts=PTS-STARTPTS${label}`,
          `[0:a]atrim=start=${seg.start}:end=${seg.end},asetpts=PTS-STARTPTS${aLabel}`,
        );
      }

      const concatInputs = keepSegments.map((_, i) => `[v${i}][a${i}]`).join('');
      filterParts.push(`${concatInputs}concat=n=${keepSegments.length}:v=1:a=1[vout][aout]`);

      ffmpeg(videoPath)
        .outputOptions([
          '-filter_complex', filterParts.join(';'),
          '-map', '[vout]',
          '-map', '[aout]',
          '-c:v', 'libx264',
          '-c:a', 'aac',
          '-preset', 'fast',
          '-crf', '23',
        ])
        .on('end', () => {
          console.log(`[SpeechCleanup] Applied ${edits.length} edits → ${keepSegments.length} segments`);
          resolve(true);
        })
        .on('error', (err) => {
          console.error('[SpeechCleanup] FFmpeg edit application failed:', err.message);
          resolve(false);
        })
        .save(outputPath);
    });
  }

  /**
   * Full pipeline: analyze a video, build EDL, apply cuts.
   */
  async processVideo(videoPath: string, userId?: string, options: CleanupOptions = {}): Promise<CleanupResult> {
    const taskId = uuidv4().slice(0, 8);
    const outputPath = path.join(this.tempDir, `cleaned_${taskId}.mp4`);

    try {
      const analysis = await this.analyzeVideo(videoPath, options);
      if (!analysis.ok) {
        // The cause travels with the failure: the record says which one, the log
        // already has the detail, and the caller turns it into plain words.
        const error = `Could not read the sound in that clip — ${cleanupFailureLabel(analysis.reason)}`;
        console.error(`[SpeechCleanup] Failed: ${analysis.reason} — ${analysis.detail}`);
        return {
          success: false,
          editsApplied: 0,
          cuts: [],
          error,
          failureReason: analysis.reason,
          failureDetail: analysis.detail,
        };
      }

      const { edits } = analysis;
      if (edits.length === 0) {
        // No issues — copy original
        fs.copyFileSync(videoPath, outputPath);
        return { success: true, outputPath, editsApplied: 0, cuts: [] };
      }

      const applied = await this.applyEdits(videoPath, edits, outputPath);
      if (!applied) {
        return {
          success: false,
          editsApplied: 0,
          cuts: edits,
          error: `Could not write the cuts to the file — ${cleanupFailureLabel('apply_failed')}`,
          failureReason: 'apply_failed',
          failureDetail: 'ffmpeg reported an error while trimming and concatenating the kept segments',
        };
      }

      // Upload to R2 if userId provided. `uploadLocalFile` DELETES the file it is
      // handed (it is written for throw-away uploads), so it is handed a COPY —
      // otherwise the caller's own output vanishes the moment R2 is available.
      let r2Key: string | undefined;
      let r2Url: string | undefined;
      if (userId && r2Storage.isAvailable) {
        const uploadCopy = path.join(this.tempDir, `upload_${taskId}.mp4`);
        fs.copyFileSync(outputPath, uploadCopy);
        const r2Result = await r2Storage.uploadLocalFile(uploadCopy, userId, 'edits', 'video/mp4');
        if (r2Result.r2Key) {
          r2Key = r2Result.r2Key;
          r2Url = r2Result.url;
        }
      }

      console.log(`[SpeechCleanup] Process complete: ${edits.length} cuts applied`);
      return { success: true, outputPath, r2Key, r2Url, editsApplied: edits.length, cuts: edits };
    } catch (err: any) {
      console.error(`[SpeechCleanup] Process failed — unknown: ${err?.message || err}`);
      return {
        success: false,
        editsApplied: 0,
        cuts: [],
        error: err?.message || 'The edit failed',
        failureReason: 'unknown',
        failureDetail: String(err?.stack || err?.message || err),
      };
    }
  }

  // ─── Private helpers ──────────────────────────────────────────────────────

  /** Remove duplicate/overlapping edit decisions. */
  private deduplicateEdits(edits: EditDecision[]): EditDecision[] {
    // Sort by start time
    const sorted = [...edits].sort((a, b) => a.cutStart - b.cutStart);

    const result: EditDecision[] = [];
    for (const edit of sorted) {
      const last = result[result.length - 1];
      if (last && edit.cutStart <= last.cutEnd + 0.1) {
        // Merge overlapping edits
        last.cutEnd = Math.max(last.cutEnd, edit.cutEnd);
        last.reason = `${last.reason}; ${edit.reason}`;
      } else {
        result.push({ ...edit });
      }
    }

    return result;
  }

  /**
   * Send filler word candidates to Gemini for context-aware classification.
   * Batches all candidates into a single API call.
   * Returns indices of candidates classified as true fillers (discourse particles).
   */
  private async classifyFillerCandidates(candidates: FillerCandidate[]): Promise<number[]> {
    if (candidates.length === 0) return [];

    // Build a structured prompt with all candidates
    const candidateLines = candidates.map((c, i) =>
      `[${i}] Word: "${c.text}" | Context: "...${c.context}..."`,
    ).join('\n');

    const prompt = `You are a linguistics classifier. For each candidate below, determine whether the highlighted word/phrase is being used as a FILLER (discourse particle with no grammatical role) or GRAMMATICAL (part of the sentence structure).

Rules:
- "like" is FILLER only when used as a discourse particle (e.g., "It's, like, really great"). It is GRAMMATICAL when it's a verb with an object ("I like this"), a preposition ("looks like rain"), or a comparison ("feels like...").
- "you know" is FILLER only when parenthetical mid-sentence with pauses on both sides ("It's, you know, really good"). It is GRAMMATICAL in questions ("You know what?"), as a verb ("Do you know?"), or as a legitimate intro ("As you know...").
- "I mean" is FILLER when used as a discourse marker. GRAMMATICAL when actually meaning something ("What do I mean?").
- "um", "uh", "er", "ah", "hmm", "hm" are always FILLER.
- Single-word "so", "right", "actually", "basically", "literally" are FILLER when they don't contribute meaning — GRAMMATICAL when they do.
- "sort of", "kind of" are FILLER when hedges, GRAMMATICAL when describing categories.

Candidates:
${candidateLines}

Return ONLY a JSON array of indices of candidates classified as FILLER. Example: [0, 3, 5]
If none are fillers, return [].
Return ONLY the JSON array — no other text.`;

    try {
      const response = await reasoningEngine.reason(prompt, { temperature: 0.2, maxTokens: 512 });

      // Parse the response — expect a JSON array
      const trimmed = response.trim();
      const match = trimmed.match(/\[[\d,\s]*\]/);
      if (match) {
        const indices: number[] = JSON.parse(match[0]);
        const validIndices = indices.filter(i => i >= 0 && i < candidates.length);
        const skipped = candidates.length - validIndices.length;
        console.log(`[SpeechCleanup] AI classified ${validIndices.length}/${candidates.length} as FILLER (${skipped} kept as grammatical)`);
        return validIndices;
      }

      console.warn('[SpeechCleanup] Could not parse AI filler classification response:', trimmed.slice(0, 100));
      return [];
    } catch (err: any) {
      console.warn('[SpeechCleanup] Filler classification failed, skipping all candidates:', err.message);
      // On failure, skip all to avoid false positives — safer to leave speech intact
      return [];
    }
  }
}

export const speechCleanupService = new SpeechCleanupService();
