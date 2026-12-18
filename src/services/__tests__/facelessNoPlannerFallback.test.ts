/**
 * FACELESS NEVER FALLS BACK TO THE PLANNER'S OWN LINES — at 15s, with her brief and
 * conversation:[] (owner, Dec 18).
 *
 * The 15s plan on her brief used to speak the planner's inventions
 * ("Sick of paying for five tools? Are you sick and tired of paying for." /
 * "I cancel the extras, open EmpireLaunchAI…") because the whole-sentence pass only ran
 * when the plan was already "derived" from her copy. On Faceless her copy IS the script:
 * a scene speaks one or more of her WHOLE sentences or it says nothing at all, the
 * planner's line is named as removed, and the preview names every line of hers that did
 * not fit. Zero paid calls: the planner is stubbed with the invented lines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { veoVideoService } from '../veoVideoService.js';
import { aiRouter } from '../aiRouter.js';
import { usageService, WEEKLY_FACELESS_LIMIT } from '../usageService.js';
import { narrationIsWholeSentences, splitClientSentences } from '../clientCopySentences.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

// HER BRIEF, corrected ("Join today", the stray "I" gone), with conversation: [].
const BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? ' +
  'Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! ' +
  'Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! ' +
  'Save time and money, get more done without doing a lot! ' +
  'Join today- go to EmpireLaunchAI.com';

/** The planner's own lines — the exact 15s invention the owner saw, word for word. */
const PLANNER_15S = {
  scenes: [
    { sceneNumber: 1, duration: 5, visualType: 'still', narration: 'Sick of paying for five tools? Are you sick and tired of paying for.', visualPrompt: 'A cluttered desk of subscription icons' },
    { sceneNumber: 2, duration: 5, visualType: 'still', narration: 'I cancel the extras, open EmpireLaunchAI and make the video for you.', visualPrompt: 'A clean phone showing one app' },
    { sceneNumber: 3, duration: 5, visualType: 'still', narration: 'Start today and save time and money on every video.', visualPrompt: 'A bright laptop on a white desk' },
  ],
};

// ─── in-memory drizzle fake (same behaviour as the plan-before-render harness) ──
const store = new Map<any, any[]>();
const rowsOf = (t: any): any[] => { if (!store.has(t)) store.set(t, []); return store.get(t)!; };
const isColumn = (n: any) => n && typeof n === 'object' && !n.queryChunks && typeof n.name === 'string' && n.table;
const isParam = (n: any) => n && typeof n === 'object' && !n.queryChunks && !n.table && 'value' in n;
function paramsIn(chunks: any[], out: any[] = []): any[] {
  for (const c of chunks) { if (Array.isArray(c)) paramsIn(c, out); else if (isParam(c)) out.push(c.value); }
  return out;
}
function colValue(row: any, name: string): any {
  if (name in row) return row[name];
  return row[name.replace(/_([a-z])/g, (_m, c) => c.toUpperCase())];
}
function evalPred(node: any, row: any): boolean {
  if (node == null) return true;
  const chunks = Array.isArray(node?.queryChunks) ? node.queryChunks : [node];
  const nested = chunks.filter((c: any) => c && typeof c === 'object' && Array.isArray(c.queryChunks));
  const cols = chunks.filter(isColumn);
  if (nested.length && !cols.length) {
    const text = chunks.filter((c: any) => typeof c === 'string' || c instanceof String).map(String).join('');
    const results = nested.map((n: any) => evalPred(n, row));
    return /\bor\b/i.test(text) ? results.some(Boolean) : results.every(Boolean);
  }
  const params = paramsIn(chunks);
  if (cols.length === 1 && params.length === 1) {
    const v = params[0]; const actual = colValue(row, cols[0].name);
    if (v == null) return actual == null;
    return actual === v || String(actual) === String(v);
  }
  if (cols.length === 1 && params.length > 1) return params.some((v: any) => String(colValue(row, cols[0].name)) === String(v));
  throw new Error(`fake-db: unsupported predicate (cols=${cols.length} params=${params.length})`);
}
const copy = (r: any) => ({ ...r, metadata: { ...(r.metadata || {}) } });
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
function installDb() {
  const anyDb = db as any;
  const orig = { select: anyDb.select, update: anyDb.update, insert: anyDb.insert };
  store.clear();
  anyDb.select = () => selectChain();
  anyDb.update = (t: any) => updateChain(t);
  anyDb.insert = (t: any) => {
    const chain: any = {
      values(v: any) { const list = Array.isArray(v) ? v : [v]; for (const row of list) rowsOf(t).push(copy(row)); return chain; },
      returning() { return Promise.resolve([]); },
      onConflictDoNothing() { return chain; },
      onConflictDoUpdate() { return chain; },
      then(res: any, rej: any) { return Promise.resolve([]).then(res, rej); },
    };
    return chain;
  };
  return () => { Object.assign(anyDb, orig); };
}

