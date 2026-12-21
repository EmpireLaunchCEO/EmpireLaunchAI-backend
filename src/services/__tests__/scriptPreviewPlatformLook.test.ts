/**
 * AFTER THE SCRIPT, WHAT THE VIDEO WILL ACTUALLY USE (owner, Dec 21).
 *
 * The preview chat turn listed the scenes and nothing about where the video is for or
 * what it will look like — and the chat had promised "clean tech UI + abstract gradient"
 * while the plan's own visualPrompt was a photoreal creator desk scene. So:
 *   (1) the platform she typed in her own chat reply ("TikTok") is stored in
 *       metadata.platforms (generic words like Reels / Shorts are not a platform);
 *   (2) the preview chat turn names that platform and the look READ OFF THE PLAN'S OWN
 *       SCENES, right after the scene list — never the chat's promise.
 *
 * Her exact brief and conversation, through the real planProject. All $0: stubbed
 * model, in-memory DB, no media call, no quota.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService, platformsFromUserTurns } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { veoVideoService } from '../veoVideoService.js';
import { aiRouter } from '../aiRouter.js';
import { usageService, WEEKLY_FACELESS_LIMIT } from '../usageService.js';
import { plannedLookFromScenes, previewChatMessage } from '../scriptPreview.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

const HER_BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds doing that. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos. ' +
  'Start getting more done without doing and spending more! Join today- go to EmpireLaunchAI.com';
const WELDED_IDEA_30 = `${HER_BRIEF} TikTok Bottom You pick - it\u2019s for a creation platform`;

const HOOK = 'Are you sick and tired of paying for credits to get 1 thing done?';
const SPEND = 'You can spend hundreds doing that.';
const OFFER = 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos.';
const CLOSE = 'Start getting more done without doing and spending more!';
const CTA = 'Join today- go to EmpireLaunchAI.com';
const HER_FIVE = [HOOK, SPEND, OFFER, CLOSE, CTA];

/** Her chat answers, plus the assistant's promise that must NEVER be what the preview names. */
const CONVERSATION_30 = [
  { role: 'user' as const, content: HER_BRIEF },
  { role: 'assistant' as const, content: 'For the background I will use a clean tech UI + abstract gradient.' },
  { role: 'user' as const, content: 'TikTok' },
  { role: 'user' as const, content: 'Bottom' },
  { role: 'user' as const, content: 'You pick - it\u2019s for a creation platform' },
];

/** The plan's own scene prompt — what will actually render (not the chat's promise). */
const PLAN_LOOK = 'Photoreal shot of a laptop on a clean desk, scene 1';

// ═══ 1. THE PLATFORM COMES FROM HER OWN TURNS, NEVER GENERIC FORMAT WORDS ═════
test('the platform is read off her user turns; Reels and Shorts are not a platform', () => {
  assert.deepEqual(platformsFromUserTurns(CONVERSATION_30), ['TikTok']);
  assert.deepEqual(
    platformsFromUserTurns([
      { role: 'assistant', content: 'Shall I post it to Instagram?' },
      { role: 'user', content: 'post it on Instagram Reels and YouTube Shorts' },
    ]),
    ['Instagram', 'YouTube'],
  );
  assert.deepEqual(
    platformsFromUserTurns([{ role: 'user', content: 'make it a reel' }, { role: 'user', content: 'shorts please' }]),
    [],
  );
  assert.deepEqual(platformsFromUserTurns([]), []);
  assert.deepEqual(platformsFromUserTurns(undefined), []);
});

// ═══ 2. THE BLOCK SITS AFTER THE SCENE LIST ═══════════════════════════════════
test('the chat turn names the platform and the look after the scenes, and omits what the plan does not carry', () => {
  const spoken = HER_FIVE.map((line, i) => ({ scene: i + 1, duration: 6, line }));
  const msg = previewChatMessage({
    durationSeconds: 30,
    spokenLines: spoken,
    droppedLines: [],
    endFlash: { text: 'EmpireLaunchAI.com' },
    platforms: ['TikTok'],
    look: PLAN_LOOK,
  });
  const lastSceneAt = msg.indexOf(`Scene 5: \u201c${CTA}\u201d`);
  const platformAt = msg.indexOf('Platform: TikTok');
  const lookAt = msg.indexOf(`Background/look: ${PLAN_LOOK}`);
  const buttonAt = msg.indexOf('Press the green');
  assert.ok(lastSceneAt >= 0 && platformAt > lastSceneAt, `Platform must come after the scene list: ${JSON.stringify(msg)}`);
  assert.ok(lookAt > lastSceneAt, `Background/look must come after the scene list: ${JSON.stringify(msg)}`);
  assert.ok(buttonAt > platformAt && buttonAt > lookAt, 'the block sits above the green button');

  // Nothing the plan does not carry is claimed.
  const bare = previewChatMessage({ durationSeconds: 30, spokenLines: spoken, droppedLines: [], endFlash: null });
  assert.equal(/Platform:|Background\/look:/.test(bare), false, `no block when there is nothing to name: ${JSON.stringify(bare)}`);
  const platformOnly = previewChatMessage({ durationSeconds: 30, spokenLines: spoken, droppedLines: [], endFlash: null, platforms: ['TikTok'] });
  assert.ok(platformOnly.includes('Platform: TikTok'));
  assert.equal(/Background\/look:/.test(platformOnly), false);
});

