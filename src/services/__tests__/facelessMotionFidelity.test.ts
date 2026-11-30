/**
 * THE THREE MOTION-FIDELITY DEFECTS (brief: /home/team/shared/MOTION-FIDELITY-FIX-BRIEF.md,
 * owner, Nov 30 — *"the AI breaks down the video, sending the most important 8
 * seconds to Veo, and the rest where it needs to go gpt image, pan/zoom"*).
 *
 *   A. The Veo window was elected by POSITION (hook = scene 1, payoff = last), so a
 *      15-second video — which buys exactly ONE 6s take — always spent it on scene 1
 *      and left the frame that sells as a still. It is now elected by IMPORTANCE,
 *      scored from the plan's own words, with the reason logged.
 *   B. `kbDir` was initialised 'zoom-in' and never reassigned, so the pan branches in
 *      renderClip were dead code and every still only zoomed. The move now cycles per
 *      still — PROVEN ON DECODED PIXELS below, not on the filter string.
 *   C. The Veo budget was read off `deliveredVideoDuration(script)` (a rounded,
 *      dissolve-compensated total), so a second of plan drift moved the same 15-second
 *      request from a 6s take to a 4s one. It is now read off the length she picked.
 *
 * ZERO PAID CALLS: no provider is contacted; every clip below is local ffmpeg.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import sharp from 'sharp';
import {
  electFacelessVeoScenes,
  planFacelessVeoWindows,
  planFacelessVeoSpans,
  facelessProductTokens,
  sceneVeoImportance,
  kenBurnsMoveForStill,
  renderClip,
  normalizePlanTimeBudget,
  deliveredVideoDuration,
  VEO_SCENE_SCORE,
  VEO_SCENE_MIN_TAKE_SECONDS,
  type SceneScript,
  type KenBurnsDirection,
} from '../sceneVideoPipelineService.js';

const TMP = path.join(process.cwd(), 'temp', 'faceless-motion-fidelity-tests');
fs.mkdirSync(TMP, { recursive: true });
const SERVICE_SRC = fs.readFileSync(
  path.join(process.cwd(), 'src', 'services', 'sceneVideoPipelineService.ts'),
  'utf8',
);

const scene = (sceneNumber: number, duration: number, narration: string, visualPrompt = ''): SceneScript => ({
  sceneNumber,
  duration,
  visualType: 'still',
  narration,
  visualPrompt: visualPrompt || narration,
});

/** A REAL 15-second, three-scene Faceless plan, normalized the way createProject
 *  normalizes it (dissolve-compensated slots), so the election sees production shapes. */
function fifteenSecondPlan(): SceneScript[] {
  const raw = [
    scene(1, 5, 'Fresh bread, baked before the sun comes up.', 'A warm bakery counter at sunrise'),
    scene(2, 5, 'Every loaf is made by hand, the same way every morning.', 'Close-up of hands pulling a golden loaf from the oven'),
    scene(3, 5, 'Shop now — link in bio.', 'The bakery storefront at golden hour'),
  ];
  return normalizePlanTimeBudget(raw, 15, { dissolveCompensate: true });
}

// ═══ A1. THE PAYOFF TAKES THE ONE 6s TAKE, NOT SCENE 1 ══════════════════════
test('A: a 15s video spends its ONE take on the CTA/payoff scene, not on scene 1', () => {
  const plan = fifteenSecondPlan();
  const election = electFacelessVeoScenes(plan, 15);
  assert.equal(election.elected.length, 1, 'a 15s video buys exactly one take');
  assert.equal(
    election.elected[0].scene,
    3,
    'the moving 6 seconds land on the payoff/CTA scene — the frame that sells',
  );
  assert.equal(election.elected[0].seconds, 6, "the owner's table: 15 seconds → 6 seconds of Veo");
  assert.ok(election.elected[0].score > 0, 'the winning scene scored on its own words');
  assert.match(election.elected[0].reason, /payoff:/, 'and the log says WHY it won');

  const windows = planFacelessVeoWindows(plan, 15);
  assert.deepEqual(
    windows.map((w) => [w.sceneNumber, w.motionSeconds]),
    [[3, 6]],
    'the plan itself — not just the score — puts the take on scene 3',
  );

  const lost = election.passedOver.find((p) => p.scene === 1);
  assert.ok(lost, 'the hook is on the record as having lost the take');
  assert.equal(lost!.why, 'lower-score', 'scene 1 lost on score, not on an accident');
});

