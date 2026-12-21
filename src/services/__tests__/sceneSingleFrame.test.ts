/**
 * A SCENE IS ONE FRAME — NOT A STORYBOARD COLLAGE (owner, Nov 30 2026).
 *
 * What her real 15s Faceless render delivered (project a8f11132): scene 2 a FOUR-PANEL
 * collage, scene 3 a THREE-PANEL collage, the Veo take a TWO-PANEL split screen with
 * gibberish green lettering. Cause: the planner writes multi-BEAT prompts for a single
 * still ("…taps a bright generate button, then a fast animated progress ring spins. Quick
 * montage within the phone: thumbnail tiles rapidly populate into a grid."), and the
 * medium ("Stylized 2D illustration animation") was named in SCENE 1's prompt only.
 *
 * What this file proves — on the artefact, never on the source text:
 *   1. her REAL plan becomes ONE MOMENT per scene, with what was dropped recorded, and a
 *      prompt that was already one moment is left alone (the collapse is not indiscriminate);
 *   2. the medium the plan declared reaches EVERY scene, not just scene 1;
 *   3. the exact strings that go to GPT Image and to Veo carry the single-frame /
 *      single-shot instruction and no montage language;
 *   4. a delivered still that IS a collage is measured and rejected with the reason, and a
 *      still that IS one picture passes — the check can fail, in both directions;
 *   5. the REAL still path (processScene) refuses a collage before it is uploaded, records
 *      it on the scene and on the project, and asks the client one plain question.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService, buildSceneImagePrompt, buildMotionWindowPrompt } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { r2Storage } from '../r2StorageService.js';
import {
  SINGLE_FRAME_CLAUSE,
  SINGLE_SHOT_CLAUSE,
  applySingleFramePlan,
  collapseToSingleMoment,
  inspectStillFrame,
  mediumClause,
  styleVerdict,
  PHOTOREAL_FLAT_RATIO,
} from '../sceneSingleFrame.js';

const TMP = path.join(process.cwd(), 'temp', 'scene-single-frame');
fs.mkdirSync(TMP, { recursive: true });

const ff = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 64 * 1024 * 1024 });

/** ONE picture: organic, textured, no straight full-width line anywhere. */
const SINGLE = path.join(TMP, 'one-picture.png');
if (!fs.existsSync(SINGLE)) ff(['-f', 'lavfi', '-i', 'mandelbrot=s=1024x1792:rate=1', '-frames:v', '1', SINGLE]);

/** HER scene 2, as it really came back: four panels and a montage inside one still. */
const COLLAGE = path.join(TMP, 'collage.png');
if (!fs.existsSync(COLLAGE)) {
  const a = path.join(TMP, 'p1.png');
  const b = path.join(TMP, 'p2.png');
  const c = path.join(TMP, 'p3.png');
  if (!fs.existsSync(a)) ff(['-f', 'lavfi', '-i', 'mandelbrot=s=1024x1792:rate=1', '-frames:v', '1', a]);
  if (!fs.existsSync(b)) ff(['-f', 'lavfi', '-i', 'testsrc2=s=1024x1792:rate=1', '-frames:v', '1', b]);
  if (!fs.existsSync(c)) ff(['-f', 'lavfi', '-i', 'life=s=1024x1792:rate=1:mold=10:r=60:ratio=0.1', '-frames:v', '1', c]);
  ff(['-i', a, '-i', b, '-i', c, '-i', SINGLE, '-filter_complex',
    '[0]scale=512:896[x];[1]scale=512:896[y];[2]scale=512:896[z];[3]scale=512:896[w];'
    + '[x][y]hstack[top];[z][w]hstack[bot];[top][bot]vstack,'
    + 'drawbox=x=509:y=0:w=6:h=1792:c=white:t=fill,drawbox=x=0:y=893:w=1024:h=6:c=white:t=fill',
    '-frames:v', '1', COLLAGE]);
}

/** HER Veo take: two halves side by side, one divider down the middle. */
const SPLIT = path.join(TMP, 'split.png');
if (!fs.existsSync(SPLIT)) {
  ff(['-i', path.join(TMP, 'p1.png'), '-i', path.join(TMP, 'p2.png'), '-filter_complex',
    '[0]scale=358:1280[l];[1]scale=358:1280[r];[l][r]hstack,drawbox=x=357:y=0:w=6:h=1280:c=black:t=fill',
    '-frames:v', '1', SPLIT]);
}

