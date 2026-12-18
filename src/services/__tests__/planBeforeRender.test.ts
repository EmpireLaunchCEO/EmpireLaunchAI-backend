/**
 * THE WORDS BEFORE THE MONEY — the plan-then-render split, on HER OWN BRIEF
 * (owner decision, Dec 11 — SCRIPT-BEFORE-RENDER.md; row `2fc964d9`).
 *
 * Her words: "I don't get why this is so hard for it to do something correctly… it makes
 * me want to give up on this project after 10 months." Twenty-eight renders have been
 * judged bad, and every one of them was discovered AFTER it was paid for. This file
 * proves the split on the brief that produced the worst of them:
 *
 *   1. PHASE 1 — `planProject` returns HER EIGHT LINES, scene by scene, as literal
 *      strings, plus what did not fit and the end card. Zero image calls, zero voice
 *      calls, zero Veo calls, no approval/quota row: a plan costs nothing.
 *   2. PHASE 2 — `renderApprovedProject` renders exactly the stored script, read off the
 *      scene rows the worker reads. The planner is NEVER called on this path.
 *   3. It REFUSES (`PLAN_CHANGED`) when the rows no longer say what was approved, and
 *      refuses (`PLAN_NOT_APPROVED`) when there is no approved script at all — and in
 *      both cases the worker never starts.
 *
 * The harness is the real one (sceneCast / facelessWorkerReal): an in-memory drizzle
 * fake in place of Postgres, the planner stubbed, and every paid boundary stubbed and
 * RECORDED so "costs nothing" is a measurement, not a claim.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService, PlanApprovalError } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { veoVideoService } from '../veoVideoService.js';
import { aiRouter } from '../aiRouter.js';
import { usageService, WEEKLY_FACELESS_LIMIT } from '../usageService.js';
import { narrationIsWholeSentences, splitClientSentences } from '../clientCopySentences.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

// ─── HER BRIEF, VERBATIM FROM ROW 2fc964d9 (typo and all) ───────────────────
const HER_BRIEF =
  'IAre you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! Save time and money, get more done without doing a lot! ' +
  'Joint today- go to EmpireLaunchAI.com';

/** The rest of her chat in that run: three answers and a caption rule. None of them is copy. */
const HER_CONVERSATION = [
  { role: 'assistant' as const, content: 'What niche should we dominate? Describe the vibe — backgrounds, motion graphics, overlays, text styles.' },
  { role: 'user' as const, content: HER_BRIEF },
  { role: 'assistant' as const, content: 'What visual vibe should we lock in: dark-mode SaaS (black/charcoal with neon accents) or bright clean SaaS (white/light gray with bold color blocks)?' },
  { role: 'user' as const, content: 'The second one' },
  { role: 'assistant' as const, content: 'Locked: bright clean SaaS. One quick thing—what platform is this for (TikTok, Instagram Reels, YouTube Shorts, or website)?' },
  { role: 'user' as const, content: 'TikTok' },
  { role: 'assistant' as const, content: 'One quick lock-in: where should the on-screen text sit for the whole video—TOP, BOTTOM, or SPREAD DOWN the frame?' },
  { role: 'user' as const, content: 'No captions, except for at the end showing EmpireLaunchAi.com at the bottom' },
  { role: 'assistant' as const, content: 'Locked: no captions except the final end card. Do you want the end-card URL in plain black text, or in your brand colors?' },
  { role: 'user' as const, content: 'Black is fine' },
];

/** Her eight sentences, whole, in her order — the stray welded "I" gone, and "Joint
 *  today" corrected to "Join today" by the typo pass (owner, Dec 11), which is the word
 *  the preview shows and the voice will say. */
const HER_EIGHT = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'Spending hundreds to accomplish tasks.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Stop wasting hours doing it all!',
  'Pay a low monthly fee, type in what I want and the video is made.',
  'Edits- upload your video and it cuts the gaps and pauses!',
  'Save time and money, get more done without doing a lot!',
  'Join today- go to EmpireLaunchAI.com',
];

/** THE PLAN THAT RUN GOT — the same five scenes, the planner's own invented lines and
 *  all (scenes 2 and 3), so the client-copy pass has something real to remove. */