// ═══ A2. THE REASON REACHES THE LOG (one line, naming scene/seconds/score/why) ═
test('A: the election is logged as `veo_election scene=… seconds=… score=… reason=…`', () => {
  assert.ok(
    SERVICE_SRC.includes('veo_election scene=${e.scene} seconds=${e.seconds} score=${e.score} reason=${e.reason}'),
    'the pipeline traces one line per elected scene with its score and reason',
  );
  assert.ok(
    SERVICE_SRC.includes('veo_election_lost project=${projectId} requested=${facelessElection.requestedSeconds}s'),
    'and logs the scenes it beat, with the score each lost with',
  );
  assert.ok(
    SERVICE_SRC.includes('electFacelessVeoScenes(planned, duration)'),
    'the traced election and the planned windows are the SAME election',
  );
  const election = electFacelessVeoScenes(fifteenSecondPlan(), 15);
  assert.notEqual(election.elected[0].reason, 'no-signal', 'a real plan never logs "no-signal" for the winner');
});

// ═══ A3. NEVER WORSE THAN TODAY: ties and no-signal plans still elect scene 1 ═
test('A: a plan with no signal at all still moves scene 1 (the hook is the tiebreak)', () => {
  const plan = [
    scene(1, 6, 'A quiet morning in the studio.', 'A wooden workbench'),
    scene(2, 6, 'The hours pass slowly here.', 'A window with soft light'),
  ];
  const election = electFacelessVeoScenes(plan, 15);
  assert.equal(election.elected[0].scene, 1, 'scene 1 — exactly what the old position-only election did');
  assert.equal(election.elected[0].reason, 'hook-tiebreak', 'and it says so');
});

test('A: equal scores go to the EARLIER scene, deterministically', () => {
  // Two product-naming scenes score the same (30). Nothing else separates them, so
  // the earlier scene must win the first (largest) take.
  const plan = [
    scene(1, 6, 'A quiet morning in the studio.', 'A wooden workbench'),
    scene(2, 6, 'Every handmade bracelet here is tied by hand.', 'A tray of bracelets'),
    scene(3, 6, 'Each candle is poured in small batches.', 'A shelf of candles'),
  ];
  const tokens = facelessProductTokens(plan);
  const byScene = new Map(plan.map((s) => [s.sceneNumber, sceneVeoImportance(s, tokens, 1)]));
  assert.equal(byScene.get(2)!.score, byScene.get(3)!.score, 'fixture: an exact tie on score');
  const election = electFacelessVeoScenes(plan, 30);
  assert.deepEqual(election.elected.map((e) => e.scene), [2, 3], 'the tie goes to the earlier scene');
});

// ═══ A4. THE ORDERING IS THE POLICY: payoff > product > hero > hook ══════════
test('A: product naming outranks a hero shot, and payoff outranks both', () => {
  const plan = [
    scene(1, 6, 'A quiet morning in the studio.', 'A wooden workbench'),
    scene(2, 6, 'Every bracelet from Beadwick & Co is tied by hand.', 'A tidy shelf of boxes'),
    scene(3, 6, 'The hours pass slowly here.', 'Close-up of the detail in her hands'),
  ];
  const tokens = facelessProductTokens(plan);
  assert.ok(tokens.includes('beadwick'), 'the brand she names is a product token');
  assert.ok(tokens.includes('bracelet'), 'and so is the product noun');

  const byScene = new Map(
    plan.map((s) => [s.sceneNumber, sceneVeoImportance(s, tokens, plan[0].sceneNumber)]),
  );
  assert.ok(
    byScene.get(2)!.score > byScene.get(3)!.score,
    `naming the product (${byScene.get(2)!.score}) beats a hero shot (${byScene.get(3)!.score})`,
  );
  assert.equal(byScene.get(3)!.score, VEO_SCENE_SCORE.hero, 'the hero shot scores exactly the hero tier');
  assert.ok(
    VEO_SCENE_SCORE.payoff > VEO_SCENE_SCORE.product + VEO_SCENE_SCORE.hero,
    'a payoff scene outranks even a product-naming hero shot — the frame that sells wins',
  );

  const election = electFacelessVeoScenes(plan, 30);
  assert.deepEqual(election.elected.map((e) => e.scene), [2, 3], 'a 30s video buys both, best first');
});

// ═══ A5. A SCENE THAT CANNOT HOST A TAKE IS NEVER ELECTED ═══════════════════
test('A: a scene whose still failed to render is never elected', () => {
  const plan = fifteenSecondPlan();
  plan[2] = { ...plan[2], stillFailed: true }; // the CTA scene's still failed
  const election = electFacelessVeoScenes(plan, 15);
  assert.notEqual(election.elected[0].scene, 3, 'no picture, no host: the take moves elsewhere');
  assert.equal(
    election.passedOver.find((p) => p.scene === 3)!.why,
    'still-not-rendered',
    'and the record says why it was skipped',
  );
});

