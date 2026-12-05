import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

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
// (gemini-2.5-flash was tried on Vertex under our own service account too. Every
// Gemini publisher model answers HTTP 404 "was not found or your project does
// not have access to it" for that project, so that engine was removed rather
// than shipped as a branch that can never answer.)
//
// Whatever answers, the contract is unchanged: word-level timings.
//
// And no engine's silence is believed on its own: an answer with no words is
// measured against the audio before it is passed on as "no speech". See
// `measureAudioSpeech`.

export type TranscriptionEngine = 'gemini-2.5-flash' | 'gpt-4o-transcribe' | 'whisper-1';

const GEMINI_MODEL: TranscriptionEngine = 'gemini-2.5-flash';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

/**
 * Same input, same answer, and never a truncated one.
 *
 * `response_mime_type: 'application/json'` is GONE on purpose. On this model it
 * does not make the reply JSON — it makes the model answer
 * `{"words": [], "language": "en"}` every single time (3/3 probes, 10 output
 * tokens) over audio that plainly has speech in it, and that empty list was
 * reported to the client as "we could not make out any words". Asked for JSON in
 * plain text instead, the same request returns real words. The parser already
 * survives a fenced or chatty reply.
 *
 * The seed is fixed, thinking is off (it changed the answer between runs), and
 * the reply is never allowed to be cut short by the output cap.
 */
