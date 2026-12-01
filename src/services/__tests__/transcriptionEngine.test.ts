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
} from '../transcriptionService.js';
import { audioAnalyzer } from '../audioAnalyzer.js';

const REAL_CLIP = '/tmp/talk.mp4';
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
    assert.ok(words.length >= 20, `expected real words, got ${words.length}`);
    assert.ok(/etsy/i.test(fullText), `the transcript should contain the spoken word "Etsy", got: ${fullText}`);
    assert.ok(/um|uh/i.test(fullText), 'the fillers the cutter removes must survive transcription');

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
