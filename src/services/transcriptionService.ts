import fs from 'fs';
import path from 'path';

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
  /** Which engine actually answered. Logged on every run and kept on the record. */
  engine?: TranscriptionEngine;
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

// ─── Engines we hold ────────────────────────────────────────────────────────
//
// The OpenAI project behind OPENAI_API_KEY does not have `whisper-1` (HTTP 403
// "does not have access to model whisper-1"), and every EDIT with captions died
// before a frame was cut because of it. So the service asks each engine we
// ALREADY HOLD in turn and uses the first that answers:
//
//   1. gemini-2.5-flash on the Google AI Studio key (GOOGLE_API_KEY) — it reads
//      audio inline and is asked for one entry per spoken word with times.
//      This is the engine proven on the real clip.
//   2. gpt-4o-transcribe on the same OpenAI key — probed, not assumed.
//   3. whisper-1 — the model the key is documented against; kept so a key that
//      gains access starts working again without a code change.
//
// Whatever answers, the contract is unchanged: word-level timings.

export type TranscriptionEngine = 'gemini-2.5-flash' | 'gpt-4o-transcribe' | 'whisper-1';

const GEMINI_MODEL: TranscriptionEngine = 'gemini-2.5-flash';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const OPENAI_TRANSCRIPTIONS = 'https://api.openai.com/v1/audio/transcriptions';

/**
 * One entry per spoken word, with times. `response_mime_type: application/json`
 * makes the model answer JSON only; the words array is what the cutter and the
 * captions actually consume.
 */
const WORD_TIMING_PROMPT = [
  'Transcribe the speech in this audio verbatim, including filler words such as um and uh.',
  'Return ONLY JSON of the shape {"words":[{"word":"...","start":0.00,"end":0.00}],"language":"en"}.',
  'One entry per spoken word. Times are seconds from the start of the audio, two decimals,',
  'non-overlapping and increasing. Do not merge words, do not add commentary.',
].join(' ');

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mp3',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
};

// ─── Transcription Service ──────────────────────────────────────────────────

/**
 * Transcribes audio, trying every engine this business already holds, and
 * returns word-level timestamps for precise editing decisions.
 */
export class TranscriptionService {
  private readonly apiKey: string;
  private readonly googleKey: string;

  constructor() {
    this.apiKey = process.env.OPENAI_API_KEY || '';
    this.googleKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '';
  }

  get isConfigured(): boolean {
    return !!this.apiKey || !!this.googleKey;
  }

  /**
   * Transcribe an audio file and say WHY when it cannot.
   *
   * The old method returned `null` for three unrelated causes — no key, no audio
   * file, and the provider rejecting the request — so the client, the record and
   * the log all said the same useless sentence. Each cause now names itself, and
   * every engine that refused is named too, so a dead model can never look like
   * a silent clip.
   */
  async transcribeDetailed(audioPath: string): Promise<TranscriptionOutcome> {
    if (!this.isConfigured) {
      return this.fail(
        'key_missing',
        'Neither GOOGLE_API_KEY nor OPENAI_API_KEY is set on this server, so nothing can be transcribed',
      );
    }

    if (!fs.existsSync(audioPath)) {
      return this.fail('audio_missing', `Extracted audio file is not on disk: ${audioPath}`);
    }

    const bytes = fs.readFileSync(audioPath);
    if (bytes.length === 0) {
      return this.fail('empty_transcript', `Extracted audio file is empty: ${audioPath}`);
    }
    const mime = MIME_BY_EXT[path.extname(audioPath).toLowerCase()] || 'audio/mp3';

    const attempts: Array<{ engine: TranscriptionEngine; run: () => Promise<TranscriptionOutcome> }> = [];
    if (this.googleKey) {
      attempts.push({ engine: GEMINI_MODEL, run: () => this.viaGemini(bytes, mime) });
    }
    if (this.apiKey) {
      attempts.push({ engine: 'gpt-4o-transcribe', run: () => this.viaOpenAi(bytes, mime, 'gpt-4o-transcribe') });
      attempts.push({ engine: 'whisper-1', run: () => this.viaOpenAi(bytes, mime, 'whisper-1') });
    }

    const refusals: string[] = [];
    let lastStatus: number | undefined;

    for (const attempt of attempts) {
      const outcome = await attempt.run();
      if (outcome.ok) {
        console.log(
          `[TranscriptionService] engine=${attempt.engine} words=${outcome.result.words.length} ` +
          `chars=${outcome.result.fullText.length} file=${path.basename(audioPath)}`,
        );
        return { ok: true, result: { ...outcome.result, engine: attempt.engine } };
      }
      // A clip with no speech is a fact about the clip, not about the engine:
      // asking the next engine cannot change it.
      if (outcome.reason === 'empty_transcript') {
        console.error(`[TranscriptionService] engine=${attempt.engine} heard no speech`);
        return outcome;
      }
      refusals.push(`${attempt.engine}: ${outcome.detail}`);
      if (outcome.status !== undefined) lastStatus = outcome.status;
    }

    return this.fail(
      lastStatus !== undefined ? 'provider_rejected' : 'unreachable',
      `No transcription engine we hold could read the clip. ${refusals.join(' | ')}`,
      lastStatus,
    );
  }

  // ─── Engine 1: Gemini on the Google AI Studio key ─────────────────────────