const GEMINI_GENERATION_CONFIG = {
  temperature: 0,
  seed: 7,
  maxOutputTokens: 8192,
  thinkingConfig: { thinkingBudget: 0 },
} as const;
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
  private readonly deps: TranscriptionDeps;

  constructor(deps: TranscriptionDeps = {}) {
    this.apiKey = process.env.OPENAI_API_KEY || '';
    this.googleKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '';
    this.deps = deps;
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

    const refusals: string[] = [];
    let lastStatus: number | undefined;
    /** Only measured when an engine comes back empty — never on a good answer. */
    let measurement: AudioSpeechMeasurement | null = null;
    let retried = false;

    for (const { engine, run } of this.engines()) {
      const first = await run(bytes, mime);
      if (first.ok) return await this.accept(engine, first.result, audioPath, 'first_attempt');

      if (!isRetryableFailure(first)) {
        refusals.push(`${engine}: ${first.reason} — ${first.detail}`);
        if (first.status !== undefined) lastStatus = first.status;
        continue;
      }

      // Measure the audio BEFORE believing any answer that says "nothing here".
      // The same clip produced 5 words on Dec 2 and 0 on Dec 5, and the empty
      // answer was passed straight to the client as a fact about her clip.
      if (!measurement) {
        measurement = await this.measureSpeech(audioPath);
        console.log(`[TranscriptionService] measured the audio: ${measurement.verdict}`);
      }

      // A clip with nothing audible is a fact about the clip, not about the
      // engine: asking again cannot change it.
      if (first.reason === 'empty_transcript' && measurement.speechPresent === false) {
        console.error(
          `[TranscriptionService] engine=${engine} heard no words and the audio has none in it — ${measurement.verdict}`,
        );
        return first;
      }

      console.warn(
        `[TranscriptionService] engine=${engine} returned nothing usable (${first.reason}: ${first.detail}) ` +
        `but the audio has speech (${measurement.verdict}) — retrying once with normalised 16kHz mono audio`,
      );
      retried = true;
      const retryAudio = this.retryAudio(audioPath, bytes, mime);
      const second = await run(retryAudio.bytes, retryAudio.mime);
      if (second.ok) return await this.accept(engine, second.result, audioPath, 'retry');

      console.error(
        `[TranscriptionService] engine=${engine} retry failed (${second.reason}: ${second.detail})`,
      );
      refusals.push(`${engine}: ${first.reason} — ${first.detail} | retry: ${second.reason} — ${second.detail}`);
      if (second.status !== undefined) lastStatus = second.status;
    }

    const speechNote = measurement && measurement.speechPresent !== false
      ? ` The audio itself is audible (${measurement.verdict}), so this is the engines failing, not a silent clip.`
      : '';
    // Only a measured, retried, still-empty clip reaches the client as
    // "we could not make out any words".
    const reason: TranscriptionFailureReason = retried
      ? 'empty_transcript'
      : (lastStatus !== undefined ? 'provider_rejected' : 'unreachable');
    return this.fail(
      reason,
      `No transcription engine we hold returned words.${speechNote} ${refusals.join(' | ')}`,
      lastStatus,
    );
  }

  /** The engines we hold, in the order we ask them. */
  private engines(): Array<{ engine: TranscriptionEngine; run: (bytes: Buffer, mime: string) => Promise<TranscriptionOutcome> }> {
    const list: Array<{ engine: TranscriptionEngine; run: (bytes: Buffer, mime: string) => Promise<TranscriptionOutcome> }> = [];
    if (this.googleKey) list.push({ engine: GEMINI_MODEL, run: (b, m) => this.runEngine(GEMINI_MODEL, b, m) });
    if (this.apiKey) {
      list.push({ engine: 'gpt-4o-transcribe', run: (b, m) => this.runEngine('gpt-4o-transcribe', b, m) });
      list.push({ engine: 'whisper-1', run: (b, m) => this.runEngine('whisper-1', b, m) });
    }
    return list;
  }

  private runEngine(engine: TranscriptionEngine, bytes: Buffer, mime: string): Promise<TranscriptionOutcome> {
    if (this.deps.runEngine) return this.deps.runEngine(engine, bytes, mime);
    switch (engine) {
      case GEMINI_MODEL: return this.viaGemini(bytes, mime);
      case 'gpt-4o-transcribe': return this.viaOpenAi(bytes, mime, 'gpt-4o-transcribe');
      case 'whisper-1': return this.viaOpenAi(bytes, mime, 'whisper-1');
      default: return this.fail('unreachable', `No transport for engine ${engine}`);
    }
  }

  /**
   * The one gate every accepted answer goes through.
   *
   * An engine's word times are an opinion about the audio, and both engines we
   * hold have given us times that run PAST the end of the file — +15.2s on the
   * 26.46s stand-in clip and +3.06s on the 18.11s one. Nothing downstream could
   * tell: the cutter cut air that was never there and the captions waited for a
   * moment that never came. So the audio is MEASURED here and the words are made
   * to fit inside it before the result is accepted.
   */
  private async accept(
    engine: TranscriptionEngine,
    result: TranscriptionResult,
    audioPath: string,
    how: 'first_attempt' | 'retry',
  ): Promise<TranscriptionOutcome> {
    const audioSeconds = await this.measureDuration(audioPath);
    const fit = fitWordsToAudioDuration(result.words, audioSeconds);

    console.log(
      `[TranscriptionService] engine=${engine} words=${fit.words.length}/${result.words.length} ` +
      `chars=${result.fullText.length} via=${how} file=${path.basename(audioPath)} ` +
      `audio=${audioSeconds === null ? 'unmeasured' : `${audioSeconds.toFixed(2)}s`} ` +
      `overshoot=${fit.overshootSeconds.toFixed(2)}s fitted=${fit.timeBaseFitted} dropped=${fit.droppedWords}`,
    );
    if (fit.overshootSeconds > 0) {
      console.warn(
        `[TranscriptionService] ${engine} word times ran ${fit.overshootSeconds.toFixed(2)}s past the ` +
        `${audioSeconds?.toFixed(2)}s of audio — ` +
        (fit.timeBaseFitted
          ? `the whole time base was compressed onto the clip so no word is lost`
          : `${fit.droppedWords} word(s) that begin past the end were dropped`),
      );
    }

    return {
      ok: true,
      result: {
        ...result,
        words: fit.words,
        duration: fit.audioSeconds ?? result.duration,
        engine,
      },
    };
  }

  private async measureDuration(audioPath: string): Promise<number | null> {
    if (this.deps.measureDuration) return this.deps.measureDuration(audioPath);
    return measureAudioDuration(audioPath);
  }

  private async measureSpeech(audioPath: string): Promise<AudioSpeechMeasurement> {
    if (this.deps.measureSpeech) return this.deps.measureSpeech(audioPath);
    return measureAudioSpeech(audioPath);
  }

  /** The second ask goes out as plain 16kHz mono PCM, not whatever container
   *  the extractor produced — one fewer variable between two runs. */
  private retryAudio(audioPath: string, bytes: Buffer, mime: string): { bytes: Buffer; mime: string } {
    if (this.deps.retryAudio) return this.deps.retryAudio(audioPath) || { bytes, mime };
    return normaliseAudioForRetry(audioPath) || { bytes, mime };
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
          generationConfig: GEMINI_GENERATION_CONFIG,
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

    return this.interpretGeminiAnswer(bodyText, 'Gemini');
  }

  // ─── Reading a Gemini answer, whichever Google endpoint produced it ───────

  /**
   * A 200 is not the same thing as words. The model can answer with half a JSON
   * object, with prose, or with an empty words array — and every one of those
   * used to be reported as "no speech in this clip", which is how a run that
   * really did hear her came back with no captions. Each unusable answer now
   * names itself, and `finishReason` is logged so a truncated reply is visible.
   */
  private interpretGeminiAnswer(bodyText: string, label: string): TranscriptionOutcome {
    let payload: any;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return this.fail('provider_rejected', `${label} answered 200 with a body that is not JSON: ${bodyText.slice(0, 200)}`, 200);
    }

    const candidate = payload?.candidates?.[0];
    const finishReason: string = typeof candidate?.finishReason === 'string' ? candidate.finishReason : 'unknown';
    const text: string = (candidate?.content?.parts || [])
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .join('');
    if (!text.trim()) {
      return this.fail(
        'provider_rejected',
        `${label} answered 200 with no text (finishReason=${finishReason}): ${bodyText.slice(0, 200)}`,
        200,
      );
    }

    const parsed = parseJsonLoose(text);
    if (!parsed || typeof parsed !== 'object') {
      return this.fail(
        'provider_rejected',
        `${label} answered 200 but the reply is not word JSON ` +
        `(finishReason=${finishReason}, ${text.length} chars): ${text.slice(0, 200)}`,
        200,
      );
    }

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
      return this.fail(
        'empty_transcript',
        `${label} read the clip and returned no words (finishReason=${finishReason})`,
      );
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

