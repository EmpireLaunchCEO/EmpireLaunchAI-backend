import fs from 'fs';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface WordTimestamp {
  text: string;
  start: number;  // seconds
  end: number;    // seconds
  confidence: number; // 0-1
}

export interface TranscriptionResult {
  fullText: string;
  words: WordTimestamp[];
  language?: string;
  duration?: number;
}

/**
 * WHY a transcription could not happen. These are the three causes the old code
 * collapsed into one `null` — plus two that are just as real: a provider that
 * answered with nothing, and a request that never completed.
 */
export type TranscriptionFailureReason =
  | 'key_missing'
  | 'audio_missing'
  | 'provider_rejected'
  | 'empty_transcript'
  | 'unreachable';

export interface TranscriptionFailure {
  ok: false;
  reason: TranscriptionFailureReason;
  /** Exactly what happened — written to the log and to the record. */
  detail: string;
  /** The provider's HTTP status, when there was one. */
  status?: number;
}

export type TranscriptionOutcome =
  | { ok: true; result: TranscriptionResult }
  | TranscriptionFailure;

// ─── Transcription Service ──────────────────────────────────────────────────

/**
 * Transcribes audio using OpenAI Whisper API.
 * Returns word-level timestamps for precise editing decisions.
 */
export class TranscriptionService {
  private readonly apiKey: string;

  constructor() {
    this.apiKey = process.env.OPENAI_API_KEY || '';
  }

  get isConfigured(): boolean {
    return !!this.apiKey;
  }

  /**
   * Transcribe an audio file and say WHY when it cannot.
   *
   * The old method returned `null` for three unrelated causes — no key, no audio
   * file, and the provider rejecting the request — so the client, the record and
   * the log all said the same useless sentence. Each cause now names itself.
   */
  async transcribeDetailed(audioPath: string): Promise<TranscriptionOutcome> {
    if (!this.isConfigured) {
      return this.fail('key_missing', 'OPENAI_API_KEY is not set on this server, so nothing can be transcribed');
    }

    if (!fs.existsSync(audioPath)) {
      return this.fail('audio_missing', `Extracted audio file is not on disk: ${audioPath}`);
    }

    let response: Response;
    try {
      const formData = new FormData();
      const file = new Blob([fs.readFileSync(audioPath)], { type: 'audio/mp3' });
      formData.append('file', file, 'audio.mp3');
      formData.append('model', 'whisper-1');
      formData.append('response_format', 'verbose_json');
      formData.append('timestamp_granularities', '["word"]');

      response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: formData,
        signal: AbortSignal.timeout(120000), // 2 min timeout for long audio
      });
    } catch (err: any) {
      return this.fail('unreachable', `The transcription request could not be completed: ${err?.message || err}`);
    }

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      return this.fail(
        'provider_rejected',
        `The transcription service answered HTTP ${response.status}: ${errBody.slice(0, 400)}`,
        response.status,
      );
    }

    let data: any;
    try {
      data = await response.json();
    } catch (err: any) {
      return this.fail('provider_rejected', `The transcription service answered 200 with a body that is not JSON: ${err?.message || err}`, 200);
    }

    const words: WordTimestamp[] = (data.words || []).map((w: any) => ({
      text: w.word?.trim() || '',
      start: w.start || 0,
      end: w.end || 0,
      confidence: w.confidence || 0,
    }));

    if (words.length === 0) {
      return this.fail(
        'empty_transcript',
        `The transcription service heard no words in ${data.duration || 0}s of audio (${String(data.text || '').length} characters returned)`,
        200,
      );
    }

    console.log(`[TranscriptionService] Transcribed ${words.length} words in ${data.duration || 0}s`);

    return {
      ok: true,
      result: {
        fullText: data.text || '',
        words,
        language: data.language,
        duration: data.duration,
      },
    };
  }

  private fail(reason: TranscriptionFailureReason, detail: string, status?: number): TranscriptionFailure {
    console.error(`[TranscriptionService] ${reason}: ${detail}`);
    return { ok: false, reason, detail, ...(status !== undefined ? { status } : {}) };
  }

  /**
   * Transcribe an audio file and return word-level timestamps.
   * Returns null on failure — use `transcribeDetailed` when the reason matters.
   */
  async transcribe(audioPath: string): Promise<TranscriptionResult | null> {
    const outcome = await this.transcribeDetailed(audioPath);
    return outcome.ok ? outcome.result : null;
  }

  /**
   * Group word timestamps into phrases (sentences/clauses) based on pauses.
   * A pause > 0.4s between words indicates a phrase boundary.
   */
  groupIntoPhrases(words: WordTimestamp[], maxPauseSeconds: number = 0.4): Array<{
    text: string;
    words: WordTimestamp[];
    start: number;
    end: number;
  }> {
    const phrases: Array<{ text: string; words: WordTimestamp[]; start: number; end: number }> = [];
    if (words.length === 0) return phrases;

    let currentPhrase: WordTimestamp[] = [words[0]];

    for (let i = 1; i < words.length; i++) {
      const gap = words[i].start - words[i - 1].end;
      if (gap > maxPauseSeconds) {
        // End current phrase, start new one
        phrases.push({
          text: currentPhrase.map(w => w.text).join(' '),
          words: [...currentPhrase],
          start: currentPhrase[0].start,
          end: currentPhrase[currentPhrase.length - 1].end,
        });
        currentPhrase = [words[i]];
      } else {
        currentPhrase.push(words[i]);
      }
    }

    // Push final phrase
    if (currentPhrase.length > 0) {
      phrases.push({
        text: currentPhrase.map(w => w.text).join(' '),
        words: [...currentPhrase],
        start: currentPhrase[0].start,
        end: currentPhrase[currentPhrase.length - 1].end,
      });
    }

    return phrases;
  }
}

export const transcriptionService = new TranscriptionService();