/** Flat, drawn-looking art — what an illustration brief is supposed to produce. */
const FLAT_ART = path.join(TMP, 'flat-art.png');
if (!fs.existsSync(FLAT_ART)) {
  ff(['-f', 'lavfi', '-i', 'gradients=s=1024x1792:c0=0x2a3b52:c1=0xd9a066:d=1', '-frames:v', '1', FLAT_ART]);
}

/** Decisively photographic: fine detail in every 3×3 neighbourhood, no flat fill at all. */
const DENSE = path.join(TMP, 'photoreal.png');
if (!fs.existsSync(DENSE)) ff(['-f', 'lavfi', '-i', 'testsrc2=s=1024x1792:rate=1,noise=alls=90:allf=t+u', '-frames:v', '1', DENSE]);

/** HER scene 1 still, real render d1faaf09 (live 55974c3, 15s, graphic look): ONE phone-UI
 *  illustration. The phone's own screen edge sits at 21% of the frame — an internal line,
 *  not a panel gutter. */
const GRAPHIC_PHONE = path.join(process.cwd(), 'src', 'services', '__tests__', 'fixtures', 'd1faaf09-scene1-graphic-phone.jpg');

/** The same illustration with the screen edge that got it rejected: a flat dark screen
 *  top under a brighter bezel band, its crisp top edge at 21% of the frame (row 132/640,
 *  on the 1/4 panel-grid step) — measured on the rejected still as `row at 21% of the
 *  frame, 10.61× the frame's edge energy`, uniform line 0.25, step 56.5. The line belongs
 *  to the phone: it stops at the phone's sides and the frame's outer margins stay flat. */
const PHONE_SCREEN_EDGE = path.join(TMP, 'phone-screen-edge.png');
if (!fs.existsSync(PHONE_SCREEN_EDGE)) {
  ff(['-i', GRAPHIC_PHONE, '-vf',
    'scale=1024:1792,'
    + 'drawbox=x=60:y=290:w=904:h=78:c=0x505a78:t=fill,'
    + 'drawbox=x=60:y=370:w=904:h=130:c=0x1a2030:t=fill,'
    + 'drawbox=x=140:y=372:w=744:h=6:c=0x8894b8:t=fill',
    '-frames:v', '1', PHONE_SCREEN_EDGE]);
}

// ─── HER REAL PLAN (project a8f11132, verbatim from the DB, trimmed to the scene body) ──
const HER_SCENE_1 = 'Stylized 2D illustration animation, vertical 9:16. A young creator slumped on a couch in a small apartment living room, cool muted blues/greys. Close-up over-the-shoulder on their phone: a generic content tool shows a frustrating pop-up modal (no readable text) with a prominent locked feature and a credit-card icon, implying "buy more credits." Their thumb hovers, then drops; shoulders tense, brows furrowed. Subtle jittery motion lines and dim lamp light emphasize stress. Background stays the same couch setting for continuity.';
const HER_SCENE_2 = 'Same stylized character on the same couch, camera widens to show their full posture shifting forward with purpose. Phone screen now shows a clean, generic AI creation interface (no readable text): the character taps a bright "generate" button, then a fast animated progress ring spins. Quick montage within the phone: thumbnail tiles rapidly populate into a grid, clearly suggesting many short vertical videos. The room lighting begins to warm slightly, stress lines fade, and the character\'s expression softens into relief.';
const HER_SCENE_3 = 'Same couch and living room, now bright warm tones (golden lamp glow, soft sun streaks). Tight close-up on hands holding the phone: the character completes a simple signup flow with a big confirmation checkmark (no readable text), then immediately swipes through finished vertical video previews playing smoothly. The character leans back smiling, relaxed shoulders, celebratory exhale. End on a confident hero pose on the couch with the phone held up, screen glowing with a grid of completed video thumbnails.';

const STORYBOARD_WORDS = /montage|split[-\s]?screen|collage|storyboard|contact sheet|\bpanels?\b|before[-\s]?and[-\s]?after/i;