function herPlan() {
  return {
    scenes: [
      { sceneNumber: 1, duration: 8, visualType: 'still', narration: 'IAre you sick and tired of paying for credits to get 1 thing done?', visualPrompt: 'Photoreal close-up of a laptop on a white desk in a bright clean room, a video editor timeline glowing on the screen' },
      { sceneNumber: 2, duration: 8, visualType: 'still', narration: 'Want the look clean and bold? Go to Empirelaunchai.com.', visualPrompt: 'Photoreal macro shot of a smartphone standing on a light grey surface, a vertical video playing on its screen' },
      { sceneNumber: 3, duration: 6, visualType: 'still', narration: 'If you’re comparing options, pick The IAre you sick and tired of paying for.', visualPrompt: 'Photoreal overhead shot of two laptops side by side on a white table, both screens showing video tools' },
      { sceneNumber: 4, duration: 6, visualType: 'still', narration: 'Edits- upload your video and it cuts the gaps and pauses! Save time and money.', visualPrompt: 'Photoreal close-up of a bright monitor showing a video timeline with cut markers on a white desk' },
      { sceneNumber: 5, duration: 6, visualType: 'still', narration: 'Save time and money, get more done without doing a lot!', visualPrompt: 'Photoreal wide shot of a clean white desk with a coffee cup and a phone showing a finished vertical video' },
    ],
  };
}

