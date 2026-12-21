/**
 * FACELESS RENDERS THE LOOK SHE WAS OFFERED (owner decision, Dec 21: BUILD the graphic look).
 *
 * What she saw: the chat offered "clean tech UI + abstract gradient", she replied "You
 * pick - it's for a creation platform", and the video came out as a photoreal creator desk
 * scene. The promise lived only in a conversation turn; the planner was forced into a
 * photoreal cast and never saw the look.
 *
 * Now: the look is resolved once (her style → the look she delegated → default graphic),
 * the planner receives it as `styleSection` and a NO CAST section, the medium word list
 * knows the graphic words so the MEDIUM clause lands in every scene, and the cast refusal
 * only fires when a person is actually DRAWN in a graphic plan.
 *
 * All $0: stubbed model, in-memory DB, no media call, no quota.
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
  DEFAULT_GRAPHIC_LOOK,
  buildPlannerLookSection,
  extractOfferedLook,
  lookFamilyOf,
  resolvePlannedLook,
} from '../sceneLook.js';
import { buildPlannerCastSection, planNamesAPerson } from '../sceneCast.js';
import { applySingleFramePlan, extractVisualMedium, mediumClause, styleVerdict } from '../sceneSingleFrame.js';

const USER_ID = '11111111-2222-4333-8444-555555555555';

const HER_BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds doing that. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos. ' +
  'Start getting more done without doing and spending more! Join today- go to EmpireLaunchAI.com';
const WELDED_IDEA_30 = `${HER_BRIEF} TikTok Bottom You pick - it\u2019s for a creation platform`;

const HER_FIVE = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'You can spend hundreds doing that.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos.',
  'Start getting more done without doing and spending more!',
  'Join today- go to EmpireLaunchAI.com',
];

/** Her chat, with the assistant's look offer she delegated back to us. */
const CONVERSATION_30 = [
  { role: 'user' as const, content: HER_BRIEF },
  { role: 'assistant' as const, content: 'For the background I will use a clean tech UI + abstract gradient.' },
  { role: 'user' as const, content: 'TikTok' },
  { role: 'user' as const, content: 'Bottom' },
  { role: 'user' as const, content: 'You pick - it\u2019s for a creation platform' },
];

// ═══ 1. THE LOOK IS RESOLVED FROM HER STYLE, THE DELEGATED OFFER, OR THE DEFAULT ═══
test('the look comes from her style, else the look she delegated, else the graphic default', () => {
  assert.deepEqual(resolvePlannedLook({ style: 'stylized 2D illustration animation', conversation: CONVERSATION_30 }), {
    family: 'graphic',
    text: 'stylized 2D illustration animation',
    source: 'request',
  });
  assert.equal(resolvePlannedLook({ style: 'photoreal creator desk' }).family, 'photoreal');
  assert.deepEqual(resolvePlannedLook({ conversation: CONVERSATION_30 }), {
    family: 'graphic',
    text: 'clean tech UI + abstract gradient',
    source: 'delegated',
  });
  assert.deepEqual(resolvePlannedLook({ conversation: [] }), {
    family: 'graphic',
    text: DEFAULT_GRAPHIC_LOOK,
    source: 'default',
  });
  // A "You pick" with no look offered falls back to the default — never an invented look.
  assert.equal(
    resolvePlannedLook({
      conversation: [
        { role: 'assistant', content: 'Would you like a warm palette?' },
        { role: 'user', content: 'You pick' },
      ],
    }).source,
    'default',
  );
  // A delegated photoreal offer keeps the photoreal family (and its cast).
  const photo = resolvePlannedLook({
    conversation: [
      { role: 'assistant', content: "Let's go with a photoreal creator desk by a window." },
      { role: 'user', content: 'You choose' },
    ],
  });
  assert.equal(photo.family, 'photoreal');
  assert.equal(photo.source, 'delegated');
});

