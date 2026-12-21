/**
 * A CHAT ANSWER IS NEVER HER COPY, AND HER ORDER IS KEPT (owner, Dec 18 — live 30s
 * plan ba5acba4 and 15s plan 15fc1e8c).
 *
 * What those two live plans did: her brief's closing line arrived with her chat
 * replies welded onto it —
 *   "Join today- go to EmpireLaunchAI.com TikTok Bottom You pick - it's for a creation
 *    platform I changed this to 15 seconds Join Today"
 * — and it was accepted as one sentence of her copy. So:
 *   (1) the 30s video spoke that welded line in scene 3, spoke her CTA again in scene 4
 *       and left scene 5 EMPTY; the 15s video dropped her CTA altogether;
 *   (2) the 15s video put "You can spend hundreds doing that." in scene 3, AFTER the
 *       offer in scene 2 — her order broken.
 *
 * Both are asserted here on the exact stored brief and conversation, through the real
 * planProject. All $0: stubbed model, in-memory DB, no media call, no quota.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { veoVideoService } from '../veoVideoService.js';
import { aiRouter } from '../aiRouter.js';
import { usageService, WEEKLY_FACELESS_LIMIT } from '../usageService.js';
import {
  closingCtaIndex,
  extractClientCopySentences,
  fitClientSentencesToScenes,
  isClientAnswerInstruction,
  stripWeldedAnswerSuffix,
} from '../clientCopySentences.js';
import { cleanCondenseSentences, condenseGuards } from '../condenseToFit.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

/** HER brief, verbatim as the live runs stored it (clean conversation turn). */
const HER_BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds doing that. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos. ' +
  'Start getting more done without doing and spending more! Join today- go to EmpireLaunchAI.com';
/** The brief the Studio sent as `idea`: her last line with her chat answers welded on. */
const WELDED_IDEA_30 = `${HER_BRIEF} TikTok Bottom You pick - it\u2019s for a creation platform`;
const WELDED_IDEA_15 = `${WELDED_IDEA_30} I changed this to 15 seconds Join Today`;

const HOOK = 'Are you sick and tired of paying for credits to get 1 thing done?';
const SPEND = 'You can spend hundreds doing that.';
const OFFER = 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos.';
const CLOSE = 'Start getting more done without doing and spending more!';
const CTA = 'Join today- go to EmpireLaunchAI.com';
const HER_FIVE = [HOOK, SPEND, OFFER, CLOSE, CTA];

const CONVERSATION_30 = [
  { role: 'user' as const, content: HER_BRIEF },
  { role: 'user' as const, content: 'TikTok' },
  { role: 'user' as const, content: 'Bottom' },
  { role: 'user' as const, content: 'You pick - it\u2019s for a creation platform' },
];
const CONVERSATION_15 = [
  ...CONVERSATION_30,
  { role: 'user' as const, content: 'I changed this to 15 seconds' },
  { role: 'user' as const, content: 'Join Today' },
];

const ANSWERS = ['TikTok', 'Bottom', 'You pick', 'I changed this to 15 seconds', 'Join Today'];
const assertNoAnswers = (lines: string[], where: string): void => {
  for (const l of lines) {
    for (const a of ANSWERS) assert.equal(l.includes(a), false, `${where}: a chat answer reached a spoken line ("${a}"): ${l}`);
  }
};

// ═══ 1. THE WELD IS STRIPPED BEFORE THE SENTENCE IS ACCEPTED ══════════════════
test('the welded closing line is stripped back to her CTA, and the answers are never her copy', () => {
  const s30 = extractClientCopySentences({ brief: WELDED_IDEA_30, conversation: CONVERSATION_30 });
  assert.deepEqual(s30, HER_FIVE);
  const s15 = extractClientCopySentences({ brief: WELDED_IDEA_30, conversation: CONVERSATION_15 });
  assert.deepEqual(s15, HER_FIVE);
  const welded15 = extractClientCopySentences({ brief: WELDED_IDEA_15, conversation: CONVERSATION_15 });
  assert.deepEqual(welded15, HER_FIVE);
  // Her closing line is found again, so it is reserved and can never be dropped.
  assert.equal(closingCtaIndex(s30), 4);
  assert.equal(closingCtaIndex(s15), 4);

  // The replies themselves are instructions, not copy.
  assert.equal(isClientAnswerInstruction('You pick - it\u2019s for a creation platform'), true);
  assert.equal(isClientAnswerInstruction('I changed this to 15 seconds'), true);
  assert.equal(isClientAnswerInstruction('Join Today'), true);
  assert.equal(isClientAnswerInstruction('Bottom'), true);
  // A sentence of hers that merely mentions a platform is NOT stripped.
  assert.equal(stripWeldedAnswerSuffix('We post every day on TikTok'), 'We post every day on TikTok');
  assert.equal(stripWeldedAnswerSuffix('Follow us on TikTok'), 'Follow us on TikTok');
  assert.equal(stripWeldedAnswerSuffix(`${CTA} TikTok`), CTA);
});

test('the condense reads her clean copy and refuses a line that carries a chat answer', () => {
  const raw = [...HER_FIVE, WELDED_IDEA_15, 'You pick - it\u2019s for a creation platform', 'I changed this to 15 seconds', 'Join Today'];
  assert.deepEqual(cleanCondenseSentences(raw), HER_FIVE);
  const g = condenseGuards({
    lines: [HOOK, OFFER, CLOSE, `${CTA} TikTok Bottom You pick - it\u2019s for a creation platform`, CTA],
    durations: [8, 8, 6, 6, 6],
    sentences: raw,
  });
  assert.equal(g.ok, false);
  assert.ok(g.failures.some((f) => /scene 4 has a chat answer welded onto her line/.test(f)), g.failures.join('; '));
  assert.equal(g.failures.some((f) => /the number "15" is not in her copy/.test(f)), false, 'the "15" answer must not be read as her offer');
  // The clean 5 lines pass every guard.
  assert.equal(condenseGuards({ lines: HER_FIVE, durations: [8, 8, 6, 6, 6], sentences: raw }).ok, true);
});