async function plan15(brief: string, plannerPlan: any) {
  const restore = installDb();
  const router: any = aiRouter; const engine: any = renderingEngine; const veo: any = veoVideoService; const svc: any = sceneVideoPipelineService; const usage: any = usageService;
  const orig = { route: router.route, ri: engine.renderImage, veo: veo.generateSceneVideo, quota: usage.getDailyRemaining, pp: svc.processProject };
  router.route = async () => plannerPlan;
  engine.renderImage = async () => ({ success: false });
  veo.generateSceneVideo = async () => ({ success: false });
  usage.getDailyRemaining = async () => WEEKLY_FACELESS_LIMIT;
  svc.processProject = async () => {};
  try {
    const r = await sceneVideoPipelineService.planProject({
      userId: USER_ID, title: 't', idea: brief, durationTarget: 15, voice: 'female', tone: 'auto', voiceId: 'shimmer', mode: 'faceless', conversation: [],
    } as any);
    const row = rowsOf(schema.videoProjects)[0]!;
    return { r, row };
  } finally {
    router.route = orig.route; engine.renderImage = orig.ri; veo.generateSceneVideo = orig.veo; usage.getDailyRemaining = orig.quota; svc.processProject = orig.pp;
    restore();
  }
}

// ═══ 1. 15s, her brief, conversation:[] — HER WORDS ONLY, INVENTIONS NAMED ══
test('15s faceless: the planner\'s invented lines never reach the preview; her lines and what did not fit are named', async () => {
  const { r, row } = await plan15(BRIEF, PLANNER_15S);
  const preview = r.preview;
  const herSentences = splitClientSentences(BRIEF);

  // 1. Every spoken line is one or more WHOLE sentences of hers, verbatim.
  assert.ok(preview.spokenLines.length > 0, 'the preview must show the scenes');
  for (const l of preview.spokenLines) {
    if (!l.line) continue;
    assert.equal(narrationIsWholeSentences(l.line, herSentences), true, `scene ${l.scene} is not her whole sentences: "${l.line}"`);
  }
  // 2. Not one of the planner's lines survives anywhere in the preview or the chat.
  for (const p of PLANNER_15S.scenes) {
    assert.equal(preview.spokenLines.some((l) => l.line === p.narration), false, `planner line survived: "${p.narration}"`);
    assert.equal(preview.chatMessage.includes(p.narration), false, `the chat names a line she never wrote: "${p.narration}"`);
  }
  // 3. Her closing CTA is the LAST thing said.
  const spoken = preview.spokenLines.filter((l) => l.line);
  assert.match(spoken[spoken.length - 1]!.line, /Join today/i, `last line is not her CTA: "${spoken[spoken.length - 1]!.line}"`);
  // 4. Every sentence of hers is either spoken or NAMED in the preview as not fitting.
  const accounted = new Set([...preview.spokenLines.flatMap((l) => splitClientSentences(l.line)), ...preview.droppedLines]);
  for (const s of herSentences) assert.ok(accounted.has(s), `"${s}" is neither spoken nor named as dropped`);
  assert.ok(preview.droppedLines.length > 0, 'at 15s her longer lines do not fit and must be named');
  for (const d of preview.droppedLines) assert.ok(preview.chatMessage.includes(`\u201c${d}\u201d`), `the chat must name the dropped line "${d}"`);
  // 5. The record agrees with the words: the planner's lines are named as removed.
  const meta = row.metadata.clientCopy;
  assert.ok(meta, 'the client copy record must exist');
  assert.ok((meta.removedLines || []).length > 0, 'the planner lines taken out must be named on the record');
  assert.equal(meta.notHers, undefined, 'no scene may say something that is not her copy');
  // 6. Nothing was bought.
  assert.equal(preview.costUsd, 0);
  assert.equal(preview.quotaConsumed, false);
});

// ═══ 2. NOTHING OF HERS FITS A SCENE — IT SAYS NOTHING, NAMED, NEVER THE PLANNER'S LINE ══
test('15s faceless: a scene nothing of hers fits is silent and named — the planner\'s line never stands in', async () => {
  // A long middle sentence that is NOT her offer (Dec 18: her offer is now reserved like
  // her opening and her CTA and is never dropped — so the silent-scene case is a long
  // sentence that states no offer).
  const briefWithLongMiddle =
    'Are you sick of paying for credits? ' +
    'Spending whole evenings wrestling with complicated software that never does what you actually wanted it to do again and again. ' +
    'Join today- go to EmpireLaunchAI.com';
  const { r, row } = await plan15(briefWithLongMiddle, PLANNER_15S);
  const preview = r.preview;
  const herSentences = splitClientSentences(briefWithLongMiddle);

  // Every spoken line is hers or nothing at all.
  for (const l of preview.spokenLines) {
    if (l.line) assert.equal(narrationIsWholeSentences(l.line, herSentences), true, `scene ${l.scene} says something she never wrote: "${l.line}"`);
  }
  for (const p of PLANNER_15S.scenes) {
    assert.equal(preview.spokenLines.some((l) => l.line === p.narration), false, `planner line survived: "${p.narration}"`);
  }
  // The middle scene says NOTHING, and the preview names it where it happens.
  const silent = preview.spokenLines.filter((l) => !l.line).map((l) => l.scene);
  assert.ok(silent.length > 0, `a scene nothing of hers fits must be silent, got ${JSON.stringify(preview.spokenLines)}`);
  for (const scene of silent) {
    assert.ok(preview.chatMessage.includes(`Scene ${scene}: (no words)`), `the chat must name the silent scene ${scene}`);
  }
  // Her long line is named as not fitting, never halved and never replaced.
  assert.ok(preview.droppedLines.some((d) => /wrestling with complicated software/.test(d)), `the line that did not fit must be named: ${JSON.stringify(preview.droppedLines)}`);
  assert.equal(row.metadata.approvedPlan.silentScenes.length, silent.length, 'the stored plan must name the same silent scenes');
  assert.equal(preview.costUsd, 0);
});