test('the look is read off the plan scenes, one readable line', () => {
  assert.equal(plannedLookFromScenes([{ sceneNumber: 1, visualPrompt: `  ${PLAN_LOOK}  ` }]), PLAN_LOOK);
  assert.equal(plannedLookFromScenes([{ sceneNumber: 1, visualPrompt: '' }, { sceneNumber: 2, visualPrompt: 'A desk at dawn' }]), 'A desk at dawn');
  assert.equal(plannedLookFromScenes([]), null);
  const long = 'Photoreal creator desk scene, ' + 'warm lamp light and a laptop with a glowing screen '.repeat(8);
  const short = plannedLookFromScenes([{ sceneNumber: 1, visualPrompt: long }])!;
  assert.ok(short.length <= 201, `look must be short: ${short.length}`);
  assert.ok(short.endsWith('\u2026'), 'a cut look is marked with an ellipsis');
  assert.ok(long.startsWith(short.slice(0, -1)), 'the look is the plan prompt itself, never a rewrite');
});

// ═══ 3. THROUGH planProject ON HER EXACT BRIEF AND CONVERSATION ═══════════════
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

/** The planner's plan: the same 5 scenes the live 30s run planned. */
function herPlan(durations: number[]) {
  return {
    scenes: durations.map((d, i) => ({
      sceneNumber: i + 1,
      duration: d,
      visualType: 'still',
      narration: i === 0 ? 'Are you sick and tired of paying for.' : 'Want the look clean and bold? Go to Empirelaunchai.com.',
      visualPrompt: `Clean tech UI panel with a rising chart, scene ${i + 1}`,
    })),
  };
}

test('30s on her brief: metadata.platforms stores TikTok and the preview names TikTok + the plan look, not the chat promise', { timeout: 60_000 }, async () => {
  const anyDb = db as any;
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
  const dbRestore = installDb();
  const calls = { planner: 0, image: 0, voice: 0, veo: 0 };
  router.route = async (req: any) => {
    const request = String(req?.request ?? '');
    if (/SHORTEN HER SCRIPT TO FIT/.test(request)) return { script: { lines: HER_FIVE } };
    if (/FIX A REJECTED SHORT SCRIPT/.test(request)) return { script: { lines: HER_FIVE } };
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    calls.planner += 1;
    return herPlan([8, 8, 6, 6, 6]);
  };
  engine.renderImage = async () => { calls.image += 1; return { success: false, error: 'no image may be bought in this test' }; };
  veo.generateSceneVideo = async () => { calls.veo += 1; return { success: false, error: 'no Veo second may be bought in this test' }; };
  svc.generateAudio = async () => { calls.voice += 1; return { localPath: '/nonexistent/never.mp3' }; };
  usage.getDailyRemaining = async () => WEEKLY_FACELESS_LIMIT;
  svc.processProject = async () => {};

  try {
    const { preview } = await sceneVideoPipelineService.planProject({
      userId: USER_ID,
      title: WELDED_IDEA_30.slice(0, 80),
      idea: WELDED_IDEA_30,
      durationTarget: 30,
      voice: 'female' as const,
      tone: 'auto' as const,
      voiceId: 'shimmer' as const,
      mode: 'faceless' as const,
      conversation: CONVERSATION_30,
    });

    // 1. THE PLATFORM FROM HER CHAT ANSWER REACHES THE ROW.
    const projectRow = inserts.filter((i) => i.table === schema.videoProjects).map((i) => i.values).pop()!;
    assert.deepEqual(projectRow.metadata.platforms, ['TikTok'], `her "TikTok" answer must be stored: ${JSON.stringify(projectRow.metadata.platforms)}`);

    // 2. THE PREVIEW NAMES IT AND THE PLAN'S OWN LOOK, AFTER THE SCENES.
    const msg = String(preview.chatMessage);
    assert.ok(msg.includes('Platform: TikTok'), `the preview must name her platform: ${JSON.stringify(msg)}`);
    const storedScenes = (projectRow.metadata.plan?.scenes ?? projectRow.script) as Array<{ sceneNumber?: number; visualPrompt?: string | null }>;
    const expectedLook = plannedLookFromScenes(storedScenes)!;
    assert.ok(msg.includes(`Background/look: ${expectedLook}`), `the preview must name the plan's own look: ${JSON.stringify(msg)}`);
    assert.equal(msg.includes('For the background I will use'), false, `the chat's sentence must never be printed as the look: ${JSON.stringify(msg)}`);
    assert.ok(msg.includes('Background/look: Clean tech UI'), `the look line must be the plan's own first prompt: ${JSON.stringify(msg)}`);
    assert.equal(/cobalt|creator desk/i.test(msg), false, `no photoreal cast may be previewed: ${JSON.stringify(msg)}`);
    const lastSceneAt = Math.max(...HER_FIVE.map((l) => msg.indexOf(`\u201c${l}\u201d`)));
    assert.ok(msg.indexOf('Platform: TikTok') > lastSceneAt, 'the block must come after the scene list');
    assert.ok(msg.indexOf('Background/look: ') > lastSceneAt, 'the block must come after the scene list');

    // $0: no image, no voice, no Veo, no render, no quota.
    assert.equal(calls.image + calls.voice + calls.veo, 0);
    assert.equal(preview.costUsd, 0);
    assert.equal(preview.quotaConsumed, false);
  } finally {
    router.route = orig.route;
    engine.renderImage = orig.renderImage;
    veo.generateSceneVideo = orig.generateSceneVideo;
    if (orig.generateAudio) svc.generateAudio = orig.generateAudio; else delete svc.generateAudio;
    usage.getDailyRemaining = orig.quota;
    svc.processProject = orig.processProject;
    dbRestore();
  }
});
