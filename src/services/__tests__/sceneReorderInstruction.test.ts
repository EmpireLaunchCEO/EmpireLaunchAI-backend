/**
 * A CHAT INSTRUCTION TO REORDER SCENES IS HONOURED (owner, Dec 21 — live 15s plan).
 *
 * The live test: her brief + her chat history + one user turn, "Switch scene 2 and 3",
 * planOnly at 15s. What came back: the scenes UNSWITCHED, and "Switch scene 2 and 3"
 * listed under the lines that won't fit — it had been accepted as one of her lines and
 * took copy room, pushing "You can spend hundreds doing that." out.
 *
 * Asserted here on her exact brief and conversation, through the real planProject, at
 * $0 (stubbed model, in-memory DB, no media call, no quota): the instruction reorders
 * the planned scenes (words, durations, visuals) so the preview and the render follow
 * the new order, and it is never spoken, never listed as one of her lines, and never
 * takes copy room.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { veoVideoService } from '../veoVideoService.js';
import { aiRouter } from '../aiRouter.js';
import { usageService, WEEKLY_FACELESS_LIMIT } from '../usageService.js';
import { extractClientCopySentences, isClientAnswerInstruction } from '../clientCopySentences.js';
import {
  applySceneReorderInstructions,
  collectSceneReorderInstructions,
  isSceneReorderInstruction,
  parseSceneReorderOp,
} from '../sceneReorderInstruction.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

const HER_BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds doing that. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos. ' +
  'Start getting more done without doing and spending more! Join today- go to EmpireLaunchAI.com';
const WELDED_IDEA_15 = `${HER_BRIEF} TikTok Bottom You pick - it\u2019s for a creation platform I changed this to 15 seconds Join Today`;

const HOOK = 'Are you sick and tired of paying for credits to get 1 thing done?';
const SPEND = 'You can spend hundreds doing that.';
const OFFER = 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos.';
const CLOSE = 'Start getting more done without doing and spending more!';
const CTA = 'Join today- go to EmpireLaunchAI.com';
const HER_FIVE = [HOOK, SPEND, OFFER, CLOSE, CTA];

const INSTRUCTION = 'Switch scene 2 and 3';

const CONVERSATION_BASE = [
  { role: 'user' as const, content: HER_BRIEF },
  { role: 'user' as const, content: 'TikTok' },
  { role: 'user' as const, content: 'Bottom' },
  { role: 'user' as const, content: 'You pick - it\u2019s for a creation platform' },
  { role: 'user' as const, content: 'I changed this to 15 seconds' },
  { role: 'user' as const, content: 'Join Today' },
];
const CONVERSATION_REORDER = [...CONVERSATION_BASE, { role: 'user' as const, content: INSTRUCTION }];

// ═══ 1. THE INSTRUCTION IS PARSED, AND IT IS NEVER HER COPY ══════════════════
test('reorder instructions parse; ordinary copy does not', () => {
  assert.deepEqual(parseSceneReorderOp('Switch scene 2 and 3'), { kind: 'swap', a: 2, b: 3 });
  assert.deepEqual(parseSceneReorderOp('swap scenes 2 and 3'), { kind: 'swap', a: 2, b: 3 });
  assert.deepEqual(parseSceneReorderOp('swap scene 2 with scene 3'), { kind: 'swap', a: 2, b: 3 });
  assert.deepEqual(parseSceneReorderOp('Put scene 3 before scene 2'), { kind: 'move-before', from: 3, before: 2 });
  assert.deepEqual(parseSceneReorderOp('move scene 2 to the end'), { kind: 'move-to', from: 2, to: 'end' });
  assert.deepEqual(parseSceneReorderOp('put scene 2 last'), { kind: 'move-to', from: 2, to: 'end' });
  assert.deepEqual(parseSceneReorderOp('move scene 3 to the start'), { kind: 'move-to', from: 3, to: 'start' });
  assert.equal(isSceneReorderInstruction(INSTRUCTION), true);

  // Her copy is never mistaken for a reorder instruction.
  for (const s of HER_FIVE) assert.equal(isSceneReorderInstruction(s), false, s);
  assert.equal(isSceneReorderInstruction('Save time and money.'), false);
  assert.equal(isSceneReorderInstruction('Move scene 2 to the end of your day'), false);
});

test('the reorder instruction is never one of her lines and takes no copy room', () => {
  assert.equal(isClientAnswerInstruction(INSTRUCTION), true);
  const copy = extractClientCopySentences({ brief: WELDED_IDEA_15, conversation: CONVERSATION_REORDER });
  assert.deepEqual(copy, HER_FIVE, `the instruction must not be her copy: ${JSON.stringify(copy)}`);
  // A reorder typed into the brief itself is not copy either.
  const copy2 = extractClientCopySentences({ brief: `${HER_BRIEF} ${INSTRUCTION}`, conversation: CONVERSATION_BASE });
  assert.deepEqual(copy2, HER_FIVE);
});

// ═══ 2. THE SCENES MOVE WHOLE (WORDS, DURATIONS, VISUALS) ════════════════════
const scenes = [
  { sceneNumber: 1, duration: 6, narration: HOOK, visualPrompt: 'shot one' },
  { sceneNumber: 2, duration: 6, narration: OFFER, visualPrompt: 'shot two' },
  { sceneNumber: 3, duration: 5, narration: CTA, visualPrompt: 'shot three' },
];

test('switch / put-before / move-to-the-end permute the planned scenes whole', () => {
  const swap = applySceneReorderInstructions(scenes, [INSTRUCTION]);
  assert.deepEqual(swap.perm, [0, 2, 1]);
  assert.deepEqual(swap.scenes.map((s) => s.narration), [HOOK, CTA, OFFER]);
  assert.deepEqual(swap.scenes.map((s) => s.duration), [6, 5, 6]);
  assert.deepEqual(swap.scenes.map((s) => s.visualPrompt), ['shot one', 'shot three', 'shot two']);
  assert.deepEqual(swap.scenes.map((s) => s.sceneNumber), [1, 2, 3], 'scene numbers are rewritten 1..N');

  const before = applySceneReorderInstructions(scenes, ['put scene 3 before scene 2']);
  assert.deepEqual(before.scenes.map((s) => s.narration), [HOOK, CTA, OFFER]);
  assert.deepEqual(before.scenes.map((s) => s.visualPrompt), ['shot one', 'shot three', 'shot two']);

  const end = applySceneReorderInstructions(scenes, ['move scene 2 to the end']);
  assert.deepEqual(end.scenes.map((s) => s.narration), [HOOK, CTA, OFFER]);
  assert.deepEqual(end.scenes.map((s) => s.duration), [6, 5, 6]);

  // No instruction ⇒ the plan is untouched.
  assert.equal(applySceneReorderInstructions(scenes, []).perm, null);
  // An instruction naming a scene the plan does not have is skipped, never half-applied.
  const skipped = applySceneReorderInstructions(scenes, ['switch scene 2 and 7']);
  assert.equal(skipped.perm, null);
  assert.equal(skipped.skipped.length, 1);
});

// ═══ 3. THROUGH planProject ON THE EXACT LIVE BRIEF + CONVERSATION ═══════════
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

function herPlan(durations: number[]) {
  return {
    scenes: durations.map((d, i) => ({
      sceneNumber: i + 1,
      duration: d,
      visualType: 'still',
      narration: i === 0 ? 'Are you sick and tired of paying for.' : 'Want the look clean and bold? Go to Empirelaunchai.com.',
      visualPrompt: `Photoreal shot of a laptop on a clean desk, scene ${i + 1}`,
    })),
  };
}

function stubEverything(opts: { durations: number[]; condensedLines: string[] }) {
  const calls = { planner: 0, image: 0, voice: 0, veo: 0, condense: 0 };
  const engine: any = renderingEngine;
  const veo: any = veoVideoService;
  const svc: any = sceneVideoPipelineService;
  const router: any = aiRouter;
  const usage: any = usageService;
  const condenseRequests: string[] = [];

  const orig = {
    route: router.route,
    renderImage: engine.renderImage,
    generateSceneVideo: veo.generateSceneVideo,
    generateAudio: Object.prototype.hasOwnProperty.call(svc, 'generateAudio') ? svc.generateAudio : undefined,
    quota: usage.getDailyRemaining,
    processProject: svc.processProject,
  };

  router.route = async (req: any) => {
    const request = String(req?.request ?? '');
    if (/SHORTEN HER SCRIPT TO FIT/.test(request)) {
      calls.condense += 1;
      condenseRequests.push(request);
      return { script: { lines: opts.condensedLines } };
    }
    if (/FIX A REJECTED SHORT SCRIPT/.test(request)) return { script: { lines: opts.condensedLines } };
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    calls.planner += 1;
    return herPlan(opts.durations);
  };
  engine.renderImage = async () => { calls.image += 1; return { success: false, error: 'no image may be bought in this test' }; };
  veo.generateSceneVideo = async () => { calls.veo += 1; return { success: false, error: 'no Veo second may be bought in this test' }; };
  svc.generateAudio = async () => { calls.voice += 1; return { localPath: '/nonexistent/never.mp3' }; };
  usage.getDailyRemaining = async () => WEEKLY_FACELESS_LIMIT;
  const renders: string[] = [];
  svc.processProject = async (projectId: string) => { renders.push(projectId); };

  const restore = () => {
    router.route = orig.route;
    engine.renderImage = orig.renderImage;
    veo.generateSceneVideo = orig.generateSceneVideo;
    if (orig.generateAudio) svc.generateAudio = orig.generateAudio; else delete svc.generateAudio;
    usage.getDailyRemaining = orig.quota;
    svc.processProject = orig.processProject;
  };
  return { calls, renders, condenseRequests, restore };
}

async function plan(opts: { idea: string; conversation: any[]; duration: number; durations: number[]; condensedLines: string[] }) {
  const dbRestore = installDb();
  const stubs = stubEverything({ durations: opts.durations, condensedLines: opts.condensedLines });
  try {
    const planned = await sceneVideoPipelineService.planProject({
      userId: USER_ID,
      title: opts.idea.slice(0, 80),
      idea: opts.idea,
      durationTarget: opts.duration,
      voice: 'female' as const,
      tone: 'auto' as const,
      voiceId: 'shimmer' as const,
      mode: 'faceless' as const,
      conversation: opts.conversation,
    });
    return { planned, stubs, dbRestore };
  } catch (err) {
    stubs.restore();
    dbRestore();
    throw err;
  }
}

const spokenLines = (preview: any) => (preview.spokenLines as Array<{ scene: number; duration: number; line: string }>).map((l) => l.line);

test('15s live brief + "Switch scene 2 and 3": scenes 2 and 3 come back switched; the instruction is never a line', { timeout: 60_000 }, async () => {
  const { planned, stubs, dbRestore } = await plan({
    idea: WELDED_IDEA_15,
    conversation: CONVERSATION_REORDER,
    duration: 15,
    durations: [6, 6, 5],
    condensedLines: [HOOK, OFFER, CTA],
  });
  try {
    const { preview } = planned;
    const lines = spokenLines(preview);
    // Scene 2 and scene 3 are SWITCHED — her words, her durations, her pictures.
    assert.deepEqual(lines, [HOOK, CTA, OFFER], `scenes 2 and 3 must be switched: ${JSON.stringify(lines)}`);
    assert.deepEqual(preview.spokenLines.map((l) => l.duration), [6, 5, 6], 'the durations moved with the scenes');
    // The instruction is never spoken and never listed as one of her lines.
    for (const l of lines) assert.equal(/switch/i.test(l), false, `the instruction was spoken: ${l}`);
    for (const d of preview.droppedLines) assert.equal(/switch|scene 2/i.test(d), false, `the instruction was listed as a line that won't fit: ${d}`);
    assert.deepEqual(preview.droppedLines, [], `nothing of hers was pushed out: ${JSON.stringify(preview.droppedLines)}`);
    // It never reached the condense as her copy, and never became a component.
    assert.ok(stubs.calls.condense >= 1, 'the condense never ran');
    assert.equal(/Switch scene 2 and 3/i.test(stubs.condenseRequests[0] ?? ''), false, 'the instruction reached the condense as her copy');
    const projectRow = inserts.find((i) => i.table === schema.videoProjects)?.values;
    const comps = (projectRow?.metadata?.components ?? []) as string[];
    assert.equal(comps.some((c) => /switch scene/i.test(String(c))), false, `the instruction became a component: ${JSON.stringify(comps)}`);
    // The scene rows the renderer reads carry the new order.
    const sceneRows = inserts.filter((i) => i.table === schema.videoScenes).map((i) => i.values).sort((a, b) => a.sceneNumber - b.sceneNumber);
    assert.deepEqual(sceneRows.map((s) => s.narration), [HOOK, CTA, OFFER]);
    // $0: no image, no voice, no Veo, no render, no quota.
    assert.equal(stubs.calls.image + stubs.calls.voice + stubs.calls.veo, 0);
    assert.equal(stubs.renders.length, 0);
    assert.equal(preview.costUsd, 0);
    assert.equal(preview.quotaConsumed, false);
  } finally {
    stubs.restore();
    dbRestore();
  }
});

test('30s live brief + "Switch scene 2 and 3": her five sentences in the new order, CTA still spoken once', { timeout: 60_000 }, async () => {
  const { planned, stubs, dbRestore } = await plan({
    idea: `${HER_BRIEF} TikTok Bottom You pick - it\u2019s for a creation platform`,
    conversation: CONVERSATION_REORDER,
    duration: 30,
    durations: [8, 8, 6, 6, 6],
    condensedLines: HER_FIVE,
  });
  try {
    const lines = spokenLines(planned.preview);
    assert.deepEqual(lines, [HOOK, OFFER, SPEND, CLOSE, CTA], `scenes 2 and 3 must be switched: ${JSON.stringify(lines)}`);
    lines.forEach((l, i) => assert.ok(l.trim().length > 0, `scene ${i + 1} is silent`));
    for (const l of lines) assert.equal(/switch/i.test(l), false, `the instruction was spoken: ${l}`);
    assert.deepEqual(planned.preview.droppedLines, []);
    assert.equal(stubs.calls.image + stubs.calls.voice + stubs.calls.veo, 0);
    assert.equal(stubs.renders.length, 0);
  } finally {
    stubs.restore();
    dbRestore();
  }
});

// ═══ THE SAME INSTRUCTION ARRIVING TWICE APPLIES ONCE ═══════════════════════════
test('a reorder instruction that arrives twice (brief + chat turn) applies once', () => {
  // Live probe on main: "Switch scene 2 and 3" arrived twice — split out of her brief
  // AND from her chat turn — so the swap ran twice, the order came back to identity and
  // the scenes were unswitched.
  const instructions = collectSceneReorderInstructions({
    brief: `${HER_BRIEF} ${INSTRUCTION}`,
    conversation: CONVERSATION_REORDER,
  });
  assert.equal(instructions.length, 1, `the same op must be collected once: ${JSON.stringify(instructions)}`);
  assert.ok(/switch scene 2 and 3/i.test(instructions[0]!), `the instruction itself is recorded: ${instructions[0]}`);

  // Handed the repeat directly, the swap still applies ONCE.
  const twice = applySceneReorderInstructions(scenes, [INSTRUCTION, INSTRUCTION]);
  assert.deepEqual(twice.perm, [0, 2, 1], 'a repeated swap must not cancel itself out');
  assert.deepEqual(twice.scenes.map((s) => s.narration), [HOOK, CTA, OFFER]);
  assert.deepEqual(twice.applied, [INSTRUCTION]);

  // A different phrasing of the same swap is the same op.
  const reworded = applySceneReorderInstructions(scenes, ['switch scene 2 and 3', 'swap scene 3 with scene 2']);
  assert.deepEqual(reworded.perm, [0, 2, 1]);

  // Two DIFFERENT ops still both apply, in the order she typed them.
  const two = applySceneReorderInstructions(scenes, ['switch scene 2 and 3', 'move scene 1 to the end']);
  assert.deepEqual(two.scenes.map((s) => s.narration), [CTA, OFFER, HOOK]);
});