// ─── The words must fit inside the audio ────────────────────────────────────
//
// Both engines we hold have answered with times that run past the end of the
// file: +15.2s on the 26.46s stand-in clip (last word "days." at 41.65s) and
// +3.06s on the 18.11s real one. The times are an OPINION about the audio, so
// they are measured against it before anybody acts on them. Nothing downstream
// could catch this on its own — the cutter trimmed silence at moments the clip
// never reaches and the captions waited for a word that never comes.

/** How far past the end a time may sit before it counts as a miss. */
export const TIMING_FIT_TOLERANCE_SECONDS = 0.05;
/** A drift bigger than this is not a stretched time base, it is a different clip. */
export const MAX_TIME_BASE_STRETCH = 3;

export interface AudioTimingFit {
  /** The words, every one of them inside the audio. */
  words: WordTimestamp[];
  /** The audio's measured length in seconds, or null when it could not be measured. */
  audioSeconds: number | null;
  /** How far past the end the engine's own times ran, in seconds. */
  overshootSeconds: number;
  /** Words thrown away because they began past the end even after the fit. */
  droppedWords: number;
  /** True when the whole time base was compressed to fit the clip. */
  timeBaseFitted: boolean;
}

/**
 * Make an engine's word times fit the audio it was given.
 *
 * A drift is usually the whole time base being stretched, not a few invented
 * words at the end — on the stand-in clip 24 of 78 words sat past the end and
 * they were the last third of the sentence she actually said. Deleting those
 * would have thrown away real speech, so a broad drift is COMPRESSED onto the
 * clip (every word kept, spacing kept, nothing past the end). A lone stray word
 * at the end is not a stretched time base: it is dropped, because a word that
 * begins after the audio ends was never spoken in this clip.
 */