test('A: a scene shorter than the smallest legal take (4s) is never elected', () => {
  const plan = [
    scene(1, 6, 'A quiet morning in the studio.', 'A wooden workbench'),
    scene(2, 3, 'Shop now — link in bio.', 'The storefront'),
  ];
  const election = electFacelessVeoScenes(plan, 15);
  assert.equal(VEO_SCENE_MIN_TAKE_SECONDS, 4, 'the smallest legal take is 4s');
  assert.notEqual(election.elected[0].scene, 2, 'a 3s scene cannot hold a 4s take');
  assert.equal(
    election.passedOver.find((p) => p.scene === 2)!.why,
    'too-short-to-hold-a-take',
    'and it is reported, not silently dropped',
  );
});

// ═══ C1. THE BUDGET COMES FROM HER SELECTION, NOT THE ROUNDED PLAN ══════════
test('C: a 15-second selection buys 6s of Veo even when the plan totals 14.4s', () => {
  // 16.0s of slots − 1.6s of dissolves = 14.4s delivered: the plan reads as "14",
  // which used to interpolate the SAME 15-second request down to a 4s take.
  const plan = [scene(1, 5.4, 'A quiet morning in the studio.'), scene(2, 5.3, 'Shop now — link in bio.'), scene(3, 5.3, 'Nothing else is happening.')];
  const delivered = deliveredVideoDuration(plan);
  assert.ok(Math.abs(delivered - 14.4) < 0.01, `fixture: the plan delivers ${delivered}s, not 15s`);

  const fromSelection = planFacelessVeoWindows(plan, 15);
  assert.deepEqual(
    fromSelection.map((w) => w.motionSeconds),
    [6],
    "her 15-second request buys the table's 6 seconds, whatever the plan's rounding drift",
  );

  const fromPlanTotal = planFacelessVeoWindows(plan);
  assert.deepEqual(
    fromPlanTotal.map((w) => w.motionSeconds),
    [4],
    'the OLD source (the plan total) still reads 14.4 → 14 → 4s: that is the defect this pins',
  );
});

test('C: the selection is what the pipeline passes, and it is recorded', () => {
  assert.ok(
    SERVICE_SRC.includes('planFacelessVeoSpans(planned, duration)'),
    "createProject hands the length she picked to the election",
  );
  const plan = fifteenSecondPlan();
  for (const drift of [14.4, 15.0, 15.4]) {
    // Same request, three plans that round differently.
    const scaled = plan.map((s) => ({ ...s, duration: (s.duration * drift) / 15 }));
    const windows = planFacelessVeoWindows(scaled, 15);
    assert.deepEqual(
      windows.map((w) => w.motionSeconds),
      [6],
      `a 15s request buys 6s whether the plan lands at ${drift}s`,
    );
  }
  const election = electFacelessVeoScenes(plan, 15);
  assert.equal(election.budgetSource, 'selection', 'the election states where the budget came from');
  assert.equal(election.requestedSeconds, 15);
  assert.equal(electFacelessVeoScenes(plan).budgetSource, 'delivered', 'no selection = the plan total, as before');
});

// ═══ B1. THE MOVE CYCLES PER STILL — NO TWO CONSECUTIVE STILLS REPEAT ═══════
test('B: the still move cycles zoom-in → pan-left → pan-right and never repeats back to back', () => {
  const moves = [0, 1, 2, 3, 4, 5].map((i) => kenBurnsMoveForStill(i, null, true));
  assert.deepEqual(moves, ['zoom-in', 'pan-left', 'pan-right', 'zoom-in', 'pan-left', 'pan-right']);
  for (let i = 1; i < moves.length; i++) {
    assert.notEqual(moves[i], moves[i - 1], `still ${i} repeats the previous move`);
  }
  // Once the threaded zoom hits its 1.30 cap a zoom would be a frozen frame: it
  // becomes the pan that differs from the previous move instead.
  assert.equal(kenBurnsMoveForStill(3, 'pan-left', false), 'pan-right', 'capped zoom → the other pan');
  assert.equal(kenBurnsMoveForStill(3, 'pan-right', false), 'pan-left', 'and never the same one twice');
  // The assembly really uses it (the old code pinned kbDir to 'zoom-in' forever).
  assert.ok(SERVICE_SRC.includes('kenBurnsMoveForStill(kbStillIndex, kbPrevDir'), 'the assembly calls it per still');
  assert.ok(
    !SERVICE_SRC.includes("let kbDir: 'zoom-in' | 'pan-left' | 'pan-right' = 'zoom-in';"),
    'the never-reassigned kbDir that made the pan branches dead code is gone',
  );
});