test('the offered look is read off the assistant turn, not invented', () => {
  assert.equal(extractOfferedLook('For the background I will use a clean tech UI + abstract gradient.'), 'clean tech UI + abstract gradient');
  assert.equal(extractOfferedLook("I'll go with a photoreal creator desk by a window."), 'photoreal creator desk by a window');
  assert.equal(extractOfferedLook('Would you like a warm palette?'), '');
  // A framing clause before an em dash is not part of the look (live run).
  assert.equal(
    extractOfferedLook(
      'For this one the look will be for the whole clip\u2014clean tech UI/abstract gradients, or bold meme-style patterns.',
    ),
    'clean tech UI/abstract gradients, or bold meme-style patterns',
  );
  assert.equal(lookFamilyOf('clean tech UI + abstract gradient'), 'graphic');
  assert.equal(lookFamilyOf('photoreal cinematic photograph'), 'photoreal');
  assert.equal(lookFamilyOf('bold and premium'), null);
});

// ═══ 2. THE PLANNER IS TOLD THE LOOK, AND A GRAPHIC PLAN HAS NO CAST ════════════
test('a graphic look gets the look section and NO CAST; a photoreal look keeps the cast', () => {
  const look = resolvePlannedLook({ conversation: CONVERSATION_30 });
  const section = buildPlannerLookSection(look);
  assert.ok(section.includes('clean tech UI + abstract gradient'), section);
  assert.ok(/NO person, NO room and NO cast/i.test(section), section);

  const noCast = buildPlannerCastSection(look);
  assert.ok(noCast.includes('NO CAST'), noCast);
  assert.ok(noCast.includes('NO person and NO room'), noCast);
  assert.equal(noCast.includes('THE CAST (mandatory'), false);

  const cast = buildPlannerCastSection({ family: 'photoreal' });
  assert.ok(cast.includes('THE CAST (mandatory'), cast);
  assert.ok(buildPlannerCastSection().includes('THE CAST (mandatory'), 'no look argument keeps the old cast section');
});

test('a graphic plan is not refused for a UI word; a DRAWN person still fails closed', () => {
  assert.equal(planNamesAPerson([{ visualPrompt: 'Clean tech UI panel for a creator dashboard, no people' }], { visibleOnly: true }), false);
  assert.equal(planNamesAPerson([{ visualPrompt: 'Clean tech UI panel, a customer card and a chart' }], { visibleOnly: true }), false);
  assert.equal(planNamesAPerson([{ visualPrompt: 'Clean tech UI panel, no people at all' }]), false, 'a negated mention is not a person');
  assert.equal(planNamesAPerson([{ visualPrompt: 'A woman in a cobalt-blue hoodie at a desk' }], { visibleOnly: true }), true);
  assert.equal(planNamesAPerson([{ visualPrompt: 'A woman in a cobalt-blue hoodie at a desk' }]), true);
});

// ═══ 3. THE MEDIUM WORDS KNOW THE GRAPHIC LOOK ═════════════════════════════════
test('graphic / abstract / gradient / UI words map into the illustration family and the clause lands', () => {
  const medium = extractVisualMedium(['Clean tech UI panel with abstract gradient shapes, scene 1'], 'clean tech UI + abstract gradient');
  assert.ok(medium, 'the look must be recognised as a medium');
  assert.equal(medium!.family, 'illustration');
  assert.ok(/render this exactly as clean tech UI/i.test(mediumClause(medium)), mediumClause(medium));
  assert.ok(/abstract gradient/i.test(mediumClause(medium)), mediumClause(medium));
  assert.ok(mediumClause(medium).includes('a photoreal frame is a failure'), mediumClause(medium));

  const requested = extractVisualMedium(['a panel with a progress bar'], 'clean tech UI + abstract gradient');
  assert.equal(requested?.source, 'request', 'the delegated look text is accepted as the medium');
  assert.equal(requested?.family, 'illustration');
  assert.ok(mediumClause(requested).includes('render this exactly as clean tech UI + abstract gradient'), mediumClause(requested));

  assert.equal(extractVisualMedium(['Clean tech UI gradient panel, scene 2']).family, 'illustration');
  assert.equal(extractVisualMedium(['Photoreal cinematic photograph of a laptop']).family, 'photoreal');

  // The still gate still refuses a photographic frame when the plan asked for the graphic look.
  assert.equal(styleVerdict(medium, { flatRatio: 0.02 }).verdict, 'refused');
  assert.equal(styleVerdict(medium, { flatRatio: 0.35 }).verdict, 'honoured');

  const scenes = [
    { sceneNumber: 1, visualPrompt: 'Clean tech UI panel with abstract gradient shapes, a progress bar filling' },
    { sceneNumber: 2, visualPrompt: 'Abstract gradient shapes behind a floating card' },
  ];
  const meta = applySingleFramePlan(scenes, 'clean tech UI + abstract gradient');
  assert.equal(meta.medium?.family, 'illustration');
  for (const s of scenes) {
    assert.ok(s.visualPrompt.includes('— MEDIUM (the same in every scene): render this exactly as'), s.visualPrompt);
    assert.ok(/clean tech UI/i.test(s.visualPrompt) && /abstract gradient/i.test(s.visualPrompt), s.visualPrompt);
    assert.ok(s.visualPrompt.includes('a photoreal frame is a failure'), s.visualPrompt);
  }
});