// ─── IN-MEMORY DATABASE (the harness's fake, unchanged in behaviour) ────────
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
  let table: any; let pred: any; let orderBy: any; let limitN: number | undefined;
  const self: any = {
    from(t: any) { table = t; return self; },
    where(p: any) { pred = p; return self; },
    orderBy(o: any) { orderBy = o; return self; },
    limit(n: number) { limitN = n; return self; },
    then(res: any, rej: any) {
      const out = rowsOf(table).filter((r) => evalPred(pred, r));
      if (orderBy && table === schema.videoScenes) out.sort((a, b) => a.sceneNumber - b.sceneNumber);
      const sliced = limitN ? out.slice(0, limitN) : out;
      return Promise.resolve(sliced.map(copy)).then(res, rej);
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

/** Every insert is recorded per table, so "no quota row" is measured, not assumed. */
const inserts: Array<{ table: any; values: any }> = [];

function installDb() {
  const anyDb = db as any;
  const orig = { select: anyDb.select, update: anyDb.update, insert: anyDb.insert };
  store.clear();
  inserts.length = 0;
  anyDb.select = () => selectChain();
  anyDb.update = (t: any) => updateChain(t);
  anyDb.insert = (t: any) => {
    const chain: any = {
      values(v: any) {
        const list = Array.isArray(v) ? v : [v];
        for (const row of list) { rowsOf(t).push(copy(row)); inserts.push({ table: t, values: row }); }
        return chain;
      },
      returning() { return Promise.resolve([]); },
      onConflictDoNothing() { return chain; },
      onConflictDoUpdate() { return chain; },
      then(res: any, rej: any) { return Promise.resolve([]).then(res, rej); },
    };
    return chain;
  };
  return () => { Object.assign(anyDb, orig); };
}

// ─── STUBBED BOUNDARIES, ALL RECORDED ───────────────────────────────────────
interface Calls {
  planner: number;
  image: number;
  voice: number;
  veo: number;
}

function stubEverything(plan: any) {
  const calls: Calls = { planner: 0, image: 0, voice: 0, veo: 0 };
  const engine: any = renderingEngine;
  const veo: any = veoVideoService;
  const svc: any = sceneVideoPipelineService;
  const router: any = aiRouter;
  const usage: any = usageService;

  const orig = {
    route: router.route,
    renderImage: engine.renderImage,
    generateSceneVideo: veo.generateSceneVideo,
    generateAudio: Object.prototype.hasOwnProperty.call(svc, 'generateAudio') ? svc.generateAudio : undefined,
    quota: usage.getDailyRemaining,
    processProject: svc.processProject,
  };

  router.route = async () => { calls.planner += 1; return plan; };
  engine.renderImage = async () => { calls.image += 1; return { success: false, error: 'no image may be bought in this test' }; };
  veo.generateSceneVideo = async () => { calls.veo += 1; return { success: false, error: 'no Veo second may be bought in this test' }; };
  svc.generateAudio = async () => { calls.voice += 1; return { localPath: '/nonexistent/never.mp3' }; };
  usage.getDailyRemaining = async () => WEEKLY_FACELESS_LIMIT;

  const renders: Array<{ projectId: string; userId: string; scenes: any[] }> = [];
  svc.processProject = async (projectId: string, userId: string) => {
    // THE WORKER'S ONLY INPUT IS THE ROW: capture what it would read, at the moment the
    // render starts, so "renders only those" is a comparison and not a promise.
    renders.push({
      projectId,
      userId,
      scenes: rowsOf(schema.videoScenes)
        .filter((r) => String(r.projectId) === String(projectId))
        .sort((a, b) => a.sceneNumber - b.sceneNumber)
        .map((r) => ({ scene: r.sceneNumber, duration: r.duration, line: r.narration })),
    });
  };

  const restore = () => {
    router.route = orig.route;
    engine.renderImage = orig.renderImage;
    veo.generateSceneVideo = orig.generateSceneVideo;
    if (orig.generateAudio) svc.generateAudio = orig.generateAudio; else delete svc.generateAudio;
    usage.getDailyRemaining = orig.quota;
    svc.processProject = orig.processProject;
  };
  return { calls, renders, restore };
}

/** The launch the route makes, on her own brief. */
function herLaunch() {
  return {
    userId: USER_ID,
    title: 'her 30 second launch',
    idea: HER_BRIEF,
    durationTarget: 30,
    voice: 'female' as const,
    tone: 'auto' as const,
    voiceId: 'shimmer' as const,
    mode: 'faceless' as const,
    conversation: HER_CONVERSATION,
  };
}

async function planHerBrief() {
  const db = installDb();
  const stubs = stubEverything(herPlan());
  try {
    const planned = await sceneVideoPipelineService.planProject(herLaunch());
    return { planned, stubs, db };
  } catch (err) {
    stubs.restore();
    db();
    throw err;
  }
}

const spokenText = (lines: Array<{ line: string }>) => lines.map((l) => l.line).filter(Boolean);

// ═══ 1. PHASE 1 — HER EIGHT LINES, AND NOTHING BOUGHT ═══════════════════════
test('PHASE 1 — the plan call returns her eight lines, scene by scene, and costs nothing', async () => {
  const { planned, stubs, db } = await planHerBrief();
  try {
    const { preview } = planned;

    // HER EIGHT, WHOLE, IN HER ORDER — the copy the client is shown.
    assert.deepEqual(preview.lines, HER_EIGHT, `the preview must show her eight sentences: ${JSON.stringify(preview.lines)}`);

    // THE SCRIPT, SCENE BY SCENE, AS LITERAL STRINGS — every spoken line is one of hers.
    assert.ok(preview.spokenLines.length > 0, 'the preview must show the scenes');
    for (const l of preview.spokenLines) {
      assert.equal(
        narrationIsWholeSentences(l.line, HER_EIGHT),
        true,
        `scene ${l.scene} would say something she never wrote: ${JSON.stringify(l.line)}`,
      );
      for (const sentence of splitClientSentences(l.line)) {
        assert.ok(HER_EIGHT.includes(sentence), `scene ${l.scene} would say "${sentence}", which she never wrote`);
      }
      // Nothing the planner invented survives into the words she is shown.
      for (const invented of ['Want the look clean and bold', 'comparing options', 'pick The', 'IAre']) {
        assert.equal(l.line.includes(invented), false, `scene ${l.scene} still carries the planner's own line: ${l.line}`);
      }
    }
    // No chat answer is ever a spoken line.
    for (const answer of ['The second one', 'Black is fine', 'TikTok']) {
      assert.equal(spokenText(preview.spokenLines).some((l) => l.includes(answer)), false, `"${answer}" is an instruction, not copy`);
    }
    // Every one of her sentences is either spoken or NAMED as dropped — nothing vanishes.
    const accounted = new Set([...preview.spokenLines.flatMap((l) => splitClientSentences(l.line)), ...preview.droppedLines]);
    for (const sentence of HER_EIGHT) assert.ok(accounted.has(sentence), `"${sentence}" is neither spoken nor named as dropped`);
    for (const dropped of preview.droppedLines) assert.ok(HER_EIGHT.includes(dropped), `dropped "${dropped}" is not one of her sentences`);

    // THE BUTTON THE TURN NAMES IS THE GREEN ONE — the only control that renders.
    assert.ok(
      preview.chatMessage.trimEnd().endsWith('Press the green \u201cLooks right, make my video\u201d button and I will make exactly this.'),
      `the turn must end by naming the green button: ${JSON.stringify(preview.chatMessage.slice(-140))}`,
    );
    assert.equal(preview.chatMessage.includes('Press Launch'), false, 'the turn must not name a button that renders nothing');

    // THE END CARD, exactly as it will flash.
    assert.equal(preview.endFlash?.text, 'EmpireLaunchAI.com', 'the end card must carry her site');

    // HER TYPO IS CORRECTED, AND SHE IS SHOWN THE CORRECTION (owner, Dec 11): the brief
    // she typed says "Joint today"; every line, the chat turn and the row carry "Join
    // today", and her site is untouched.
    assert.equal(preview.lines[preview.lines.length - 1], 'Join today- go to EmpireLaunchAI.com', 'her closing line must be corrected');
    assert.equal(spokenText(preview.spokenLines).some((l) => l.includes('Joint today')), false, 'the typo must not be spoken');
    assert.ok(preview.chatMessage.includes('\u201cJoint today\u201d is now \u201cJoin today\u201d'), 'the plan must state the correction');
    assert.ok(preview.chatMessage.includes('Your site and brand name are untouched.'), 'and say her site was left alone');

    // THE CHAT TURN SHE READS says the same words, word for word.
    for (const l of preview.spokenLines.filter((x) => x.line)) {
      assert.ok(preview.chatMessage.includes(`\u201c${l.line}\u201d`), `the chat message must quote scene ${l.scene} exactly`);
    }
    for (const dropped of preview.droppedLines) {
      assert.ok(preview.chatMessage.includes(`\u201c${dropped}\u201d`), `the chat message must name the dropped line "${dropped}"`);
    }

    // A PLAN COSTS NOTHING: one planner call, and not one image, voice or Veo call.
    // The planner ladder may replan ONCE for a missing component (that is the planner,
    // and it is the only thing a plan may buy). What it must never buy is media.
    assert.ok(stubs.calls.planner >= 1, `expected the planner's own call(s), got ${stubs.calls.planner}`);
    assert.equal(stubs.calls.image, 0, 'a plan must buy no image');
    assert.equal(stubs.calls.voice, 0, 'a plan must buy no voice');
    assert.equal(stubs.calls.veo, 0, 'a plan must buy no Veo second');
    assert.equal(preview.costUsd, 0);
    assert.equal(preview.quotaConsumed, false);

    // NO QUOTA: no submission receipt, no completed creation, and the worker never started.
    assert.equal(inserts.filter((i) => i.table === schema.approvals).length, 0, 'a plan must write no quota receipt');
    assert.equal(inserts.filter((i) => i.table === schema.creations).length, 0, 'a plan must write no creation row');
    assert.equal(stubs.renders.length, 0, 'a plan must not start the worker');

    // IT IS A DRAFT, and the fingerprint of the words is on it.
    const row = rowsOf(schema.videoProjects).find((r) => String(r.id) === String(planned.projectId));
    assert.ok(row, 'the draft project row must exist');
    assert.equal(row!.status, 'draft', `a planned video is a draft, not a render: ${row!.status}`);
    assert.equal(row!.metadata.approvedPlan.planHash, preview.planHash, 'the stored fingerprint must be the previewed script');
    assert.deepEqual(row!.metadata.approvedPlan.lines, preview.spokenLines, 'the stored script must be the previewed script');
    // EVERY FIX IS ON THE RECORD: a correction nobody can audit is a rewrite.
    assert.deepEqual(
      row!.metadata.typoFixes.fixes,
      [
        { from: 'IAre', to: 'Are', message: 'I removed a stray I at the start of \u201cAre you sick\u2026\u201d' },
        { from: 'Joint today', to: 'Join today' },
      ],
      'both corrections must be recorded — the stray I is a stated fix, not a silent strip',
    );
    assert.equal(row!.metadata.typoFixes.count, 2);
  } finally {
    stubs.restore();
    db();
  }
});

// ═══ 2. PHASE 2 — IT RENDERS ONLY THOSE ═════════════════════════════════════
test('PHASE 2 — the render starts on exactly the approved script, and never re-plans', async () => {
  const { planned, stubs, db } = await planHerBrief();
  try {
    const plannerCallsBefore = stubs.calls.planner;
    const result = await sceneVideoPipelineService.renderApprovedProject(planned.projectId, USER_ID);

    assert.equal(result.status, 'processing');
    assert.equal(stubs.renders.length, 1, 'the worker must start exactly once');
    // WHAT THE WORKER WOULD SPEAK IS THE APPROVED SCRIPT — every scene, every word.
    assert.deepEqual(
      stubs.renders[0]!.scenes,
      planned.preview.spokenLines.map((l) => ({ scene: l.scene, duration: l.duration, line: l.line })),
      'the render must read exactly the lines that were approved',
    );
    for (const scene of stubs.renders[0]!.scenes) {
      assert.equal(narrationIsWholeSentences(String(scene.line ?? ''), HER_EIGHT), true, `scene ${scene.scene} would speak something that is not hers`);
    }
    // NO RE-PLAN: the render path never calls the planner again.
    assert.equal(stubs.calls.planner, plannerCallsBefore, 'the render must not re-plan');
    assert.equal(stubs.calls.image, 0, 'the stubbed worker buys nothing');
    // The row is rendering now, and the approval is stamped.
    const row = rowsOf(schema.videoProjects)[0]!;
    assert.equal(row.status, 'generating');
    assert.equal(row.metadata.approvedPlan.status, 'approved');
  } finally {
    stubs.restore();
    db();
  }
});

// ═══ 3. THE REFUSAL — A DIFFERENT SCRIPT IS NOT SHIPPED ════════════════════
test('a render refuses with PLAN_CHANGED when the script would differ from the approval', async () => {
  const { planned, stubs, db } = await planHerBrief();
  try {
    // Something re-planned a scene after she approved it (the defect this exists to stop).
    const scene = rowsOf(schema.videoScenes).find((r) => r.sceneNumber === 2)!;
    scene.narration = 'Want the look clean and bold? Go to Empirelaunchai.com.';

    let err: any;
    try {
      await sceneVideoPipelineService.renderApprovedProject(planned.projectId, USER_ID);
    } catch (e) { err = e; }
    assert.ok(err instanceof PlanApprovalError, `expected a typed refusal, got ${err?.name}: ${err?.message}`);
    assert.equal(err.code, 'PLAN_CHANGED');
    assert.match(String(err.clientMessage), /not the one you approved/, `the refusal must name its cause: ${err?.clientMessage}`);
    assert.match(String(err.clientMessage), /scene 2/, 'and the scene it is about');
    // NOTHING WAS BOUGHT, and the worker never started.
    assert.equal(stubs.renders.length, 0, 'a refused render must not start the worker');
    assert.equal(stubs.calls.image + stubs.calls.voice + stubs.calls.veo, 0);
  } finally {
    stubs.restore();
    db();
  }
});

// ═══ 4. THE OTHER DIRECTION — NO APPROVAL, NO RENDER ═══════════════════════
test('a render refuses with PLAN_NOT_APPROVED when the video has no approved script', async () => {
  const db = installDb();
  const stubs = stubEverything(herPlan());
  try {
    rowsOf(schema.videoProjects).push({
      id: 'project-never-planned',
      userId: USER_ID,
      status: 'scripting',
      metadata: { mode: 'faceless' },
    });
    rowsOf(schema.videoScenes).push({ id: 's1', projectId: 'project-never-planned', sceneNumber: 1, duration: 5, narration: 'a line nobody approved' });

    let err: any;
    try {
      await sceneVideoPipelineService.renderApprovedProject('project-never-planned', USER_ID);
    } catch (e) { err = e; }
    assert.ok(err instanceof PlanApprovalError, `expected a typed refusal, got ${err?.name}: ${err?.message}`);
    assert.equal(err.code, 'PLAN_NOT_APPROVED');
    assert.equal(stubs.renders.length, 0, 'nothing may render without an approved script');
    assert.equal(stubs.calls.planner, 0, 'and nothing may be planned on the render path either');
  } finally {
    stubs.restore();
    db();
  }
});
