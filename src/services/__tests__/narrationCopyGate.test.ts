/**
 * A VIDEO THAT SAYS A LINE SHE NEVER WROTE CANNOT BE DELIVERED (owner, Dec 11).
 *
 * "the check before video goes to production is supposed to check over everything"
 *
 * Row `video_projects` 2fc964d9 (30s, faceless) planned five lines. Two of them the
 * client never wrote:
 *   #2 "Want the look clean and bold? Go to Empirelaunchai.com."
 *   #3 "If you're comparing options, pick The IAre you sick and tired of paying for."
 * Every flag the delivery gate had — length, fps, frame count, black, freeze, silence,
 * audio streams, hard cut — measured the FILE, and that file would have passed all of
 * them. Nothing asked whose words the voice was saying, so it shipped.
 *
 * These tests use THAT ROW'S OWN STRINGS, in both directions, against the real gate:
 *   · the script it actually planned (two invented lines) must be REFUSED, with the
 *     offending line named in the refusal the client reads;
 *   · the post-pass script (`enforceWholeClientSentences`, strict) must PASS.
 *
 * The file itself is a CLEAN render in both cases, so the only thing that can change
 * the verdict is the words. No paid calls, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

import {
  runRenderQcGate,
  qcDeliveryDecision,
  checkNarrationIsClientCopy,
} from '../renderQcGate.js';
import { enforceWholeClientSentences } from '../clientCopySentences.js';

const WORK = path.join(process.cwd(), 'temp', 'narration-copy-gate-tests');
const STILL = path.join(WORK, 'still.png');
const CLEAN = path.join(WORK, 'clean.mp4');
const SELECTED = 5;
const BAND = { min: SELECTED - 0.5, max: SELECTED + 0.5 };

function ff(args: string[]): void {
  execFileSync('ffmpeg', ['-y', '-v', 'error', ...args], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}
const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A clean 5s 9:16 render that really moves and really speaks — nothing for the FILE
 *  flags to object to, so the words are the only thing under test. */