// ═══ 1. HER PLAN BECOMES ONE MOMENT PER SCENE ═══════════════════════════════
test('HER REAL PLAN: every scene becomes ONE moment, and what was dropped is recorded', () => {
  const plan = [
    { sceneNumber: 1, visualPrompt: HER_SCENE_1 },
    { sceneNumber: 2, visualPrompt: HER_SCENE_2 },
    { sceneNumber: 3, visualPrompt: HER_SCENE_3 },
  ];
  const meta = applySingleFramePlan(plan, 'energetic');

  for (const scene of plan) {
    assert.ok(!STORYBOARD_WORDS.test(scene.visualPrompt),
      `scene ${scene.sceneNumber} still asks for a storyboard: ${scene.visualPrompt}`);
    assert.ok(!/\bthen\b/i.test(scene.visualPrompt),
      `scene ${scene.sceneNumber} still chains beats with "then": ${scene.visualPrompt}`);
  }
  // THE MOMENT ITSELF SURVIVES — the collapse keeps the beat, not a fragment.
  assert.match(plan[1].visualPrompt, /taps a bright "generate" button/i,
    `scene 2 kept the wrong beat: ${plan[1].visualPrompt}`);
  assert.match(plan[2].visualPrompt, /confirmation checkmark/i,
    `scene 3 kept the wrong beat: ${plan[2].visualPrompt}`);

  // WHAT WAS DROPPED IS NAMED — a choice nobody can read is a choice nobody made.
  const s2 = meta.scenes.find((s) => s.sceneNumber === 2)!;
  assert.equal(s2.collapsed, true, 'scene 2 was a multi-beat prompt and must be recorded as collapsed');
  assert.ok(s2.droppedBeats.length >= 1, `the dropped beats must be listed, got ${JSON.stringify(s2.droppedBeats)}`);
  assert.ok(s2.reasons.length >= 1, 'and the reason must be stated');
  assert.ok(s2.droppedBeats.some((b) => /thumbnail tiles|progress ring|room lighting/i.test(b)),
    `the dropped beats are the second moments: ${JSON.stringify(s2.droppedBeats)}`);
});

test('A PROMPT THAT IS ALREADY ONE MOMENT IS LEFT ALONE (the collapse is not indiscriminate)', () => {
  const one = 'the founder turns to the camera on the sofa, close and front-on, one warm lamp behind her';
  const r = collapseToSingleMoment(one);
  assert.equal(r.changed, false, `a single-moment prompt was rewritten: ${r.prompt}`);
  assert.equal(r.prompt, one);
  assert.deepEqual(r.droppedBeats, []);

  // Two descriptive sentences about ONE moment are not a sequence either.
  const two = 'A young creator slumped on a couch in a small apartment living room. Cool muted blues and greys.';
  assert.equal(collapseToSingleMoment(two).changed, false, 'two descriptors of one moment were collapsed');
});

// ═══ 2. THE MEDIUM REACHES EVERY SCENE, NOT JUST SCENE 1 ════════════════════
test('THE MEDIUM IS DECLARED ON EVERY SCENE — scene 2 and 3 are no longer asked for nothing', () => {
  const plan = [
    { sceneNumber: 1, visualPrompt: HER_SCENE_1 },
    { sceneNumber: 2, visualPrompt: HER_SCENE_2 },
    { sceneNumber: 3, visualPrompt: HER_SCENE_3 },
  ];
  const meta = applySingleFramePlan(plan, 'energetic');
  assert.equal(meta.medium?.text, 'Stylized 2D illustration animation', `the plan's medium was not read: ${JSON.stringify(meta.medium)}`);
  assert.equal(meta.medium?.family, 'illustration');
  const clause = mediumClause(meta.medium);
  for (const scene of plan) {
    assert.ok(scene.visualPrompt.includes(clause),
      `scene ${scene.sceneNumber} was not told the medium — this is the bug that made scenes 2 and 3 photoreal`);
  }
  // AND IT IS NOT INVENTED WHERE NOTHING WAS STATED.
  const silent = [{ sceneNumber: 1, visualPrompt: 'a woman on a sofa, close and front-on' }];
  const none = applySingleFramePlan(silent, 'energetic');
  assert.equal(none.medium, null, 'a medium nobody stated must never be invented');
  assert.ok(!silent[0].visualPrompt.includes('MEDIUM ('), 'no medium clause without a stated medium');
});

