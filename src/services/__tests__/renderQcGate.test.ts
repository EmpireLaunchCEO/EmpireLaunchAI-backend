/**
 * THE RENDER CHECKER STOPS A FLAGGED VIDEO (owner, Nov 30).
 * "stop a flagged video. depending on the flag, the AI should be able to correct it
 *  to get it send through"
 *
 * These tests build REAL local renders with ffmpeg, inject a REAL defect into them,
 * run the gate, and then MEASURE THE OUTPUT FILE with ffprobe/ffmpeg — never the
 * filter string the repair used. A video that is already clean must come out byte for
 * byte identical: no needless re-encode (rule 11).
 *
 * No paid calls, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import {
  runRenderQcGate,
  measureDelivered,
  qcDeliveryDecision,
  type QcGateResult,
  type QcInterval,
} from '../renderQcGate.js';
import { concatClips } from '../sceneVideoPipelineService.js';

const WORK = path.join(process.cwd(), 'temp', 'render-qc-gate-tests');
const STILL = path.join(WORK, 'still.png');
const SELECTED = 5;
const BAND = { min: SELECTED - 0.5, max: SELECTED + 0.5 };

function ff(args: string[]): void {
  execFileSync('ffmpeg', ['-y', '-v', 'error', ...args], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function stderrOf(args: string[]): string {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', ...args], { maxBuffer: 64 * 1024 * 1024 });
  return String(r.stderr || '');
}

// ── independent measurements of the OUTPUT file (not the gate's own probe) ──────
function durationOf(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]).toString();
  return Math.round(parseFloat(out.trim()) * 100) / 100;
}
function fpsOf(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'default=nw=1:nk=1', file]).toString().trim();
  const [n, d] = out.split('/').map(Number);
  return Math.round((n / (d || 1)) * 100) / 100;
}
function audioStreamsOf(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]).toString().trim();
  return out ? out.split('\n').filter(Boolean).length : 0;
}
function freezeCount(file: string): number {
  return (stderrOf(['-i', file, '-vf', 'freezedetect=n=-60dB:d=2', '-f', 'null', '-']).match(/freeze_start/g) || []).length;
}
function blackCount(file: string): number {
  return (stderrOf(['-i', file, '-vf', 'blackdetect=d=0.1:pix_th=0.10', '-f', 'null', '-']).match(/black_start/g) || []).length;
}
function silenceCount(file: string): number {
  return (stderrOf(['-i', file, '-af', 'silencedetect=noise=-35dB:d=1', '-f', 'null', '-']).match(/silence_start/g) || []).length;
}
function hardCuts(file: string): number {
  const out = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file,
    '-vf', "select='gt(scene,0.4)',metadata=print:file=-", '-f', 'null', '-'], { maxBuffer: 64 * 1024 * 1024 });
  return (String(out.stdout || '').match(/scene_score/g) || []).length;
}
const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ── fixtures ───────────────────────────────────────────────────────────────────
/** A 9:16 clip that really moves (a slow push-in on a still) and really speaks. */
function movingClip(out: string, seconds: number, opts: { fps?: number; audio?: 'tone' | 'none' | 'gap'; zoomFrom?: number } = {}): void {
  const fps = opts.fps ?? 30;
  const zoomFrom = opts.zoomFrom ?? 1.0;
  const args = ['-loop', '1', '-i', STILL];
  if (opts.audio !== 'none') args.push('-f', 'lavfi', '-i', 'sine=frequency=320:sample_rate=44100');
  args.push('-t', String(seconds),
    '-vf', `zoompan=z='min(${zoomFrom}+0.0012*on,1.30)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=540x960:fps=${fps}`,
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast');
  if (opts.audio === 'none') args.push('-an');
  else if (opts.audio === 'gap') args.push('-af', "volume=volume=0:enable='between(t,1.2,3.4)'", '-c:a', 'aac', '-shortest');
  else args.push('-c:a', 'aac', '-shortest');
  args.push(out);
  ff(args);
}

/** A clip whose picture does not change — a held frame. */
function heldClip(out: string, seconds: number, opts: { black?: boolean } = {}): void {
  const src = opts.black ? ['-f', 'lavfi', '-i', 'color=c=black:s=540x960:r=30'] : ['-loop', '1', '-i', STILL];
  ff([...src, '-f', 'lavfi', '-i', 'sine=frequency=320:sample_rate=44100', '-t', String(seconds),
    ...(opts.black ? [] : ['-vf', 'scale=540:960,fps=30']),
    ...(opts.black ? ['-r', '30'] : []),
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', out]);
}

/** Three DIFFERENT shots, so a plain concat really does cut hard at each join. */
function differentShots(prefix: string, seconds: number): string[] {
  const sources = ['testsrc2=s=540x960', 'smptebars=s=540x960', 'testsrc=s=540x960'];
  return sources.map((src, i) => {
    const p = path.join(WORK, `${prefix}-${i}.mp4`);
    ff(['-f', 'lavfi', '-i', src, '-t', String(seconds), '-r', '30',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-an', p]);
    return p;
  });
}

function dissolveJoin(parts: string[], out: string): void {
  ff(['-i', parts[0], '-i', parts[1], '-i', parts[2],
    '-filter_complex',
    '[0:v][1:v]xfade=transition=fade:duration=0.6:offset=1.4[v1];[v1][2:v]xfade=transition=fade:duration=0.6:offset=2.8[v]',
    '-map', '[v]', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-an', out]);
}

function concatFiles(parts: string[], out: string): void {
  const list = path.join(WORK, `concat-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(list, parts.map((p) => `file '${p}'`).join('\n'));
  ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out]);
  try { fs.unlinkSync(list); } catch { /* best-effort */ }
}

function setup(): void {
  fs.mkdirSync(WORK, { recursive: true });
  if (!fs.existsSync(STILL)) {
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=540x960', '-frames:v', '1', STILL]);
  }
}

const gate = (media: string, over: Partial<Parameters<typeof runRenderQcGate>[0]> = {}): Promise<QcGateResult> =>
  runRenderQcGate({
    media,
    workDir: path.join(WORK, `gate-${Math.random().toString(36).slice(2)}`),
    selectedSeconds: SELECTED,
    band: BAND,
    voiceChosen: true,
    trace: () => {},
    ...over,
  });

// ── 1. a clean render is delivered UNTOUCHED ───────────────────────────────────
test('a clean 5s render is delivered untouched — same bytes, no repair step logged', async () => {
  setup();
  const clean = path.join(WORK, 'clean.mp4');
  movingClip(clean, SELECTED);
  const before = sha(clean);

  const result = await gate(clean);

  assert.equal(result.delivered, true, `clean video must be delivered (flags: ${result.report.flags.join(',')})`);
  assert.deepEqual(result.steps, [], 'a clean video needs NO repair step');
  assert.equal(result.media, clean);
  assert.equal(sha(clean), before, 'the delivered file must be the same bytes — no needless re-encode');
  assert.equal(result.releaseQuota, false);
  assert.equal(result.refusal, null);
});

// ── 2. each flag: detected, repaired, and the OUTPUT FILE measures clean ───────
test('a wrong frame rate is detected and the delivered file really is 30fps', async () => {
  setup();
  const file = path.join(WORK, 'fps25.mp4');
  movingClip(file, SELECTED, { fps: 25 });
  assert.notEqual(fpsOf(file), 30, 'fixture must start at the wrong cadence');

  const result = await gate(file);

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.ok(result.steps.some((s) => s.outcome === 'cleared' && /reencode/.test(s.action)), 'the re-encode repair must have run');
  assert.equal(fpsOf(result.media), 30, 'the DELIVERED file must be 30fps');
  assert.ok(Math.abs(durationOf(result.media) - SELECTED) <= 0.5);
});

test('black frames at the head are detected and the delivered file has none', async () => {
  setup();
  const head = path.join(WORK, 'black-head.mp4');
  const body = path.join(WORK, 'black-body.mp4');
  const file = path.join(WORK, 'black-head-full.mp4');
  heldClip(head, 0.2, { black: true });
  movingClip(body, 4.8);
  concatFiles([head, body], file);
  assert.ok(blackCount(file) > 0, 'fixture must contain black frames');

  const result = await gate(file);

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.equal(blackCount(result.media), 0, 'the delivered file must have NO black frames');
  assert.ok(Math.abs(durationOf(result.media) - SELECTED) <= 0.5, 'and must stay in the band');
});

test('a frozen picture is detected and the delivered file moves through the whole shot', async () => {
  setup();
  const a = path.join(WORK, 'fz-a.mp4');
  const b = path.join(WORK, 'fz-b.mp4');
  const c = path.join(WORK, 'fz-c.mp4');
  const file = path.join(WORK, 'freeze.mp4');
  movingClip(a, 1.5, { zoomFrom: 1.0 });
  heldClip(b, 2.6); // the frozen beat
  movingClip(c, 0.9, { zoomFrom: 1.05 });
  concatFiles([a, b, c], file);
  assert.ok(freezeCount(file) > 0, 'fixture must freeze');

  const result = await gate(file);

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.equal(freezeCount(result.media), 0, 'the delivered file must not freeze');
});

test('a silent gap is detected and the delivered file carries the narration throughout', async () => {
  setup();
  const file = path.join(WORK, 'silence.mp4');
  movingClip(file, SELECTED, { audio: 'gap' });
  const narration = path.join(WORK, 'narration.m4a');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', String(SELECTED), '-c:a', 'aac', narration]);
  assert.ok(silenceCount(file) > 0, 'fixture must have a silent gap');

  const result = await gate(file, { hooks: { narrationFiles: [{ sceneNumber: 1, path: narration }] } });

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.equal(silenceCount(result.media), 0, 'the delivered file must have no silent gap');
});

test('a missing audio track is detected and the delivered file has the voice', async () => {
  setup();
  const file = path.join(WORK, 'noaudio.mp4');
  movingClip(file, SELECTED, { audio: 'none' });
  const narration = path.join(WORK, 'narration2.m4a');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', String(SELECTED), '-c:a', 'aac', narration]);
  assert.equal(audioStreamsOf(file), 0, 'fixture must have no audio');

  const result = await gate(file, { hooks: { narrationFiles: [{ sceneNumber: 1, path: narration }] } });

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.equal(audioStreamsOf(result.media), 1, 'the delivered file must carry exactly one narration track');
});

test('a delivered length outside the band is detected and the delivered file lands on the pick', async () => {
  setup();
  const file = path.join(WORK, 'long.mp4');
  movingClip(file, 6.4);
  assert.ok(durationOf(file) > BAND.max, 'fixture must be out of band');

  const result = await gate(file);

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  const after = durationOf(result.media);
  assert.ok(after >= BAND.min && after <= BAND.max, `delivered ${after}s must be inside ${BAND.min}-${BAND.max}s`);
});

test('hard cuts beyond the planned joins are detected and the delivered file is dissolved', async () => {
  setup();
  const parts = differentShots('cut', 2);
  const file = path.join(WORK, 'hardcut.mp4');
  concatFiles(parts, file);
  assert.ok(hardCuts(file) > 1, `fixture must have hard cuts (found ${hardCuts(file)})`);

  // The repair the pipeline performs: re-assemble the same shots with the planned
  // dissolve at every join. Built here with real xfade, so the assertion below is on
  // the delivered pixels.
  const dissolved = path.join(WORK, 'hardcut-dissolved.mp4');
  dissolveJoin(parts, dissolved);
  const fixtureSeconds = durationOf(file);

  const result = await gate(file, {
    selectedSeconds: fixtureSeconds,
    band: { min: fixtureSeconds - 0.5, max: fixtureSeconds + 0.5 },
    voiceChosen: false,
    hooks: { reassemble: async () => dissolved },
  });

  assert.equal(result.delivered, true, `flags: ${result.report.flags.join(',')}`);
  assert.ok(hardCuts(result.media) <= 1, `the delivered file must not cut hard (found ${hardCuts(result.media)})`);
});

// ── 3. an unrepairable flag does not complete as delivered ─────────────────────
test('a flag that cannot be repaired does not ship: no delivery, quota released, one question', async () => {
  setup();
  const file = path.join(WORK, 'unrepairable.mp4');
  movingClip(file, SELECTED, { audio: 'none' });
  const before = sha(file);

  // No narration on disk and no way to regenerate it: the voice can never be added.
  const result = await gate(file, {
    hooks: { narrationFiles: [{ sceneNumber: 1, path: path.join(WORK, 'missing-narration.m4a') }] },
  });
  const decision = qcDeliveryDecision(result);

  assert.equal(result.delivered, false, 'a video with no voice must not be delivered');
  assert.equal(decision.deliver, false);
  assert.equal(decision.releaseQuota, true, 'rule 16: a video we failed to make costs her nothing');
  assert.equal(result.report.flags.includes('no_audio'), true);
  assert.ok(decision.refusal, 'she gets a refusal');
  assert.ok(decision.refusal!.ask.question.length > 0, 'ONE question');
  assert.ok(decision.refusal!.ask.options.length > 0, 'with real options');
  assert.equal(decision.refusal!.turn.kind, 'refusal-question');
  assert.equal(decision.refusal!.turn.content.includes("This video wasn't made."), true);
  assert.doesNotMatch(decision.refusal!.turn.content, /\b(charge|charged|cost|costs|price|pricing|pay|paid|payment|billing|bill|money|dollar|dollars|fee|fees|quota|subscription|invoice|refund)\b/i, 'rule 19: never mention money to a client');
  assert.equal(sha(file), before, 'nothing was re-encoded into a deliverable');
});

// ── 4. what must never block ───────────────────────────────────────────────────
test('the intentional final still-hold raises no blocking flag and the file is delivered untouched', async () => {
  setup();
  const body = path.join(WORK, 'hold-body.mp4');
  const hold = path.join(WORK, 'hold-tail.mp4');
  const file = path.join(WORK, 'hold.mp4');
  movingClip(body, 2.5);
  heldClip(hold, 2.5);
  concatFiles([body, hold], file);
  assert.ok(freezeCount(file) > 0, 'fixture must hold its final frame');
  const before = sha(file);

  const designed: QcInterval[] = [{ startSec: 2.4, endSec: durationOf(file) }];
  const result = await gate(file, { designedHoldWindows: designed });

  assert.equal(result.delivered, true, `a designed still-hold must never block (flags: ${result.report.flags.join(',')})`);
  assert.equal(result.report.flags.includes('freeze_detected'), false);
  assert.deepEqual(result.steps, [], 'and it must not trigger a needless re-encode');
  assert.equal(sha(file), before);
});

test('planned dissolves raise no blocking flag', async () => {
  setup();
  const parts = differentShots('dis', 2);
  const file = path.join(WORK, 'dissolved.mp4');
  dissolveJoin(parts, file);
  const before = sha(file);
  const fixtureSeconds = durationOf(file);

  const result = await gate(file, {
    selectedSeconds: fixtureSeconds,
    band: { min: fixtureSeconds - 0.5, max: fixtureSeconds + 0.5 },
    voiceChosen: false,
    matchCutJoins: 2,
  });

  assert.equal(result.delivered, true, `a planned dissolve must never block (flags: ${result.report.flags.join(',')})`);
  assert.deepEqual(result.steps, []);
  assert.equal(sha(file), before);
});

// ── the measurement itself ─────────────────────────────────────────────────────
test('the measurement reads the flags ffmpeg reports, not the ones it hoped for', () => {
  setup();
  const file = path.join(WORK, 'measure-me.mp4');
  movingClip(file, SELECTED, { fps: 24, audio: 'none' });
  const report = measureDelivered(file, { allowSilent: false, cutAllowance: 1, selectedSeconds: 12, band: { min: 11.5, max: 12.5 } });
  assert.equal(report.ok, false);
  assert.ok(report.flags.includes('fps_not_30'));
  assert.ok(report.flags.includes('no_audio'));
  assert.ok(report.flags.includes('delivered_length_out_of_band'));
  assert.equal(report.fps, 24);
});

// ── THE JOIN ITSELF: a scene join must never pass through black (owner, Nov 30 2026) ──
// Her real 15s render was assembled with `xfade=transition=fadeblack` and carried 0.2s
// of black at BOTH joins; the gate blocked it. These four tests pin the join, the
// defect the old join produced, the free re-cut repair, and the words she is told.
function fadeblackJoin(parts: string[], out: string): void {
  ff(['-i', parts[0], '-i', parts[1], '-i', parts[2], '-filter_complex',
    '[0:v][1:v]xfade=transition=fadeblack:duration=0.8:offset=1.2[v1];[v1][2:v]xfade=transition=fadeblack:duration=0.8:offset=2.4[v]',
    '-map', '[v]', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-an', out]);
}

test('the production join puts NO black at any scene join', async () => {
  setup();
  const parts = differentShots('prodjoin', 2);
  const file = path.join(WORK, 'joined-production.mp4');
  await concatClips(parts, file, {});
  assert.equal(blackCount(file), 0, 'the crossfade join must never dip through black');
  const seconds = durationOf(file);
  const report = measureDelivered(file, { allowSilent: true, cutAllowance: 2, selectedSeconds: seconds, band: { min: seconds - 0.5, max: seconds + 0.5 } });
  assert.equal(report.flags.includes('black_frame_detected'), false, `flags: ${report.flags.join(',')}`);
});

test('the check can fail: the old fadeblack join measures black at every join', () => {
  setup();
  const parts = differentShots('oldjoin', 2);
  const file = path.join(WORK, 'joined-fadeblack.mp4');
  fadeblackJoin(parts, file);
  assert.ok(blackCount(file) >= 2, `the fadeblack join is the defect this suite must be able to SEE (measured ${blackCount(file)})`);
});

test('black at a join is repaired by re-cutting the join — free, no scene render', async () => {
  setup();
  const parts = differentShots('recut', 2);
  const file = path.join(WORK, 'blocked-black.mp4');
  fadeblackJoin(parts, file);
  const seconds = durationOf(file);
  assert.ok(blackCount(file) >= 2, 'fixture must start blocked');

  const result = await gate(file, {
    voiceChosen: false, matchCutJoins: 2,
    selectedSeconds: seconds, band: { min: seconds - 0.6, max: seconds + 0.6 },
  });

  assert.equal(result.delivered, true, `the re-cut must clear the black (flags: ${result.report.flags.join(',')})`);
  const blackSteps = result.steps.filter((s) => s.flag === 'black_frame_detected');
  assert.equal(blackSteps[0]?.action, 'recut-join-without-black');
  assert.equal(blackSteps[0]?.outcome, 'cleared');
  assert.equal(blackSteps[0]?.paid, false, 'a join re-cut costs nothing');
  assert.equal(result.steps.some((s) => s.action === 'rerender-scene-from-still'), false, 'a join dip is not a scene fault');
  assert.equal(blackCount(result.media), 0, 'the DELIVERED FILE must measure zero black runs');
});

test('a failed repair says why, and the question she is asked speaks plainly', async () => {
  setup();
  const parts = differentShots('hardcut', 2);
  const file = path.join(WORK, 'hardcut-blocked.mp4');
  concatFiles(parts, file); // no transition at all → hard cuts beyond the planned joins
  const seconds = durationOf(file);

  const result = await gate(file, {
    voiceChosen: false, matchCutJoins: 1,
    selectedSeconds: seconds, band: { min: seconds - 0.5, max: seconds + 0.5 },
  });

  assert.equal(result.delivered, false, 'an unrepaired flag must not ship');
  const failed = result.steps.filter((s) => s.outcome === 'failed');
  assert.ok(failed.length > 0, 'a blocked video records the repair that failed');
  assert.ok((failed[0].reason || '').length > 5, `a failed repair must carry its reason, got "${failed[0].reason}"`);
  const text = String(result.refusal?.turn.content || '');
  for (const jargon of ['rerender', 'fadeblack', 'black_frame', 'qc_', 'flag', 'probe', 'repair']) {
    assert.equal(text.toLowerCase().includes(jargon), false, `the chat question must not speak pipeline ("${jargon}"): ${text}`);
  }
  assert.equal(/money|cost|charge|price|\$/i.test(text), false, `never money: ${text}`);
});