  private async viaGemini(bytes: Buffer, mime: string): Promise<TranscriptionOutcome> {
    let response: Response;
    try {
      response = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',
        headers: { 'x-goog-api-key': this.googleKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [
              { inline_data: { mime_type: mime, data: bytes.toString('base64') } },
              { text: WORD_TIMING_PROMPT },
            ],
          }],
          generationConfig: { response_mime_type: 'application/json', temperature: 0 },
        }),
        signal: AbortSignal.timeout(120000),
      });
    } catch (err: any) {
      return this.fail('unreachable', `Gemini request could not be completed: ${err?.message || err}`);
    }

    const bodyText = await response.text().catch(() => '');
    if (!response.ok) {
      return this.fail(
        'provider_rejected',
        `Gemini answered HTTP ${response.status}: ${bodyText.slice(0, 400)}`,
        response.status,
      );
    }

    let payload: any;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return this.fail('provider_rejected', `Gemini answered 200 with a body that is not JSON: ${bodyText.slice(0, 200)}`, 200);
    }

    const text: string = (payload?.candidates?.[0]?.content?.parts || [])
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .join('');
    if (!text.trim()) {
      return this.fail('provider_rejected', `Gemini answered 200 with no text: ${bodyText.slice(0, 200)}`, 200);
    }

    const parsed = parseJsonLoose(text);
    const rawWords: any[] = Array.isArray(parsed?.words) ? parsed.words : [];
    const words = normaliseWords(rawWords);
    const spoken: string = typeof parsed?.transcript === 'string'
      ? parsed.transcript
      : words.map(w => w.text).join(' ');

    if (words.length > 0) {
      return {
        ok: true,
        result: {
          fullText: spoken || words.map(w => w.text).join(' '),
          words,
          language: typeof parsed?.language === 'string' ? parsed.language : undefined,
        },
      };
    }

    if (!spoken.trim()) {
      return this.fail('empty_transcript', 'Gemini read the clip and found no speech in it');
    }

    // The model heard speech but gave no per-word times. Rather than lose the
    // clip, the words are spread proportionally across the spoken span — a
    // documented fallback, flagged on the result so nobody mistakes it for the
    // engine's own alignment.
    const fallback = spreadWordsProportionally(spoken);
    console.warn(`[TranscriptionService] gemini_returned_no_word_times — spread ${fallback.length} words proportionally`);
    return {
      ok: true,
      result: {
        fullText: spoken,
        words: fallback,
        language: typeof parsed?.language === 'string' ? parsed.language : undefined,
      },
    };
  }

  // ─── Engines 2 and 3: OpenAI transcription models ─────────────────────────

  private async viaOpenAi(bytes: Buffer, mime: string, model: 'gpt-4o-transcribe' | 'whisper-1'): Promise<TranscriptionOutcome> {
    let response: Response;
    try {
      const formData = new FormData();
      const ext = mime === 'audio/mp3' ? 'mp3' : 'm4a';
      formData.append('file', new Blob([bytes], { type: mime }), `audio.${ext}`);
      formData.append('model', model);
      formData.append('response_format', 'verbose_json');
      formData.append('timestamp_granularities[]', 'word');

      response = await fetch(OPENAI_TRANSCRIPTIONS, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${this.apiKey}` },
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

    const words = normaliseWords(Array.isArray(data?.words) ? data.words : []);
    const fullText: string = typeof data?.text === 'string' ? data.text : '';

    if (words.length === 0 && !fullText.trim()) {
      return this.fail('empty_transcript', `${model} read the clip and found no speech in it`);
    }

    return {
      ok: true,
      result: {
        fullText,
        words: words.length > 0 ? words : spreadWordsProportionally(fullText),
        language: data?.language,
        duration: typeof data?.duration === 'number' ? data.duration : undefined,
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

// ─── Helpers (exported so the suite can exercise the real parsing) ──────────

/** Models sometimes wrap JSON in a fence despite JSON mode. Strip it. */
export function parseJsonLoose(text: string): any {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try { return JSON.parse(trimmed.slice(first, last + 1)); } catch { /* fall through */ }
    }
    return null;
  }
}

/**
 * Turn whatever an engine called a word into a WordTimestamp: text kept as
 * spoken, times made sane (non-negative, non-decreasing, each word ending after
 * it starts).
 */
export function normaliseWords(raw: any[]): WordTimestamp[] {
  const out: WordTimestamp[] = [];
  let previousEnd = 0;
  for (const w of raw) {
    const text = String(w?.word ?? w?.text ?? '').trim();
    if (!text) continue;
    const start = Number(w?.start ?? w?.start_time ?? 0);
    const end = Number(w?.end ?? w?.end_time ?? 0);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const safeStart = Math.max(previousEnd, Math.max(0, start));
    const safeEnd = Math.max(safeStart + 0.01, end);
    out.push({
      text,
      start: Number(safeStart.toFixed(3)),
      end: Number(safeEnd.toFixed(3)),
      confidence: Number.isFinite(Number(w?.confidence)) ? Number(w.confidence) : 1,
    });
    previousEnd = safeEnd;
  }
  return out;
}

/**
 * Last resort only, when an engine returns a transcript with no per-word times:
 * the words are spread evenly, at a natural speaking rate of ~2.6 words/second,
 * starting at zero. Good enough to time captions; NOT the engine's own alignment.
 */
export function spreadWordsProportionally(text: string, wordsPerSecond = 2.6): WordTimestamp[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const per = 1 / wordsPerSecond;
  return words.map((w, i) => ({
    text: w,
    start: Number((i * per).toFixed(3)),
    end: Number(((i + 1) * per).toFixed(3)),
    confidence: 0,
  }));
}

export const transcriptionService = new TranscriptionService();
