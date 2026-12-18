/**
 * HER 10-SECOND VIDEO STILL SAYS WHAT SHE SELLS (Dec 18 — live 10s plan).
 *
 * Live 10s plan on her brief: the condense gave up —
 *   condensed_to_fit_failed ... failures=["scene 2 has 13 words but room for 12 in 4s:
 *   \"Empire Launch AI gives you 60 faceless videos a month, plus unlimited Editing.\""]
 * — and the fallback then dropped her OFFER sentence whole, so the 10s video never said
 * what she sells. Two fixes, both asserted here through the REAL planProject:
 *
 *   1. a candidate one or two words over its scene's budget gets a REPAIR that names the
 *      exact word budget (cut at least N word(s) from that scene) instead of a refusal;
 *   2. the fallback (condense gave up) reserves her OFFER like her opening and her CTA:
 *      hook + offer + CTA survive at 10s.
 *
 * All $0: pure guards, stubbed model, in-memory DB, no media call, no quota.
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
  buildCondenseRepairRequest,
  condenseScriptToFit,
  isNearBudgetOnly,
  budgetOverruns,
  spokenWordCount,
  trimOverBudgetAtClause,
} from '../condenseToFit.js';
import { splitClientSentences } from '../clientCopySentences.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

/** HER brief, verbatim from the live run (typo and all). */
const HER_BRIEF =
  'IAre you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! Save time and money, get more done without doing a lot! ' +
  'Joint today- go to EmpireLaunchAI.com';

const HOOK = 'Are you sick and tired of paying for credits to get 1 thing done?';
const OFFER_FULL = 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.';
/** Her closing line as the typo pass leaves it (what the pipeline speaks). */
const CTA = 'Join today- go to EmpireLaunchAI.com';
/** Her closing line as she typed it — the raw sentence the guards read in the unit tests. */
const CTA_RAW = 'Joint today- go to EmpireLaunchAI.com';

/** The 10s plan's three scenes after sizing: [5, 4, 3]s → 15 / 12 / 9 words of room. */
const DURATIONS_10 = [5, 4, 3];

/** THE LIVE FAILURE — 13 words in the 12-word 4s scene, one word over. */
const overBudget = (cta: string) => [
  HOOK,
  'Empire Launch AI gives you 60 faceless videos a month, plus unlimited edits.',
  cta,
];

/** What the earlier run said — the same offer in 10 words, inside the 12-word room. */
const repaired = (cta: string) => [
  HOOK,
  'Empire Launch AI gives you 60 faceless videos a month.',
  cta,
];

const OVER_BUDGET = overBudget(CTA);
const REPAIRED = repaired(CTA);
const OVER_BUDGET_RAW = overBudget(CTA_RAW);
const REPAIRED_RAW = repaired(CTA_RAW);

// ═══ 1. ONE OR TWO WORDS OVER BUDGET IS A REPAIR, NOT A REFUSAL ═════════════
test('the live 10s candidate is recognised as one word over budget, and nothing else', () => {
  const sentences = splitClientSentences(HER_BRIEF);
  const failures = [
    'scene 2 has 13 words but room for 12 in 4s: "Empire Launch AI gives you 60 faceless videos a month, plus unlimited edits."',
  ];
  assert.equal(isNearBudgetOnly(failures), true);
  assert.deepEqual(budgetOverruns(failures), [
    { scene: 2, words: 13, room: 12, over: 1, line: 'Empire Launch AI gives you 60 faceless videos a month, plus unlimited edits.' },
  ]);
  // A guard break that is NOT a near-budget overrun is never treated as one.
  assert.equal(isNearBudgetOnly(['her offer is lost: "Edits- upload your video"']), false);
  assert.equal(isNearBudgetOnly([...failures, 'scene 1 trails off on "for": "x"']), false);
  // The repair request names the exact word budget of the over-budget scene.
  const req = buildCondenseRepairRequest({
    sentences,
    lines: OVER_BUDGET_RAW,
    failures,
    durations: DURATIONS_10,
    durationSeconds: 10,
  });
  assert.ok(/Scene 2 has 13 words and its limit is 12 words \(4s\): cut at least 1 word/.test(req), req.slice(0, 900));
  assert.ok(/at most 12 words/.test(req));
});