// ═══ 3. THE EXACT STRINGS THAT LEAVE THE BUILDING ═══════════════════════════
test('THE STILL PROMPT AND THE VEO PROMPT CARRY ONE FRAME / ONE SHOT', () => {
  const still = buildSceneImagePrompt(HER_SCENE_2);
  assert.ok(still.includes(SINGLE_FRAME_CLAUSE), 'the still call does not carry the single-frame instruction');
  assert.match(still, /NOT a collage/);
  assert.match(still, /NO text of any kind/);
  assert.ok(!/montage/i.test(still), `a montage request reached the image model: ${still}`);

  const veo = buildMotionWindowPrompt({ sceneNumber: 2, motionStartSeconds: 0, motionSeconds: 4 }, { sceneNumber: 2, visualPrompt: HER_SCENE_2 });
  assert.ok(veo.includes(SINGLE_SHOT_CLAUSE), 'the Veo call does not carry the single-shot instruction');
  assert.match(veo, /No split screen/);
  assert.ok(!/montage/i.test(veo), `a montage request reached Veo: ${veo}`);
});

// ═══ 4. THE CHECK CAN FAIL, IN BOTH DIRECTIONS ══════════════════════════════
test('A COLLAGE IS REJECTED AND ONE PICTURE PASSES — measured on the artefact', async () => {
  const one = await inspectStillFrame(SINGLE);
  assert.equal(one.ok, true, `a single picture was rejected: ${JSON.stringify(one.seams)}`);

  const collage = await inspectStillFrame(COLLAGE);
  assert.equal(collage.ok, false, 'the four-panel collage passed as one picture');
  assert.ok(collage.seams.length >= 2, `expected a horizontal and a vertical gutter, got ${JSON.stringify(collage.seams)}`);
  assert.ok(collage.seams.some((s) => s.axis === 'row' && Math.abs(s.at - 0.5) < 0.06), 'the horizontal gutter was not found');
  assert.ok(collage.seams.some((s) => s.axis === 'column' && Math.abs(s.at - 0.5) < 0.06), 'the vertical gutter was not found');
  assert.match(String(collage.reason), /not one picture/, `the reason must say what it is: ${collage.reason}`);
  assert.match(String(collage.reason), /gutter/, 'the reason must name the gutter');

  const split = await inspectStillFrame(SPLIT);
  assert.equal(split.ok, false, 'the split screen passed as one picture');
  assert.match(String(split.reason), /gutter/);
});

test('A LINE INSIDE ONE ILLUSTRATION IS NOT A PANEL GUTTER — her real graphic-look still (d1faaf09) passes', async () => {
  // THE REAL STILL: the phone-UI illustration the graphic look draws. One picture.
  const real = await inspectStillFrame(GRAPHIC_PHONE);
  assert.equal(real.ok, true, `her real graphic-look still was rejected: ${real.reason || JSON.stringify(real.seams)}`);
  assert.deepEqual(real.seams, []);

  // THE SAME STILL with the phone's screen edge at 21% of the frame — the measurement that
  // refused scene 1 of render d1faaf09 and cost its Veo window: the edge is strong, the
  // line is flat, and there is a real brightness step across it. It is still ONE picture:
  // the line stops at the phone's sides and never reaches the frame's edges.
  const screenEdge = await inspectStillFrame(PHONE_SCREEN_EDGE);
  assert.equal(screenEdge.ok, true, `a phone screen edge inside one illustration was called a split panel: ${screenEdge.reason || JSON.stringify(screenEdge.seams)}`);
  assert.deepEqual(screenEdge.seams, []);

  // AND THE CHECK STILL FAILS ON A REAL GUTTER (above): a collage and a split screen are
  // refused, so this is a narrowing of the gutter test, not a switch-off.
  assert.equal((await inspectStillFrame(COLLAGE)).ok, false);
  assert.equal((await inspectStillFrame(SPLIT)).ok, false);
});