export function fitWordsToAudioDuration(
  words: WordTimestamp[],
  audioSeconds: number | null | undefined,
): AudioTimingFit {
  const measured = typeof audioSeconds === 'number' && Number.isFinite(audioSeconds) && audioSeconds > 0
    ? audioSeconds
    : null;
  if (measured === null || words.length === 0) {
    return { words, audioSeconds: measured, overshootSeconds: 0, droppedWords: 0, timeBaseFitted: false };
  }

  const lastEnd = Math.max(...words.map(w => w.end));
  const overshootSeconds = Math.max(0, lastEnd - measured);

  let working = words;
  let timeBaseFitted = false;
  if (overshootSeconds > TIMING_FIT_TOLERANCE_SECONDS) {
    const late = words.filter(w => w.start >= measured).length;
    const scale = measured / lastEnd;
    if (late >= 2 && scale >= 1 / MAX_TIME_BASE_STRETCH && scale <= 1) {
      working = words.map(w => ({
        ...w,
        start: round3(w.start * scale),
        end: round3(w.end * scale),
      }));
      timeBaseFitted = true;
    }
  }

  const fitted: WordTimestamp[] = [];
  for (const w of working) {
    // A word that begins after the audio ends was never spoken in this clip.
    if (w.start >= measured) continue;
    const start = Math.min(w.start, measured);
    const end = Math.min(w.end, measured);
    if (end <= start) continue;
    fitted.push({ ...w, start, end });
  }

  return {
    words: fitted,
    audioSeconds: measured,
    overshootSeconds: round3(overshootSeconds),
    droppedWords: words.length - fitted.length,
    timeBaseFitted,
  };
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

/**
 * How long the audio actually is, measured — never taken from the engine.
 * ffprobe first; ffmpeg's own report as the fallback. Unmeasurable is `null`,
 * and a null duration never moves a word: an unknown length is not evidence.
 */
export function measureAudioDuration(audioPath: string): number | null {
  if (!fs.existsSync(audioPath)) return null;

  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', audioPath],
    { encoding: 'utf8', timeout: 30000 },
  );
  const probed = Number(`${probe.stdout || ''}`.trim());
  if (probe.status === 0 && Number.isFinite(probed) && probed > 0) return round3(probed);

  const decoded = spawnSync(
    'ffmpeg',
    ['-v', 'info', '-nostdin', '-i', audioPath, '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
  );
  const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(`${decoded.stderr || ''}`);
  if (!m) {
    console.error(`[TranscriptionService] could not measure the length of ${path.basename(audioPath)}`);
    return null;
  }
  const seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return seconds > 0 ? round3(seconds) : null;
}

// ─── Is there actually speech in this file? ─────────────────────────────────
//
// A provider returning no words is not evidence that a clip is silent. The same
// 10s clip produced 5 words on Dec 2 and 0 on Dec 5, and the empty answer went
// to the client as "we could not make out any words" — a claim nobody checked.
// So before an empty answer is believed, the audio is MEASURED: ffmpeg reports
// the loudest and average level, and how much of the file sits above the noise
// floor. Only a clip with nothing audible is allowed to end the search.

export interface AudioSpeechMeasurement {
  durationSeconds: number;
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
  /** Seconds of the file above the noise floor. */
  speechSeconds: number;
  silentSeconds: number;
  /** true = audible, false = nothing audible, null = could not measure. */
  speechPresent: boolean | null;
  /** One line, for the log and for the record. */
  verdict: string;
}

/** A file whose loudest moment is below this has nothing worth transcribing. */
export const SPEECH_MAX_VOLUME_FLOOR_DB = -45;
/** What counts as silence for the measurement (matches the cutter's floor). */
export const SPEECH_SILENCE_FLOOR_DB = -40;
/** Less sound than this is a click, not speech. */
export const SPEECH_MIN_SPEECH_SECONDS = 0.4;

/** Measure the audio with ffmpeg. Never throws: an unmeasurable file is `null`. */
export function measureAudioSpeech(audioPath: string): AudioSpeechMeasurement {
  const unknown = (verdict: string): AudioSpeechMeasurement => ({
    durationSeconds: 0, meanVolumeDb: null, maxVolumeDb: null,
    speechSeconds: 0, silentSeconds: 0, speechPresent: null, verdict,
  });

  if (!fs.existsSync(audioPath)) return unknown(`could not measure: ${path.basename(audioPath)} is not on disk`);

  const run = spawnSync(
    'ffmpeg',
    ['-v', 'info', '-nostdin', '-i', audioPath,
      '-af', `volumedetect,silencedetect=noise=${SPEECH_SILENCE_FLOOR_DB}dB:d=0.3`,
      '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
  );
  const log = `${run.stderr || ''}`;
  if (run.error || !/mean_volume/.test(log)) {
    return unknown(`could not measure the audio (ffmpeg ${run.error ? `error: ${run.error.message}` : `exit ${run.status}`})`);
  }

  const mean = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(log);
  const max = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(log);
  const toDb = (m: RegExpExecArray | null): number | null => {
    if (!m) return null;
    return m[1] === '-inf' ? -100 : Number(m[1]);
  };

  const durationMatch = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(log);
  const starts = [...log.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map(m => Number(m[1]));
  const ends = [...log.matchAll(/silence_end:\s*([\d.]+)/g)].map(m => Number(m[1]));
  const durationSeconds = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : (ends.length ? ends[ends.length - 1] : 0);

  let silentSeconds = 0;
  for (let i = 0; i < starts.length; i++) {
    const start = Math.max(0, starts[i]);
    const end = i < ends.length ? ends[i] : durationSeconds;
    if (end > start) silentSeconds += end - start;
  }
  const speechSeconds = Math.max(0, durationSeconds - silentSeconds);

  const meanVolumeDb = toDb(mean);
  const maxVolumeDb = toDb(max);
  const speechPresent = maxVolumeDb === null
    ? null
    : maxVolumeDb > SPEECH_MAX_VOLUME_FLOOR_DB && speechSeconds >= SPEECH_MIN_SPEECH_SECONDS;

  const verdict =
    `${durationSeconds.toFixed(2)}s, mean ${meanVolumeDb === null ? '?' : meanVolumeDb.toFixed(1)} dB, ` +
    `max ${maxVolumeDb === null ? '?' : maxVolumeDb.toFixed(1)} dB, ` +
    `${speechSeconds.toFixed(2)}s of sound above ${SPEECH_SILENCE_FLOOR_DB} dB ` +
    `(${silentSeconds.toFixed(2)}s of silence) → ${speechPresent === null ? 'unknown' : speechPresent ? 'speech present' : 'no speech'}`;

  return { durationSeconds, meanVolumeDb, maxVolumeDb, speechSeconds, silentSeconds, speechPresent, verdict };
}

/**
 * The second ask goes out as plain 16kHz mono PCM: one fewer variable between
 * two runs of the same clip, and the format every engine reads without a guess
 * about the container.
 */
export function normaliseAudioForRetry(audioPath: string): { bytes: Buffer; mime: string } | null {
  const out = path.join(os.tmpdir(), `transcribe-retry-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
  try {
    const run = spawnSync(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-y', '-i', audioPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out],
      { encoding: 'utf8', timeout: 60000 },
    );
    if (run.status !== 0 || !fs.existsSync(out)) {
      console.error(`[TranscriptionService] could not normalise the audio for a retry: ${`${run.stderr || ''}`.slice(0, 200)}`);
      return null;
    }
    const bytes = fs.readFileSync(out);
    return bytes.length > 0 ? { bytes, mime: 'audio/wav' } : null;
  } catch (err: any) {
    console.error(`[TranscriptionService] could not normalise the audio for a retry: ${err?.message || err}`);
    return null;
  } finally {
    try { fs.rmSync(out, { force: true }); } catch { /* best effort */ }
  }
}

/**
 * A failure a second ask could fix. A rejected key or a missing file cannot be
 * fixed by asking again; an answer that arrived empty or unusable can.
 */
export function isRetryableFailure(failure: TranscriptionFailure): boolean {
  if (failure.reason === 'empty_transcript') return true;
  if (failure.reason === 'unreachable') return true;
  // It answered 200 and gave us nothing usable — the truncation/parse case.
  if (failure.reason === 'provider_rejected' && failure.status === 200) return true;
  return false;
}

/** Injectable seams so the suite can prove the retry without a paid call. */
export interface TranscriptionDeps {
  /** The audio's own length, so the words can be held to it. */
  measureDuration?(audioPath: string): number | null | Promise<number | null>;
  measureSpeech?(audioPath: string): AudioSpeechMeasurement | Promise<AudioSpeechMeasurement>;
  retryAudio?(audioPath: string): { bytes: Buffer; mime: string } | null;
  runEngine?(engine: TranscriptionEngine, bytes: Buffer, mime: string): Promise<TranscriptionOutcome>;
}

export const transcriptionService = new TranscriptionService();