test('condenseScriptToFit repairs the one-word overrun instead of giving up', async () => {
  const requests: string[] = [];
  const callModel = async (request: string) => {
    requests.push(request);
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    if (/FIX A REJECTED SHORT SCRIPT/.test(request)) return { script: { lines: REPAIRED_RAW } };
    return { script: { lines: OVER_BUDGET_RAW } };
  };
  const res = await condenseScriptToFit({
    sentences: splitClientSentences(HER_BRIEF),
    durations: DURATIONS_10,
    durationSeconds: 10,
    callModel,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.lines, REPAIRED_RAW);
  const repair = requests.find((r) => /FIX A REJECTED SHORT SCRIPT/.test(r));
  assert.ok(repair, 'the over-budget candidate was never sent for a repair');
  assert.ok(/Scene 2 has 13 words and its limit is 12 words \(4s\): cut at least 1 word/.test(repair!));
});

// ═══ 1b. THE MODEL REPEATS THE 13 WORDS — THE COMMA TRIM LANDS IT (Dec 18) ═══
test('a repair that keeps returning the over-budget line is bounded, then the comma trim lands it', async () => {
  const requests: string[] = [];
  const callModel = async (request: string) => {
    requests.push(request);
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    return { script: { lines: OVER_BUDGET_RAW } };
  };
  const res = await condenseScriptToFit({
    sentences: splitClientSentences(HER_BRIEF),
    durations: DURATIONS_10,
    durationSeconds: 10,
    callModel,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  // The trailing clause is cut at the comma: "…a month, plus unlimited edits." → "…a month."
  assert.deepEqual(res.lines, REPAIRED_RAW);
  assert.deepEqual(res.trimmedClauses, [{ scene: 2, removed: 'plus unlimited edits' }]);
  assert.equal(requests.filter((r) => /FIX A REJECTED SHORT SCRIPT/.test(r)).length, 2, 'write, write, then two repairs');
  // Every line fits its scene's word room: 15 / 12 / 9.
  res.lines!.forEach((l, i) => assert.ok(spokenWordCount(l) <= [15, 12, 9][i], `scene ${i + 1} over budget: ${l}`));
});

test('the comma trim never drops her number — an offer whose number sits in the trailing clause is still refused', async () => {
  const sentences = splitClientSentences(HER_BRIEF);
  // The 60 is in the trailing clause: cutting at the comma would lose it.
  const candidate = [
    HOOK,
    'Empire Launch AI gives you faceless videos a month, plus 60 unlimited edits.',
    CTA_RAW,
  ];
  const trimmed = trimOverBudgetAtClause({ lines: candidate, durations: DURATIONS_10, sentences });
  assert.equal(trimmed, null, 'a trim that drops her number must not be accepted');
  const callModel = async (request: string) => {
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    return { script: { lines: candidate } };
  };
  const res = await condenseScriptToFit({ sentences, durations: DURATIONS_10, durationSeconds: 10, callModel });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(res.failures?.some((f) => /13 words but room for 12/.test(f)), JSON.stringify(res.failures));
});

// ─── IN-MEMORY DATABASE (same fake as planBeforeRender.test.ts) ─────────────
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

// ─── STUBBED BOUNDARIES, ALL RECORDED ───────────────────────────────────────
interface Calls { planner: number; image: number; voice: number; veo: number; condense: number; repair: number }

/** The planner's plan at 10s: 3 scenes (the whole-sentence pass replaces the words). */
function herPlan10() {
  return {
    scenes: [
      { sceneNumber: 1, duration: 4, visualType: 'still', narration: 'IAre you sick and tired of paying for.', visualPrompt: 'Photoreal close-up of a laptop on a white desk in a bright clean room' },
      { sceneNumber: 2, duration: 3, visualType: 'still', narration: 'Want the look clean and bold? Go to Empirelaunchai.com.', visualPrompt: 'Photoreal macro shot of a smartphone on a light grey surface, a vertical video playing' },
      { sceneNumber: 3, duration: 3, visualType: 'still', narration: 'Save time and money.', visualPrompt: 'Photoreal wide shot of a clean white desk with a coffee cup and a phone' },
    ],
  };
}

/** The router: planner plan for everything except the condense calls. */
function stubEverything(opts: { condenseRepairs: boolean; overBudget?: string[] }) {
  const calls: Calls = { planner: 0, image: 0, voice: 0, veo: 0, condense: 0, repair: 0 };
  const engine: any = renderingEngine;
  const veo: any = veoVideoService;
  const svc: any = sceneVideoPipelineService;
  const router: any = aiRouter;
  const usage: any = usageService;
  const requests: string[] = [];
  const candidate = opts.overBudget ?? OVER_BUDGET;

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
    requests.push(request);
    if (/SHORTEN HER SCRIPT TO FIT/.test(request)) {
      calls.condense += 1;
      return { script: { lines: candidate } }; // the live 13-word candidate, every time
    }
    if (/FIX A REJECTED SHORT SCRIPT/.test(request)) {
      calls.repair += 1;
      return { script: { lines: opts.condenseRepairs ? REPAIRED : candidate } };
    }
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    calls.planner += 1;
    return herPlan10();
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
  return { calls, renders, requests, restore };
}

function herLaunch10() {
  return {
    userId: USER_ID,
    title: 'her 10 second launch',
    idea: HER_BRIEF,
    durationTarget: 10,
    voice: 'female' as const,
    tone: 'auto' as const,
    voiceId: 'shimmer' as const,
    mode: 'faceless' as const,
    conversation: [{ role: 'user' as const, content: HER_BRIEF }],
  };
}

async function planHerBrief10(condenseRepairs: boolean, overBudget?: string[]) {
  const dbRestore = installDb();
  const stubs = stubEverything({ condenseRepairs, overBudget });
  try {
    const planned = await sceneVideoPipelineService.planProject(herLaunch10());
    return { planned, stubs, dbRestore };
  } catch (err) {
    stubs.restore();
    dbRestore();
    throw err;
  }
}

const spokenLines = (preview: any) => (preview.spokenLines as Array<{ scene: number; duration: number; line: string }>).map((l) => l.line);

// ═══ 2. THROUGH planProject AT 10s: THE REPAIR LANDS AND SHE SEES THE OFFER ══
test('10s plan: the one-word overrun is repaired and the plan says her offer', { timeout: 60_000 }, async () => {
  const { planned, stubs, dbRestore } = await planHerBrief10(true);
  try {
    const { preview } = planned;
    const lines = spokenLines(preview);
    assert.deepEqual(lines, REPAIRED, `the 10s plan must speak the repaired script: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((l) => l.includes('60 faceless videos a month')), 'the video must say what she sells');
    assert.ok(stubs.calls.repair >= 1, 'the over-budget candidate was never sent for a repair');
    const repairReq = stubs.requests.find((r) => /FIX A REJECTED SHORT SCRIPT/.test(r))!;
    assert.ok(/Scene 2 has 13 words and its limit is 12 words \(4s\): cut at least 1 word/.test(repairReq), 'the repair must name the exact word budget');
    // $0: no image, no voice, no Veo, no render, no quota.
    assert.equal(stubs.calls.image + stubs.calls.voice + stubs.calls.veo, 0);
    assert.equal(stubs.renders.length, 0, 'a plan must not start the render');
    assert.equal(inserts.filter((i) => i.table === schema.approvals).length, 0, 'a plan must write no quota receipt');
    assert.equal(preview.costUsd, 0);
    assert.equal(preview.quotaConsumed, false);
  } finally {
    stubs.restore();
    dbRestore();
  }
});

// ═══ 3. THE LIVE 10s CANDIDATE — 13 WORDS AND CAPITAL "Editing" — TRIM LANDS IT ══
/** The exact line the live 10s plan produced: 13 words in the 12-word 4s scene, and
 *  the capitalised "Editing" is not in her copy (a second guard failure — which is why
 *  `isNearBudgetOnly` was false and the model repair never ran). */
const LIVE_OVER_BUDGET = [HOOK, 'Empire Launch AI gives you 60 faceless videos a month, plus unlimited Editing.', CTA];
test('10s plan: the live 13-word line with capital "Editing" — the comma trim lands it, every scene within budget, and the cut clause is announced', { timeout: 60_000 }, async () => {
  const { planned, stubs, dbRestore } = await planHerBrief10(false, LIVE_OVER_BUDGET);
  try {
    const { preview } = planned;
    const lines = spokenLines(preview);
    const joined = lines.join(' ');
    assert.deepEqual(lines, REPAIRED, `the 10s plan must speak the trimmed script: ${JSON.stringify(lines)}`);
    assert.equal(lines.length, 3, `three scenes, every one speaking: ${JSON.stringify(lines)}`);
    assert.ok(joined.includes(HOOK), `the hook is missing: ${JSON.stringify(lines)}`);
    assert.ok(joined.includes('60 faceless videos a month'), `the offer is missing — the 10s video never says what she sells: ${JSON.stringify(lines)}`);
    assert.ok(joined.includes(CTA), `her closing line is missing: ${JSON.stringify(lines)}`);
    // NOTHING OVER ITS SCENE BUDGET: the 10s plan is 15 / 12 / 9 words of room.
    preview.spokenLines.forEach((l, i) => {
      assert.ok(spokenWordCount(l.line) <= [15, 12, 9][i], `scene ${l.scene} has ${spokenWordCount(l.line)} words, over its ${[15, 12, 9][i]}-word room: "${l.line}"`);
    });
    // The condense ran, the model repair was never reachable (a second guard failed), and
    // the deterministic comma trim is what landed the script.
    assert.ok(stubs.calls.condense >= 1, 'the condense never ran');
    assert.equal(stubs.calls.repair, 0, 'the model repair cannot run while another guard fails');
    // THE CUT CLAUSE IS ANNOUNCED IN THE PREVIEW, like any shortening.
    const msg = String(preview.chatMessage);
    assert.ok(/I shortened the script to fit/.test(msg), msg);
    assert.ok(/cut the end of scene 2 at a comma: \u201cplus unlimited Editing\u201d/.test(msg), msg);
    assert.ok(/Your original wording, for comparison:/.test(msg), msg);
    assert.deepEqual((preview.condensed as any)?.trimmed, [{ scene: 2, removed: 'plus unlimited Editing' }]);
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

// ═══ 4. THE FALLBACK STILL KEEPS HER OFFER WHEN NO TRIM CAN SAVE IT ═════════
test('10s plan: when the condense cannot be rescued (no comma to cut), hook + offer + CTA all survive', { timeout: 60_000 }, async () => {
  // No comma boundary: the 13-word line cannot be trimmed, so the condense gives up.
  const noComma = [HOOK, 'Empire Launch AI gives you 60 faceless videos a month plus unlimited Editing.', CTA];
  const { planned, stubs, dbRestore } = await planHerBrief10(false, noComma);
  try {
    const { preview } = planned;
    const lines = spokenLines(preview);
    const joined = lines.join(' ');
    assert.ok(lines.length === 3, `three scenes, every one speaking: ${JSON.stringify(lines)}`);
    assert.ok(joined.includes(HOOK), `the hook is missing: ${JSON.stringify(lines)}`);
    assert.ok(joined.includes(OFFER_FULL), `the offer is missing — the 10s video never says what she sells: ${JSON.stringify(lines)}`);
    assert.ok(joined.includes(CTA), `her closing line is missing: ${JSON.stringify(lines)}`);
    assert.equal((preview.droppedLines as string[]).includes(OFFER_FULL), false, 'her offer was named as dropped');
    // The condense really did give up on this run — the fallback is what kept the offer.
    assert.ok(stubs.calls.condense >= 1, 'the condense never ran');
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