function cleanRender(out: string): void {
  fs.mkdirSync(WORK, { recursive: true });
  if (!fs.existsSync(STILL)) ff(['-f', 'lavfi', '-i', 'testsrc2=s=540x960', '-frames:v', '1', STILL]);
  ff(['-loop', '1', '-i', STILL,
    '-f', 'lavfi', '-i', 'sine=frequency=320:sample_rate=44100',
    '-t', String(SELECTED),
    '-vf', "zoompan=z='min(1.0+0.0012*on,1.30)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=540x960:fps=30",
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', out]);
}

// ── row 2fc964d9's own strings ────────────────────────────────────────────────
// Her eight whole sentences, exactly as the row stored them (the welded "I" on the
// first is already gone — see clientCopyThirtySecondRun.test.ts, DEFECT D).
const HER_EIGHT = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'Spending hundreds to accomplish tasks.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Stop wasting hours doing it all!',
  'Pay a low monthly fee, type in what I want and the video is made.',
  'Edits- upload your video and it cuts the gaps and pauses!',
  'Save time and money, get more done without doing a lot!',
  'Joint today- go to EmpireLaunchAI.com',
];

const INVENTED_2 = 'Want the look clean and bold? Go to Empirelaunchai.com.';
const INVENTED_3 = 'If you\u2019re comparing options, pick The IAre you sick and tired of paying for.';

/** `metadata.plan.scenes` exactly as that row stored it — the five lines it planned. */
function originalScript(): Array<{ sceneNumber: number; duration: number; narration: string; visualPrompt: string }> {
  return [
    { sceneNumber: 1, duration: 8, narration: 'IAre you sick and tired of paying for credits to get 1 thing done?', visualPrompt: 'a woman at a desk in a bright clean room' },
    { sceneNumber: 2, duration: 8, narration: INVENTED_2, visualPrompt: 'a phone showing a dashboard' },
    { sceneNumber: 3, duration: 6, narration: INVENTED_3, visualPrompt: 'a person comparing laptops' },
    { sceneNumber: 4, duration: 6, narration: 'Edits- upload your video and it cuts the gaps and pauses! Save time and money.', visualPrompt: 'a video editor on a laptop' },
    { sceneNumber: 5, duration: 6, narration: 'Save time and money, get more done without doing a lot!', visualPrompt: 'a relaxed maker with coffee' },
  ];
}

/** The post-pass script: what the pipeline hands the renderer after the strict
 *  whole-sentence pass (#209). Same row, same strings — nothing written for the test. */
function postPassScript(): Array<{ sceneNumber: number; narration: string }> {
  return enforceWholeClientSentences(originalScript(), HER_EIGHT, { strict: true }).script
    .map((s) => ({ sceneNumber: Number(s.sceneNumber), narration: String(s.narration ?? '') }));
}

const gate = (scriptNarration: Array<{ sceneNumber: number; narration: string }>, clientSentences: string[] | null) =>
  runRenderQcGate({
    media: CLEAN,
    workDir: path.join(WORK, `gate-${Math.random().toString(36).slice(2)}`),
    selectedSeconds: SELECTED,
    band: BAND,
    voiceChosen: true,
    scriptNarration,
    clientSentences,
    trace: () => {},
  });

// ── 1. the words check itself, both directions, on that row's strings ─────────
test('the script it actually planned is refused, and both invented lines are named', () => {
  const check = checkNarrationIsClientCopy(originalScript(), HER_EIGHT);
  assert.equal(check.checked, true);
  assert.equal(check.ok, false);
  // 2 and 3 are the planner's own lines; 4 is her sentence welded onto a fragment of
  // another of her lines ("Save time and money.") — also not a whole sentence of hers.
  assert.deepEqual(check.offending.map((o) => o.sceneNumber), [2, 3, 4]);
  assert.equal(check.offending[0]!.narration, INVENTED_2);
  assert.equal(check.offending[1]!.narration, INVENTED_3);
  assert.equal(check.offending[2]!.narration, 'Edits- upload your video and it cuts the gaps and pauses! Save time and money.');
});

test('the post-pass script passes — every line is one of her whole sentences', () => {
  const script = postPassScript();
  const check = checkNarrationIsClientCopy(script, HER_EIGHT);
  assert.equal(check.checked, true);
  assert.equal(check.ok, true, `offending: ${JSON.stringify(check.offending)}`);
  assert.deepEqual(check.offending, []);
  // And her site line is still spoken, last.
  const lastLine = String(script[script.length - 1]!.narration ?? '');
  assert.ok(lastLine.includes('Joint today- go to EmpireLaunchAI.com'), lastLine);
});

test('a scene that says nothing is allowed; one of her chat ANSWERS is not', () => {
  const silentOk = checkNarrationIsClientCopy([{ sceneNumber: 1, narration: '' }], HER_EIGHT);
  assert.equal(silentOk.ok, true);
  assert.deepEqual(silentOk.silent, [1]);
  const answer = checkNarrationIsClientCopy([{ sceneNumber: 1, narration: 'Black is fine' }], HER_EIGHT);
  assert.equal(answer.ok, false);
  assert.match(answer.offending[0]!.why, /answer/);
});

test('with no record of her copy there is nothing to compare, so nothing is refused', () => {
  const check = checkNarrationIsClientCopy(originalScript(), []);
  assert.equal(check.checked, false);
  assert.equal(check.ok, true, 'the planner may write narration when her brief was an idea, not copy');
});

// ── 2. the DELIVERY DECISION refuses it — same clean file, wrong words ────────
test('a clean file whose script says a line she never wrote is NOT delivered, and the refusal names the line', async () => {
  cleanRender(CLEAN);
  const before = sha(CLEAN);

  const result = await gate(originalScript(), HER_EIGHT);

  assert.equal(result.delivered, false, 'the video must not be delivered');
  assert.ok(result.report.flags.includes('narration_not_client_copy'), `flags: ${result.report.flags.join(',')}`);
  assert.deepEqual(result.steps, [], 'no repair is spent on a script that says the wrong words');
  assert.equal(result.media, CLEAN);
  assert.equal(sha(CLEAN), before, 'the file is not touched');

  const decision = qcDeliveryDecision(result);
  assert.equal(decision.deliver, false);
  assert.equal(decision.releaseQuota, true, 'a video we did not make costs her nothing');
  assert.ok(decision.refusal, 'she gets one question');

  const content = decision.refusal!.turn.content;
  // THE REFUSAL NAMES THE OFFENDING LINE — the line, in her chat, is what she can check.
  // (The quote drops the line's own full stop; the words are verbatim.)
  const says = (line: string) => content.includes(line.replace(/[.\s]+$/, ''));
  assert.ok(says(INVENTED_2), `refusal does not name the invented line:\n${content}`);
  assert.ok(says(INVENTED_3), `refusal does not name the second invented line:\n${content}`);
  assert.ok(!/charge|billing|refund|\$|\bprice\b/i.test(content), `a refusal must never mention money:\n${content}`);
  assert.equal(result.report.measured.narration_not_client_copy!.includes(INVENTED_2), true);
});

// ── 3. the same clean file with HER words is delivered ───────────────────────
test('the same clean file with the post-pass script IS delivered', async () => {
  cleanRender(CLEAN);
  const before = sha(CLEAN);

  const result = await gate(postPassScript(), HER_EIGHT);

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.deepEqual(result.report.flags, []);
  assert.equal(result.words.checked, true);
  assert.equal(result.words.ok, true);
  assert.equal(result.refusal, null);
  assert.equal(sha(CLEAN), before, 'a clean video is delivered untouched');
  assert.equal(qcDeliveryDecision(result).deliver, true);
});