test('THE MEDIUM IS HONOURED OR REFUSED — and only refused on a decisive reading', async () => {
  const illustration = { text: 'Stylized 2D illustration animation', family: 'illustration' as const, source: 'plan' as const };
  const flat = await inspectStillFrame(FLAT_ART);
  assert.equal(styleVerdict(illustration, flat).ok, true, 'drawn art must never be refused for an illustration brief');
  assert.equal(styleVerdict(illustration, flat).verdict, 'honoured');

  const dense = await inspectStillFrame(DENSE);
  assert.ok(dense.flatRatio < PHOTOREAL_FLAT_RATIO, `the fixture is not decisively photographic: flat=${dense.flatRatio}`);
  const refused = styleVerdict(illustration, dense);
  assert.equal(refused.ok, false, 'a photoreal still for an illustration brief must be refused');
  assert.match(String(refused.reason), /photographic/);

  // NO STATED MEDIUM IS NEVER A REFUSAL — a gate that refuses for obeying the brief is worse
  // than no gate.
  assert.equal(styleVerdict(null, dense).verdict, 'not-applicable');
  assert.equal(styleVerdict(null, dense).ok, true);
  const photorealBrief = { text: 'photoreal cinematic photograph', family: 'photoreal' as const, source: 'plan' as const };
  assert.equal(styleVerdict(photorealBrief, dense).ok, true, 'a photographic brief is obeyed by a photographic still');
});

// ═══ 5. THE REAL STILL PATH REFUSES IT ══════════════════════════════════════
type Row = Record<string, any>;
const store = new Map<any, Row[]>();
const rowsOf = (t: any): Row[] => { if (!store.has(t)) store.set(t, []); return store.get(t)!; };
const isColumn = (n: any) => n && typeof n === 'object' && !n.queryChunks && typeof n.name === 'string' && n.table;
const isParam = (n: any) => n && typeof n === 'object' && !n.queryChunks && !n.table && 'value' in n;

function paramsIn(chunks: any[], out: any[] = []): any[] {
  for (const c of chunks) {
    if (Array.isArray(c)) paramsIn(c, out);
    else if (isParam(c)) out.push(c.value);
  }
  return out;
}
function colValue(row: Row, name: string): any {
  if (name in row) return row[name];
  return row[name.replace(/_([a-z])/g, (_m, c) => c.toUpperCase())];
}
function evalPred(node: any, row: Row): boolean {
  if (node == null) return true;
  const chunks: any[] = Array.isArray(node?.queryChunks) ? node.queryChunks : [node];
  const nested = chunks.filter((c) => c && typeof c === 'object' && Array.isArray(c.queryChunks));
  const cols = chunks.filter(isColumn);
  if (nested.length && !cols.length) {
    const text = chunks.filter((c) => typeof c === 'string' || c instanceof String).map(String).join('');
    const results = nested.map((n) => evalPred(n, row));
    return /\bor\b/i.test(text) ? results.some(Boolean) : results.every(Boolean);
  }
  const params = paramsIn(chunks);
  if (cols.length === 1 && params.length === 1) {
    const v = params[0];
    const actual = colValue(row, cols[0].name);
    if (v == null) return actual == null;
    return actual === v || String(actual) === String(v);
  }
  if (cols.length === 1 && params.length > 1) {
    return params.some((v) => String(colValue(row, cols[0].name)) === String(v));
  }
  throw new Error(`fake-db: unsupported predicate (cols=${cols.length} params=${params.length})`);
}
const copy = (r: Row): Row => ({ ...r, metadata: { ...(r.metadata || {}) } });
function selectChain(): any {
  let table: any; let pred: any; let limitN: number | undefined;
  const self: any = {
    from(t: any) { table = t; return self; },
    where(p: any) { pred = p; return self; },
    orderBy() { return self; },
    limit(n: number) { limitN = n; return self; },
    then(res: any, rej: any) {
      const out = rowsOf(table).filter((r) => evalPred(pred, r));
      return Promise.resolve((limitN ? out.slice(0, limitN) : out).map(copy)).then(res, rej);
    },
  };
  return self;
}
function updateChain(table: any): any {
  let values: any; let pred: any;
  const self: any = {
    set(v: any) { values = v; return self; },
    where(p: any) { pred = p; return self; },
    then(res: any, rej: any) {
      for (const r of rowsOf(table)) if (evalPred(pred, r)) Object.assign(r, values);
      return Promise.resolve([]).then(res, rej);
    },
  };
  return self;
}

const USER_ID = '11111111-2222-4333-8444-555555555555';
const PROJECT_ID = 'project-single-frame';