// ═══ 2. HER ORDER IS KEPT ACROSS SCENES ═══════════════════════════════════════
test('15s fit: nothing of hers lands behind a sentence she wrote later; the CTA is last', () => {
  const fit = fitClientSentencesToScenes(HER_FIVE, [6, 6, 5]);
  // "You can spend hundreds doing that." may NOT be pushed into scene 3 behind the offer.
  assert.deepEqual(fit.byScene[0], [HOOK]);
  assert.deepEqual(fit.byScene[1], [OFFER]);
  assert.deepEqual(fit.byScene[2], [CLOSE, CTA]);
  assert.ok(fit.dropped.includes(SPEND), 'the sentence that does not fit at 15s is dropped WHOLE, never reordered');
  assert.equal(fit.reserved.cta, CTA);
  // Every scene speaks, and what is spoken is in her order.
  fit.byScene.forEach((lines, i) => assert.ok(lines.length > 0, `scene ${i + 1} is silent`));
  const order = fit.spoken.map((s) => HER_FIVE.indexOf(s));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'her order is kept');
  assert.equal(fit.spoken[fit.spoken.length - 1], CTA, 'her closing line is last');
});

// ═══ 3. THROUGH planProject ON THE EXACT LIVE BRIEF ═══════════════════════════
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

/** The planner's plan: the same 3 / 5 scenes the live runs planned (durations included). */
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

test('30s live brief: every scene speaks, her 5 sentences in her order, CTA once and last, no chat answers', { timeout: 60_000 }, async () => {
  const { planned, stubs, dbRestore } = await plan({
    idea: WELDED_IDEA_30,
    conversation: CONVERSATION_30,
    duration: 30,
    durations: [8, 8, 6, 6, 6],
    condensedLines: HER_FIVE,
  });
  try {
    const { preview } = planned;
    const lines = spokenLines(preview);
    assert.equal(lines.length, 5);
    lines.forEach((l, i) => assert.ok(l.trim().length > 0, `scene ${i + 1} is silent`));
    assert.deepEqual(lines, HER_FIVE, `her sentences must be spoken in her order: ${JSON.stringify(lines)}`);
    assert.equal(lines[lines.length - 1], CTA, 'her closing line must be last');
    assert.equal(lines.filter((l) => l === CTA).length, 1, 'her closing line must be spoken exactly once');
    assertNoAnswers(lines, '30s');
    // The condense read her CLEAN copy — no welded line, no answer turn, no "15".
    assert.ok(stubs.calls.condense >= 1, 'the condense never ran');
    const req = stubs.condenseRequests[0]!;
    assert.equal(/TikTok|Bottom|You pick|Join Today/.test(req), false, `a chat answer reached the condense: ${req.slice(0, 400)}`);
    assert.ok(req.includes(CTA), 'her closing line must be the one the condense is given');
    // $0: no image, no voice, no Veo, no render, no quota.
    assert.equal(stubs.calls.image + stubs.calls.voice + stubs.calls.veo, 0);
    assert.equal(stubs.renders.length, 0);
    assert.equal(inserts.filter((i) => i.table === schema.approvals).length, 0);
    assert.equal(preview.costUsd, 0);
    assert.equal(preview.quotaConsumed, false);
  } finally {
    stubs.restore();
    dbRestore();
  }
});

test('15s live brief: her order is kept, CTA is last and spoken once, no scene is silent, no chat answers', { timeout: 60_000 }, async () => {
  const { planned, stubs, dbRestore } = await plan({
    idea: WELDED_IDEA_15,
    conversation: CONVERSATION_15,
    duration: 15,
    durations: [6, 6, 5],
    condensedLines: [HOOK, OFFER, CTA],
  });
  try {
    const { preview } = planned;
    const lines = spokenLines(preview);
    assert.equal(lines.length, 3);
    lines.forEach((l, i) => assert.ok(l.trim().length > 0, `scene ${i + 1} is silent`));
    assert.equal(lines[lines.length - 1], CTA, 'her closing line must be last');
    assert.equal(lines.filter((l) => l === CTA).length, 1, 'her closing line must be spoken exactly once');
    assert.ok(lines.join(' ').includes('60 faceless videos a month'), 'her offer must be spoken');
    // HER ORDER: every line that is one of her sentences comes in her own order —
    // the spend line may never sit in a scene behind the offer.
    const order = lines.map((l) => HER_FIVE.indexOf(l)).filter((i) => i >= 0);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), `her order is broken: ${JSON.stringify(lines)}`);
    assert.equal(lines.some((l) => l.includes(SPEND) && lines.indexOf(l) > lines.findIndex((x) => x.includes('60 faceless'))), false, `the spend line sits behind the offer: ${JSON.stringify(lines)}`);
    assertNoAnswers(lines, '15s');
    // $0: no image, no voice, no Veo, no render, no quota.
    assert.equal(stubs.calls.image + stubs.calls.voice + stubs.calls.veo, 0);
    assert.equal(stubs.renders.length, 0);
    assert.equal(inserts.filter((i) => i.table === schema.approvals).length, 0);
    assert.equal(preview.costUsd, 0);
    assert.equal(preview.quotaConsumed, false);
  } finally {
    stubs.restore();
    dbRestore();
  }
});