// ═══ B2. THE PAN IS PROVEN ON DECODED PIXELS, NOT ON THE FILTER STRING ══════
const FRAME_W = 216;
const FRAME_H = 384;

/** A bright vertical band on a dark field, dead centre. A real pan must slide that
 *  band sideways; a pure zoom about the centre must leave its centroid where it was.
 *  (A plain luminance ramp is the wrong fixture: its weighted centroid barely moves
 *  when the window slides over it, so it would "pass" a pan that never happened.) */
async function bandStill(file: string): Promise<void> {
  const w = 540;
  const h = 960;
  const buf = Buffer.alloc(w * h * 3);
  const bandFrom = Math.round(w / 2) - 30;
  const bandTo = Math.round(w / 2) + 30;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = x >= bandFrom && x < bandTo ? 235 : 12;
      const i = (y * w + x) * 3;
      buf[i] = v;
      buf[i + 1] = v;
      buf[i + 2] = v;
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
}

function grayFrames(file: string): { first: Buffer; last: Buffer; count: number } {
  const out = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-vf', `scale=${FRAME_W}:${FRAME_H},format=gray`, '-f', 'rawvideo', '-'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const size = FRAME_W * FRAME_H;
  const count = Math.floor(out.length / size);
  assert.ok(count > 2, `fixture clip decoded ${count} frames`);
  return { first: out.subarray(0, size), last: out.subarray((count - 1) * size, count * size), count };
}

/** Where the picture's bright mass sits horizontally (0 = left edge, FRAME_W-1 = right). */
function centroidX(frame: Buffer): number {
  let weighted = 0;
  let total = 0;
  for (let y = 0; y < FRAME_H; y++) {
    for (let x = 0; x < FRAME_W; x++) {
      const v = frame[y * FRAME_W + x];
      weighted += v * x;
      total += v;
    }
  }
  return total > 0 ? weighted / total : NaN;
}

function meanAbsDiff(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

test('B: pan-left and pan-right really slide the picture in OPPOSITE directions; zoom-in does not', async () => {
  const still = path.join(TMP, 'band.png');
  await bandStill(still);
  const durations = 2;
  const drift: Record<string, number> = {};
  for (const dir of ['zoom-in', 'pan-left', 'pan-right'] as KenBurnsDirection[]) {
    const out = path.join(TMP, `kb-${dir}.mp4`);
    await renderClip(still, out, durations, undefined, {
      kenburns: true,
      kenburnsStartZoom: 1.0,
      kenburnsEndZoom: 1.1,
      kenburnsDir: dir,
    });
    const frames = grayFrames(out);
    const moved = meanAbsDiff(frames.first, frames.last);
    assert.ok(moved > 2, `${dir}: the clip really moves (mean |frame0 − frameLast| = ${moved.toFixed(2)}/255)`);
    drift[dir] = centroidX(frames.last) - centroidX(frames.first);
    // Output contract is untouched by the new move.
    const probe = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out,
    ]).toString().trim();
    assert.equal(probe, '1080,1920', `${dir}: still renders the 1080x1920 contract`);
  }

  assert.ok(
    Math.abs(drift['zoom-in']) < 3,
    `zoom-in moves the bright mass sideways by only ${drift['zoom-in'].toFixed(2)}px (a zoom is symmetric)`,
  );
  assert.ok(
    Math.abs(drift['pan-left']) > 8,
    `pan-left slides the picture ${drift['pan-left'].toFixed(2)}px — a real pan, not a zoom`,
  );
  assert.ok(
    Math.abs(drift['pan-right']) > 8,
    `pan-right slides the picture ${drift['pan-right'].toFixed(2)}px — a real pan, not a zoom`,
  );
  assert.ok(
    Math.sign(drift['pan-left']) === -Math.sign(drift['pan-right']),
    `the two pans are OPPOSITE moves (${drift['pan-left'].toFixed(2)} vs ${drift['pan-right'].toFixed(2)}), not one move twice`,
  );
});

// ═══ THE SPAN CARRIES THE SAME WINDOWS (no divergence between plan and span) ═
test('A/C: the persisted span carries the elected windows and their seconds', () => {
  const plan = fifteenSecondPlan();
  const spans = planFacelessVeoSpans(plan, 15);
  assert.equal(spans.length, 1, 'one Faceless span, as before');
  assert.deepEqual(spans[0].windows.map((w) => [w.sceneNumber, w.motionSeconds]), [[3, 6]]);
  assert.equal(spans[0].totalSeconds, 6, 'the span bills exactly the seconds the take plan buys');
});