function installDb() {
  const anyDb = db as any;
  const orig = { select: anyDb.select, update: anyDb.update, insert: anyDb.insert };
  store.clear();
  store.set(schema.videoProjects, [{
    id: PROJECT_ID,
    userId: USER_ID,
    status: 'generating',
    metadata: { mode: 'faceless', voice: 'none', singleFrame: { medium: { text: 'Stylized 2D illustration animation', family: 'illustration', source: 'plan' } } },
  }]);
  store.set(schema.videoScenes, [{
    id: 'scene-2',
    projectId: PROJECT_ID,
    sceneNumber: 2,
    duration: 4,
    visualType: 'still',
    narration: 'line two',
    // THE PLAN AFTER applySingleFramePlan: one moment, and the medium stated.
    visualPrompt: `${collapseToSingleMoment(HER_SCENE_2).prompt}${mediumClause({ text: 'Stylized 2D illustration animation', family: 'illustration', source: 'plan' })}`,
    status: 'pending',
    metadata: {},
  }]);
  anyDb.select = () => selectChain();
  anyDb.update = (t: any) => updateChain(t);
  anyDb.insert = (t: any) => ({ values(v: any) { const list = Array.isArray(v) ? v : [v]; rowsOf(t).push(...list.map(copy)); return Promise.resolve([]); } });
  return () => { Object.assign(anyDb, orig); };
}

test('THE PIPELINE\'S OWN CHECK REFUSES A COLLAGE, RECORDS IT ON THE SCENE AND THE PROJECT, AND ASKS ONE PLAIN QUESTION', async () => {
  const restoreDb = installDb();
  try {
    const scene = rowsOf(schema.videoScenes)[0];
    const check = (sceneVideoPipelineService as any).assertSingleFrameStill.bind(sceneVideoPipelineService);

    // A COLLAGE IS REFUSED — and the failure names what was measured.
    let error: any;
    await check(COLLAGE, scene, PROJECT_ID).catch((e: any) => { error = e; });
    assert.ok(error, 'a collage still was accepted by the pipeline check');
    assert.match(String(error.message), /SCENE_NOT_ONE_FRAME/, `the failure must name the reason: ${error.message}`);
    assert.match(String(error.message), /gutter/, 'the failure must say what it measured');
    assert.match(String(error.clientMessage), /single shot/, 'the client is asked one plain question');

    // RECORDED ON THE SCENE…
    const sceneMeta = rowsOf(schema.videoScenes)[0].metadata as any;
    assert.equal(sceneMeta?.singleFrame?.ok, false, `the scene does not record the rejection: ${JSON.stringify(sceneMeta)}`);
    assert.match(String(sceneMeta.singleFrame.reason), /not one picture/);
    assert.ok(Array.isArray(sceneMeta.singleFrame.seams) && sceneMeta.singleFrame.seams.length > 0, 'the measured gutters are not recorded');
    assert.equal(sceneMeta.singleFrame.mediumFamily, 'illustration', 'the medium the scene was drawn in is recorded with the measurement');

    // …AND ON THE PROJECT, WITH THE QUESTION THE CLIENT IS ASKED.
    const projectMeta = rowsOf(schema.videoProjects)[0].metadata as any;
    const rejected = projectMeta?.singleFrameRejected;
    assert.ok(Array.isArray(rejected) && rejected.length === 1, `the project does not record the rejection: ${JSON.stringify(rejected)}`);
    assert.equal(rejected[0].sceneNumber, 2);
    assert.match(String(rejected[0].reason), /not one picture/);
    assert.match(String(rejected[0].clientMessage), /single shot/);
    assert.ok(!/[$\u00a3]|\bpay\b|\bcharge\b|credit card/i.test(String(rejected[0].clientMessage)), 'a client message must never mention money');

    // ONE PICTURE PASSES THE SAME CHECK AND IS RECORDED AS ONE FRAME.
    await check(SINGLE, scene, PROJECT_ID);
    const passed = (rowsOf(schema.videoScenes)[0].metadata as any)?.singleFrame;
    assert.equal(passed?.ok, true, `one picture was not accepted: ${JSON.stringify(passed)}`);
    assert.deepEqual(passed.seams, []);
  } finally {
    restoreDb();
  }
});
