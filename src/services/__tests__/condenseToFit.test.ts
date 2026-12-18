/**
 * CONDENSE-TO-FIT: the guard repairs instead of giving up, and "…doing that." is a
 * complete sentence (Dec 18 — Railway trace project 6d1e4873 at 15s).
 *
 * Two defects, both on HER 15-second brief:
 *   1. the quality pass rewrote the script into lines that broke a guard, and the
 *      condense gave up instead of feeding those failures back for a repair;
 *   2. "You can spend hundreds doing that." was refused as a trailing fragment
 *      because it ends on "that" — it is a complete sentence.
 *
 * All $0: pure guards and a stubbed model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { condenseGuards, condenseScriptToFit, MAX_CONDENSE_REPAIRS } from '../condenseToFit.js';
import { splitClientSentences } from '../clientCopySentences.js';

/** HER brief, verbatim (the 15s brief that ran on Railway). */
const HER_BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! Save time and money, get more done without doing a lot! ' +
  'Join today- go to EmpireLaunchAI.com';

const SENTENCES = splitClientSentences(HER_BRIEF);
const DURATIONS = [6, 6, 5]; // the 15s plan's three scenes

/** The script that passes every guard at 15s. */
const FIXED = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Join today- go to EmpireLaunchAI.com',
];

/** The quality pass's rewrite from the Railway trace — 20 words in an 18-word scene. */
const REJECTED = [
  'Are you sick and tired of paying for Credits to get 1 thing done? You can spend hundreds doing that.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Join today- go to EmpireLaunchAI.com',
];

const guard = (lines: string[]) => condenseGuards({ lines, durations: DURATIONS, sentences: SENTENCES });

// ═══ 1. "…doing that." IS A COMPLETE SENTENCE ════════════════════════════════
test('a line ending "You can spend hundreds doing that." passes the guards', () => {
  const g = guard([
    'Sick and tired of paying for credits to get 1 thing done? You can spend hundreds doing that.',
    FIXED[1],
    FIXED[2],
  ]);
  assert.deepEqual(g.failures.filter((f) => /trails off/.test(f)), []);
  assert.equal(g.ok, true, g.failures.join('; '));
});

test('"I think that." is still a trailing fragment', () => {
  const g = guard([
    'Are you sick and tired of paying for credits to get 1 thing done? I think that.',
    FIXED[1],
    FIXED[2],
  ]);
  assert.ok(g.failures.some((f) => /trails off on "that"/.test(f)), g.failures.join('; '));
});

test('the trace line fails on its word count only — not on "that"', () => {
  const g = guard(REJECTED);
  assert.ok(g.failures.some((f) => /scene 1 has 20 words but room for 18 in 6s/.test(f)), g.failures.join('; '));
  assert.deepEqual(g.failures.filter((f) => /trails off/.test(f)), []);
});

// ═══ 2. A GUARD-BREAKING REWRITE IS REPAIRED, NOT THROWN AWAY ════════════════
function stub(repairLines: string[]) {
  const requests: string[] = [];
  const callModel = async (request: string) => {
    requests.push(request);
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'rewrite', lines: REJECTED, reason: 'chopped' } };
    if (/FIX A REJECTED SHORT SCRIPT/.test(request)) return { script: { lines: repairLines } };
    return { script: { lines: FIXED } };
  };
  return { callModel, requests };
}

test('the quality pass rewrite breaks a guard, the failures are fed back, the repair lands', async () => {
  const { callModel, requests } = stub(FIXED);
  const res = await condenseScriptToFit({ sentences: SENTENCES, durations: DURATIONS, durationSeconds: 15, callModel });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.lines, FIXED);
  assert.equal(res.qualityVerdict, 'rewrite');
  assert.equal(requests.length, 3, 'write, quality pass, one repair');
  assert.ok(/FIX A REJECTED SHORT SCRIPT/.test(requests[2]));
  assert.ok(/scene 1 has 20 words but room for 18 in 6s/.test(requests[2]), 'the repair names the broken guard');
});

test('a repair that keeps breaking the guard is bounded and still refuses', async () => {
  const { callModel, requests } = stub(REJECTED);
  const res = await condenseScriptToFit({ sentences: SENTENCES, durations: DURATIONS, durationSeconds: 15, callModel });
  assert.equal(res.ok, false);
  assert.equal(requests.length, 2 + MAX_CONDENSE_REPAIRS, 'write, quality pass, then MAX repairs');
  assert.ok(res.failures?.some((f) => /20 words but room for 18/.test(f)));
});
