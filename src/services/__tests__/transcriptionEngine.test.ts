/**
 * The clip has to be HEARD before a frame can be cut.
 *
 * `whisper-1` is not enabled on our OpenAI project — every EDIT with captions
 * died with HTTP 403 "does not have access to model whisper-1" before a single
 * frame was cut. This suite exercises the engines we do hold, on the real clip,
 * through the real graph: audioAnalyzer extracts the audio, transcriptionService
 * asks each engine in turn, and the words come back with timings.
 *
 * Run: node --import tsx --test src/services/__tests__/transcriptionEngine.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

import {
  TranscriptionService,
  normaliseWords,
  parseJsonLoose,
  spreadWordsProportionally,
  measureAudioSpeech,
  fitWordsToAudioDuration,
} from '../transcriptionService.js';
import { audioAnalyzer } from '../audioAnalyzer.js';
import {
  wordErrorRate,
  missingWords,
  formatWordErrorRate,
} from '../speechAccuracy.js';

// /tmp is rebuilt without warning, so the real clip falls back to the one kept
// in the shared workspace — a fixture that vanished is not a failing feature.
const REAL_CLIP = fs.existsSync('/tmp/talk.mp4')
  ? '/tmp/talk.mp4'
  : '/home/team/shared/edit-chat-proof/talking-clip.mp4';
const hasEngineKey = !!(process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY);

// ─── Parsing: the shapes the engines really answer with ─────────────────────

test('a real Gemini reply parses into word timings, fence and all', () => {
  // Captured from gemini-2.5-flash on /tmp/talk.mp4 — models sometimes fence
  // JSON despite JSON mode, so the parser has to survive it.
  const raw = '```json\n{"words":[{"word":"Um,","start":0.0,"end":0.4},' +
    '{"word":"so","start":0.44,"end":0.8},{"word":"I","start":0.81,"end":1.16}],"language":"en"}\n```';
  const parsed = parseJsonLoose(raw);
  const words = normaliseWords(parsed.words);
  assert.equal(words.length, 3);
  assert.equal(words[0].text, 'Um,');
  assert.deepEqual([words[1].start, words[1].end], [0.44, 0.8]);
  assert.equal(parsed.language, 'en');
});

test('word times are made sane: no overlap, no negative, no zero-length word', () => {
  const words = normaliseWords([
    { word: 'one', start: 2.0, end: 2.4 },
    { word: 'two', start: 1.0, end: 1.2 },   // goes backwards
    { word: 'three', start: 2.4, end: 2.4 }, // zero length
    { word: '', start: 3, end: 4 },          // nothing to say
  ]);
  assert.equal(words.length, 3);
  for (let i = 1; i < words.length; i++) {
    assert.ok(words[i].start >= words[i - 1].end, `word ${i} starts before the one before it ended`);
    assert.ok(words[i].end > words[i].start, `word ${i} has no duration`);
  }
});

test('a transcript with no word times is spread, and says so with confidence 0', () => {
  const words = spreadWordsProportionally('this is a test of the fallback');
  assert.equal(words.length, 7);
  assert.equal(words[0].start, 0);
  assert.ok(words.every(w => w.confidence === 0), 'fallback timings must not claim confidence');
});

// ─── The words must land inside the audio ─────────────────────────────────
//
// Both engines answered with times past the end of the file: the last word of
// the 26.46s stand-in clip sat at 41.65s (+15.2s), and the 18.11s clip ran
// +3.06s over. Those times drove real cuts and real captions, so they are
// measured against the audio before the result is accepted.

test('word times past the end of the audio are pulled back inside it', () => {
  // The real shape of it: the last third of the sentence carried times the
  // clip never reaches. Compressing the time base keeps every word.
  const words = normaliseWords([
    { word: 'okay', start: 0.38, end: 0.88 },
    { word: 'sister', start: 27.09, end: 27.42 },
    { word: 'days', start: 41.25, end: 41.65 },
  ]);
  const fit = fitWordsToAudioDuration(words, 26.46);
  assert.equal(fit.words.length, 3, 'a stretched time base must not cost us words');
  assert.equal(fit.timeBaseFitted, true, 'the fit must say it happened');
  assert.ok(Math.abs(fit.overshootSeconds - 15.19) < 0.02, `overshoot was ${fit.overshootSeconds}s`);
  assert.ok(fit.words[2].end <= 26.46, `last word still ends at ${fit.words[2].end}s past the audio`);
  for (let i = 1; i < fit.words.length; i++) {
    assert.ok(fit.words[i].start >= fit.words[i - 1].end, `word ${i} now overlaps the one before it`);
  }
});

test('a word that begins after the audio ends is dropped, not left outside the clip', () => {
  const words = normaliseWords([
    { word: 'one', start: 0.5, end: 0.9 },
    { word: 'two', start: 1.5, end: 1.9 },
    { word: 'ghost', start: 12.0, end: 12.3 },
  ]);
  const fit = fitWordsToAudioDuration(words, 10);
  assert.equal(fit.words.length, 2, 'a word that starts past the end was never spoken in this clip');
  assert.equal(fit.droppedWords, 1);
  assert.equal(fit.timeBaseFitted, false, 'one stray word is not a stretched time base');
  assert.ok(fit.words.every(w => w.end <= 10));
});

test('an unmeasurable audio length moves no word', () => {
  const words = normaliseWords([{ word: 'one', start: 0.5, end: 0.9 }]);
  const fit = fitWordsToAudioDuration(words, null);
  assert.equal(fit.words.length, 1);
  assert.deepEqual([fit.words[0].start, fit.words[0].end], [0.5, 0.9]);
});

test('the service holds an engine answer to the length of the audio it read', async () => {
  const clip = makeClip('tone.wav', 'tone'); // 2.0s of tone
  try {
    const service = new TranscriptionService({
      runEngine: async () => ({
        ok: true,
        result: {
          fullText: 'one two three',
          words: normaliseWords([
            { word: 'one', start: 0.1, end: 0.4 },
            { word: 'two', start: 3.0, end: 3.4 },
            { word: 'three', start: 9.0, end: 9.4 },
          ]),
        },
      }),
    });
    const outcome = await service.transcribeDetailed(clip);
    assert.ok(outcome.ok, `the answer should be accepted: ${outcome.ok ? '' : outcome.detail}`);
    if (!outcome.ok) return;
    const { words, duration } = outcome.result;
    assert.equal(duration, 2, `the accepted result must carry the measured length, got ${duration}`);
    assert.ok(words.length > 0, 'the words must survive');
    assert.ok(
      words[words.length - 1].end <= 2,
      `no word may end past the audio: last ends at ${words[words.length - 1].end}s`,
    );
  } finally {
    fs.rmSync(path.dirname(clip), { recursive: true, force: true });
  }
});

// ─── The real clip, through the real graph ─────────────────────────────────

test('the real clip is transcribed by an engine we hold, with word-level timings', { skip: !hasEngineKey && 'no engine key in this environment' }, async () => {
  const audio = await audioAnalyzer.extractAudioDetailed(REAL_CLIP);
  assert.ok(audio.ok, `audio could not be extracted from ${REAL_CLIP}`);
  if (!audio.ok) return;

  try {
    const outcome = await new TranscriptionService().transcribeDetailed(audio.path);
    assert.ok(outcome.ok, `no engine could read the clip: ${outcome.ok ? '' : outcome.detail}`);
    if (!outcome.ok) return;

    const { words, fullText, engine } = outcome.result;
    assert.ok(engine, 'the run must name the engine that answered');
    // "words.length >= 1" is gone: it passed on a transcript that had lost most
    // of the clip. The floor is MEASURED — speech runs about 3 words per second
    // of audible sound, and the committed fixture clip measured 78 words over
    // 23.88s of speech (3.27/s). A transcript that comes back under 1.5 words per
    // audible second did not hear the clip, whatever its word count.
    const measured = measureAudioSpeech(audio.path);
    const perSpeechSecond = words.length / Math.max(measured.speechSeconds, 0.001);
    assert.ok(
      perSpeechSecond >= 1.5,
      `expected at least 1.5 words per second of audible speech, got ${perSpeechSecond.toFixed(2)} ` +
      `(${words.length} words over ${measured.speechSeconds.toFixed(2)}s of sound)`,
    );
    assert.ok(fullText.trim().length > 0, 'a transcript with words must carry its text');
    // Only the long stand-in clip is known to say these; the shared proof clip
    // is a different recording, and a fixture that changed is not a failure.
    if (REAL_CLIP === '/tmp/talk.mp4') {
      assert.ok(/etsy/i.test(fullText), `the transcript should contain the spoken word "Etsy", got: ${fullText}`);
      assert.ok(/um|uh/i.test(fullText), 'the fillers the cutter removes must survive transcription');
    }

    for (let i = 1; i < words.length; i++) {
      assert.ok(words[i].start >= words[i - 1].start, `word ${i} starts before the word before it`);
      assert.ok(words[i].end >= words[i].start, `word ${i} ends before it starts`);
    }
    // The clip is 18.11s; the last word must land inside it, not past the end.
    assert.ok(words[words.length - 1].end <= 20, `last word ends at ${words[words.length - 1].end}s`);
    console.log(`[test] engine=${engine} words=${words.length} first="${words[0].text}" last="${words[words.length - 1].text}"`);
  } finally {
    audioAnalyzer.cleanup(audio.path);
  }
});

// ─── The accuracy number, against a script we know word for word ────────────
//
// Every other transcription test here checks a shape. This one checks RECALL: the
// committed fixture clip is a spoken read of a committed script, so the words
// spoken are known exactly and the transcript can be scored instead of eyeballed.
// Measured 2026-12-05 on gemini-2.5-flash: WER 8.6%, recall 92.6%. The floors sit
// below that — a provider's ordinary run-to-run variation must not fail the suite,
// but a transcript that lost the clip must.
const FIXTURE_DIR = path.join(process.cwd(), 'temp', 'edit-speech-accuracy');
const FIXTURE_CLIP = path.join(FIXTURE_DIR, 'clip.mp4');
const FIXTURE_SCRIPT = path.join(FIXTURE_DIR, 'script.txt');
const RECALL_FLOOR = 0.85;
const WER_CEILING = 0.15;

test('the fixture clip is transcribed at the measured recall floor', {
  skip: !hasEngineKey && 'no engine key in this environment',
}, async () => {
  if (!fs.existsSync(FIXTURE_CLIP) || !fs.existsSync(FIXTURE_SCRIPT)) {
    assert.fail(`the speech-accuracy fixture is missing: ${FIXTURE_CLIP} / ${FIXTURE_SCRIPT}`);
  }
  const script = fs.readFileSync(FIXTURE_SCRIPT, 'utf8');
  const audio = await audioAnalyzer.extractAudioDetailed(FIXTURE_CLIP);
  assert.ok(audio.ok, 'the fixture clip must have an audio track');
  if (!audio.ok) return;

  try {
    const outcome = await new TranscriptionService().transcribeDetailed(audio.path);
    assert.ok(outcome.ok, `no engine could read the fixture clip: ${outcome.ok ? '' : outcome.detail}`);
    if (!outcome.ok) return;

    const alignment = wordErrorRate(script, outcome.result.fullText);
    console.log(`[test] ${formatWordErrorRate(alignment)}`);
    assert.ok(
      alignment.recall >= RECALL_FLOOR,
      `the transcript must recover at least ${RECALL_FLOOR * 100}% of the spoken words: ${formatWordErrorRate(alignment)} ` +
      `— lost: ${missingWords(alignment).join(' ')}`,
    );
    assert.ok(
      alignment.wer <= WER_CEILING,
      `the transcript must stay under ${WER_CEILING * 100}% WER: ${formatWordErrorRate(alignment)}`,
    );
  } finally {
    audioAnalyzer.cleanup(audio.path);
  }
});

test('a muted clip is a named cause, not a crash', { skip: !hasEngineKey && 'no engine key in this environment' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muted-'));
  const muted = path.join(dir, 'muted.mp4');
  try {
    execFileSync('ffmpeg', [
      '-y', '-v', 'error', '-i', REAL_CLIP,
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-map', '0:v', '-map', '1:a', '-shortest', '-c:v', 'copy', '-c:a', 'aac', muted,
    ]);
  } catch (err: any) {
    fs.rmSync(dir, { recursive: true, force: true });
    assert.fail(`could not build the muted clip: ${err?.message || err}`);
    return;
  }

  try {
    const audio = await audioAnalyzer.extractAudioDetailed(muted);
    assert.ok(audio.ok, 'the muted clip still has an audio stream');
    if (!audio.ok) return;
    try {
      const outcome = await new TranscriptionService().transcribeDetailed(audio.path);
      assert.equal(outcome.ok, false, 'a silent clip must not produce a transcript');
      if (outcome.ok) return;
      assert.equal(outcome.reason, 'empty_transcript', `expected empty_transcript, got ${outcome.reason}: ${outcome.detail}`);
    } finally {
      audioAnalyzer.cleanup(audio.path);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── An empty answer is measured before it is believed ─────────────────────
//
// The same clip gave 5 words on Dec 2 and 0 on Dec 5, and the 0 was passed to
// the client as "we could not make out any words" over audio nobody had
// listened to. These tests hold the engine to the new rule: measure, retry
// once, and only then say nothing was heard.

function makeClip(name: string, source: 'tone' | 'silence'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `transcribe-${source}-`));
  const file = path.join(dir, name);
  const args = source === 'tone'
    ? ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-ac', '1', '-ar', '16000', file]
    : ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '2', '-ac', '1', '-ar', '16000', file];
  execFileSync('ffmpeg', args);
  return file;
}

test('the measurement tells audible audio from silence', () => {
  const tone = makeClip('tone.wav', 'tone');
  const silent = makeClip('silent.wav', 'silence');
  try {
    const loud = measureAudioSpeech(tone);
    assert.equal(loud.speechPresent, true, `a 300Hz tone is audible: ${loud.verdict}`);
    assert.ok(loud.speechSeconds > 1, `expected sound in most of the file: ${loud.verdict}`);

    const quiet = measureAudioSpeech(silent);
    assert.equal(quiet.speechPresent, false, `an empty track has no speech: ${quiet.verdict}`);
    console.log(`[test] measured tone → ${loud.verdict}`);
    console.log(`[test] measured silence → ${quiet.verdict}`);
  } finally {
    for (const f of [tone, silent]) fs.rmSync(path.dirname(f), { recursive: true, force: true });
  }
});

test('an empty answer over audible audio is retried once, and the retry is used', { skip: !hasEngineKey && 'no engine key in this environment' }, async () => {
  const clip = makeClip('tone.wav', 'tone');
  const calls: Array<{ engine: string; mime: string }> = [];
  try {
    const service = new TranscriptionService({
      runEngine: async (engine, _bytes, mime) => {
        calls.push({ engine, mime });
        if (calls.length === 1) {
          return { ok: false, reason: 'empty_transcript', detail: 'first ask came back empty' };
        }
        return {
          ok: true,
          result: {
            fullText: 'one two three',
            words: normaliseWords([
              { word: 'one', start: 0, end: 0.3 },
              { word: 'two', start: 0.3, end: 0.6 },
              { word: 'three', start: 0.6, end: 0.9 },
            ]),
          },
        };
      },
    });

    const outcome = await service.transcribeDetailed(clip);
    assert.equal(calls.length, 2, 'the empty answer over audible audio must be asked once more');
    assert.equal(calls[1].mime, 'audio/wav', 'the retry goes out as plain 16kHz mono PCM');
    assert.ok(outcome.ok, `the retry's words must be used: ${outcome.ok ? '' : outcome.detail}`);
    if (!outcome.ok) return;
    assert.equal(outcome.result.words.length, 3);
    assert.equal(outcome.result.engine, 'gemini-2.5-flash', 'the engine that answered is named');
  } finally {
    fs.rmSync(path.dirname(clip), { recursive: true, force: true });
  }
});

test('a genuinely silent clip ends the search without a retry', { skip: !hasEngineKey && 'no engine key in this environment' }, async () => {
  const clip = makeClip('silent.wav', 'silence');
  let calls = 0;
  try {
    const service = new TranscriptionService({
      runEngine: async () => {
        calls += 1;
        return { ok: false, reason: 'empty_transcript', detail: 'nothing heard' };
      },
    });
    const outcome = await service.transcribeDetailed(clip);
    assert.equal(outcome.ok, false);
    assert.equal(calls, 1, 'a clip with nothing audible is not asked about twice');
    if (outcome.ok) return;
    assert.equal(outcome.reason, 'empty_transcript');
  } finally {
    fs.rmSync(path.dirname(clip), { recursive: true, force: true });
  }
});

test('only after the retry does an empty answer reach the client — and it names the cause', { skip: !hasEngineKey && 'no engine key in this environment' }, async () => {
  const clip = makeClip('tone.wav', 'tone');
  let calls = 0;
  try {
    const service = new TranscriptionService({
      runEngine: async () => {
        calls += 1;
        return { ok: false, reason: 'empty_transcript', detail: 'nothing heard' };
      },
    });
    const outcome = await service.transcribeDetailed(clip);
    assert.equal(outcome.ok, false);
    assert.equal(calls, 2, 'one retry, no more');
    if (outcome.ok) return;
    assert.equal(outcome.reason, 'empty_transcript');
    assert.match(outcome.detail, /speech present/i, `the cause must name the measurement: ${outcome.detail}`);
    assert.match(outcome.detail, /retry/i, `the cause must name the retry: ${outcome.detail}`);
  } finally {
    fs.rmSync(path.dirname(clip), { recursive: true, force: true });
  }
});