// ═══ 4. THROUGH planProject ON HER EXACT BRIEF AND CONVERSATION ═══════════════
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

/** What a planner obeying the look section returns: graphic scenes, no person, no cast. */
function graphicPlan(durations: number[]) {
  return {
    scenes: durations.map((d, i) => ({
      sceneNumber: i + 1,
      duration: d,
      visualType: 'still',
      narration: i === 0 ? 'Are you sick and tired of paying for.' : 'Start getting more done without doing and spending more!',
      visualPrompt: `Clean tech UI panel with abstract gradient shapes, moment ${i + 1}`,
    })),
  };
}

for (const [seconds, durations] of [[30, [8, 8, 6, 6, 6]], [15, [6, 5, 5]]] as Array<[number, number[]]>) {
  test(`${seconds}s on her brief and chat: the planner gets the graphic look, the plan is graphic, no person, no cast`, { timeout: 60_000 }, async () => {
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
    const plannerRequests: string[] = [];
    const calls = { planner: 0, image: 0, voice: 0, veo: 0 };
    router.route = async (req: any) => {
      const request = String(req?.request ?? '');
      if (/SHORTEN HER SCRIPT TO FIT/.test(request)) return { script: { lines: HER_FIVE } };
      if (/FIX A REJECTED SHORT SCRIPT/.test(request)) return { script: { lines: HER_FIVE } };
      if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
      calls.planner += 1;
      plannerRequests.push(request);
      return graphicPlan(durations);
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
        durationTarget: seconds,
        voice: 'female' as const,
        tone: 'auto' as const,
        voiceId: 'shimmer' as const,
        mode: 'faceless' as const,
        conversation: CONVERSATION_30,
      });

      // 1. THE PLANNER WAS TOLD THE LOOK AND THAT THERE IS NO CAST.
      const plannerText = plannerRequests.join('\n');
      assert.ok(plannerText.includes('clean tech UI + abstract gradient'), 'the planner must receive the look');
      assert.ok(/THE LOOK \(mandatory/.test(plannerText), 'the look section must be in the planner request');
      assert.ok(plannerText.includes('NO CAST'), 'a graphic plan must carry the NO CAST section');
      assert.equal(plannerText.includes('THE CAST (mandatory'), false, 'a graphic plan must not be forced into a cast');

      // 2. EVERY SCENE CARRIES THE MEDIUM CLAUSE AND NO PERSON.
      const projectRow = inserts.filter((i) => i.table === schema.videoProjects).map((i) => i.values).pop()!;
      const scenes = (projectRow.metadata.plan?.scenes ?? projectRow.script) as Array<{ visualPrompt?: string }>;
      assert.ok(scenes.length > 0, 'the plan must have scenes');
      for (const s of scenes) {
        assert.ok(String(s.visualPrompt).includes('— MEDIUM (the same in every scene): render this exactly as'), `scene must carry the graphic medium: ${s.visualPrompt}`);
        assert.ok(/clean tech UI/i.test(String(s.visualPrompt)) && /abstract gradient/i.test(String(s.visualPrompt)), `the medium is the graphic look: ${s.visualPrompt}`);
        assert.ok(String(s.visualPrompt).includes('a photoreal frame is a failure'), `the medium refuses a photoreal frame: ${s.visualPrompt}`);
        assert.equal(/\b(woman|man|person|people|cobalt|hoodie)\b/i.test(String(s.visualPrompt)), false, `no person in a graphic scene: ${s.visualPrompt}`);
      }
      assert.equal(projectRow.metadata.cast, undefined, 'a graphic plan stores no cast');
      assert.equal(projectRow.metadata.singleFrame?.medium?.family, 'illustration', 'the medium is recorded');

      // 3. THE PREVIEW NAMES THE GRAPHIC LOOK, NOT A PHOTOREAL CAST.
      const msg = String(preview.chatMessage);
      assert.ok(msg.includes('Background/look: '), `the preview must name the look: ${JSON.stringify(msg)}`);
      assert.ok(/clean tech ui/i.test(msg) && /abstract gradient/i.test(msg), `the look must be the graphic one: ${JSON.stringify(msg)}`);
      assert.equal(/photoreal/i.test(msg), false, `the preview must not promise photoreal: ${JSON.stringify(msg)}`);
      assert.equal(msg.includes('cobalt-blue hoodie'), false);

      // 4. HER WORDS, HER ORDER, HER CTA ARE UNCHANGED.
      assert.ok(msg.includes('Join today- go to EmpireLaunchAI.com'), `her CTA must stay: ${JSON.stringify(msg)}`);
      assert.ok(msg.includes('Are you sick and tired of paying for credits to get 1 thing done?'), `her hook must stay: ${JSON.stringify(msg)}`);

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
}

// ═══ 5. A PLANNER THAT IGNORES THE LOOK AND DRAWS A PERSON FAILS CLOSED ═════════
test('a graphic plan that names a person is refused at $0 (fail closed, never a silent photoreal video)', { timeout: 60_000 }, async () => {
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
  router.route = async (req: any) => {
    const request = String(req?.request ?? '');
    if (/SHORTEN HER SCRIPT TO FIT/.test(request)) return { script: { lines: HER_FIVE } };
    if (/FIX A REJECTED SHORT SCRIPT/.test(request)) return { script: { lines: HER_FIVE } };
    if (/JUDGE A SHORTENED SCRIPT/.test(request)) return { script: { verdict: 'ok' } };
    return {
      scenes: [6, 5, 5].map((d, i) => ({
        sceneNumber: i + 1,
        duration: d,
        visualType: 'still',
        narration: HER_FIVE[i] ?? HER_FIVE[0],
        visualPrompt: `A woman in a cobalt-blue hoodie at a desk, scene ${i + 1}`,
      })),
    };
  };
  engine.renderImage = async () => ({ success: false, error: 'no image may be bought in this test' });
  veo.generateSceneVideo = async () => ({ success: false, error: 'no Veo second may be bought in this test' });
  svc.generateAudio = async () => ({ localPath: '/nonexistent/never.mp3' });
  usage.getDailyRemaining = async () => WEEKLY_FACELESS_LIMIT;
  svc.processProject = async () => {};

  try {
    let thrown: any = null;
    try {
      await sceneVideoPipelineService.planProject({
        userId: USER_ID,
        title: WELDED_IDEA_30.slice(0, 80),
        idea: WELDED_IDEA_30,
        durationTarget: 15,
        voice: 'female' as const,
        tone: 'auto' as const,
        voiceId: 'shimmer' as const,
        mode: 'faceless' as const,
        conversation: CONVERSATION_30,
      });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, 'a person in a graphic plan must fail closed, never render silently');
    assert.equal(thrown.code, 'PLANNING_FAILED');
    const projectRow = inserts.filter((i) => i.table === schema.videoProjects).map((i) => i.values).pop()!;
    assert.equal(projectRow.metadata.planner?.reason, 'planner-cast-missing', `a person in a graphic plan must fail closed: ${JSON.stringify(projectRow.metadata.planner)}`);
    assert.equal(projectRow.metadata.cast, undefined);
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
