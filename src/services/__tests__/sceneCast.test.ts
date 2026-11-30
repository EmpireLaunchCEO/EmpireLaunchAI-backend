/**
 * THE SAME PERSON IS A PICTURE — AND THE PICTURE REALLY TRAVELS (owner, Nov 30 2026).
 *
 * Her words: "once it's created, it should relay that photo so that same person is in
 * the other part that matters." Words cannot carry a face: her real 15s render drew a
 * different man in scene 3, because every scene was generated from a fresh text prompt
 * that only SAID "same character".
 *
 * What this file proves, on what the paid boundaries ACTUALLY RECEIVED — never on a
 * flag, never on source text:
 *
 *   1. the ANCHOR scene is drawn FIRST, before any other still is bought, and it is
 *      drawn with NO reference image (it IS the reference);
 *   2. its still is passed as `castReference` to scenes 2 and 3, and that path exists
 *      on disk at the moment of the call (a picture, not a sentence);
 *   3. the Veo take's FIRST FRAME (`imagePath`) is that same anchor still;
 *   4. a plan that SHOWS a person but names no cast is REFUSED before a single still
 *      is bought — zero image calls, zero Veo calls.
 *
 * The harness is the one in facelessWorkerReal.test.ts: an in-memory drizzle fake in
 * place of Postgres, and the two paid boundaries stubbed. Nothing here costs money.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

import { db, schema } from '../../db/index.js';
import { sceneVideoPipelineService, type SoraSpan } from '../sceneVideoPipelineService.js';
import { renderingEngine } from '../renderingEngine.js';
import { veoVideoService } from '../veoVideoService.js';
import { r2Storage } from '../r2StorageService.js';
import { aiRouter } from '../aiRouter.js';
import { usageService, WEEKLY_FACELESS_LIMIT } from '../usageService.js';
import { PLANNING_FAILED_CODE } from '../plannerOutcome.js';

const TMP = path.join(process.cwd(), 'temp', 'scene-cast');
fs.mkdirSync(TMP, { recursive: true });

const USER_ID = '11111111-2222-4333-8444-555555555555';
const PROJECT_ID = 'project-scene-cast';

// ─── the two real files the stubs hand back ─────────────────────────────────
const STILL = path.join(TMP, 'designed-still.png');
if (!fs.existsSync(STILL)) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', 'color=c=0x203040:size=1024x1792:rate=30', '-frames:v', '1', STILL]);
}
/** Real motion (a zoom, not a flat colour) so the take is a genuine clip to fit. */
const TAKE = path.join(TMP, 'veo-take.mp4');
if (!fs.existsSync(TAKE)) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', 'mandelbrot=size=720x1280:rate=30', '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', TAKE],
    { maxBuffer: 32 * 1024 * 1024 });
}

// ─── IN-MEMORY DATABASE (the harness's fake, unchanged in behaviour) ────────
// The service imports `db` and calls db.select()/update()/insert() at call time, so
// swapping those three methods gives the real worker a real store. Any predicate
// shape it cannot evaluate THROWS, so this can never silently mis-filter.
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

/** drizzle columns carry the SQL name (`project_id`); the rows here use the JS key
 *  (`projectId`). Resolve either, so a predicate can never silently match nothing. */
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

function installDb(seed: { project: Row; scenes: Row[]; approvals?: Row[] }) {
  const anyDb = db as any;
  const orig = { select: anyDb.select, update: anyDb.update, insert: anyDb.insert };
  store.clear();
  store.set(schema.videoProjects, [seed.project]);
  store.set(schema.videoScenes, seed.scenes);
  store.set(schema.approvals, seed.approvals ?? []);
  anyDb.select = () => selectChain();
  anyDb.update = (t: any) => updateChain(t);
  anyDb.insert = (t: any) => ({
    values(v: any) {
      const list = Array.isArray(v) ? v : [v];
      rowsOf(t).push(...list.map(copy));
      return Promise.resolve([]);
    },
  });
  return () => { Object.assign(anyDb, orig); };
}

// ─── the two paid boundaries, RECORDING what they were asked for ────────────
interface RenderCall { prompt: string; options: any; referenceExists: boolean | null }
const renders: RenderCall[] = [];
const veoCalls: any[] = [];

function stubPaidBoundaries() {
  const engine: any = renderingEngine;
  const veo: any = veoVideoService;
  const svc: any = sceneVideoPipelineService;
  const r2: any = r2Storage;

  const origRender = engine.renderImage;
  const origVeo = veo.generateSceneVideo;
  const origUpload = r2.uploadLocalFile;
  const hadOwnAvailable = Object.prototype.hasOwnProperty.call(r2, 'isAvailable');
  const origAudio = Object.prototype.hasOwnProperty.call(svc, 'generateAudio') ? svc.generateAudio : undefined;

  engine.renderImage = async (prompt: string, _userId?: string, _sourceImage?: string, options?: any) => {
    const reference = options?.castReference ? String(options.castReference) : '';
    renders.push({
      prompt: String(prompt),
      options: options ?? {},
      // MEASURED AT THE MOMENT OF THE CALL: was the picture really there to send?
      referenceExists: reference ? fs.existsSync(reference) : null,
    });
    return { success: true, imageUrl: STILL };
  };
  veo.generateSceneVideo = async (call: any) => {
    veoCalls.push(call);
    return { success: true, videoPath: TAKE, billedSeconds: 4, operationName: 'op-cast' };
  };
  // Storage is not what this file is about: a working upload (an http URL).
  Object.defineProperty(r2, 'isAvailable', { configurable: true, get: () => true });
  r2.uploadLocalFile = async (localPath: string) => ({
    url: `https://r2.example/${path.basename(localPath)}`,
    r2Key: `key-${path.basename(localPath)}`,
  });
  // No GPT-Audio call: narration is not the subject here.
  svc.generateAudio = async () => ({ localPath: path.join(TMP, 'no-audio.mp3') });

  return () => {
    engine.renderImage = origRender;
    veo.generateSceneVideo = origVeo;
    r2.uploadLocalFile = origUpload;
    if (!hadOwnAvailable) delete r2.isAvailable;
    if (origAudio) svc.generateAudio = origAudio; else delete svc.generateAudio;
  };
}

// ─── the fixture: 3 scenes, ONE person, ONE room, the anchor drawn first ────
const PERSON = 'a woman in her early thirties with short curly black hair and a mustard knit jumper';
const ROOM = 'the dark navy sofa in a dim living room, one warm lamp behind her';

const SCENE_TEXT: Record<number, string> = {
  1: 'the founder turns to the camera on the sofa, close and front-on',
  2: 'the founder leaning back on the sofa, laughing with her hands behind her head',
  3: 'the founder holding up her phone on the sofa, smiling at the screen',
};

/** The cast the PLAN wrote — exactly the shape `parseCastPlan` accepts, stored on
 *  the project the way `createProject` stores it. */
const CAST = {
  characters: [{ name: 'the founder', description: PERSON }],
  room: ROOM,
  anchorScene: 1,
  motionScene: 1,
  motionReason: 'the turn to camera is the beat that sells it',
};

function castProject() {
  const scenes = [1, 2, 3].map((n) => ({
    id: `scene-${n}`,
    projectId: PROJECT_ID,
    sceneNumber: n,
    duration: 2,
    // Scene 1 is the anchor AND the beat that moves; 2 and 3 are stills.
    visualType: n === 1 ? 'motion' : 'still',
    narration: `line ${n}`,
    visualPrompt: SCENE_TEXT[n],
    status: 'pending',
    metadata: n === 1
      ? { importantSora: true, veoWindowReady: true, soraBlock: 0, motionStartSeconds: 0, motionSeconds: 4, spanOffset: 0 }
      : {},
  }));
  const spans: SoraSpan[] = [{
    soraBlock: 0,
    sceneNumbers: [1],
    totalSeconds: 4,
    windows: [{ sceneNumber: 1, motionStartSeconds: 0, motionSeconds: 4 }],
    prompt: 'One continuous take on the sofa.',
  }];
  const project = {
    id: PROJECT_ID,
    userId: USER_ID,
    status: 'generating',
    metadata: { mode: 'faceless', voice: 'none', spans, cast: CAST },
  };
  return { project, scenes };
}

// ═══ 1. THE ANCHOR IS DRAWN FIRST, AND ITS PICTURE TRAVELS ══════════════════
test('THE ANCHOR IS DRAWN FIRST, ITS STILL IS THE REFERENCE FOR SCENES 2 AND 3, AND IT IS THE VEO FIRST FRAME', async () => {
  renders.length = 0;
  veoCalls.length = 0;
  const { project, scenes } = castProject();
  const restoreDb = installDb({ project, scenes });
  const restore = stubPaidBoundaries();
  let runError: any;
  try {
    await Promise.race([
      sceneVideoPipelineService.processProject(PROJECT_ID, USER_ID).catch((e) => { runError = e; }),
      new Promise<void>((_resolve, reject) => {
        AbortSignal.timeout(180_000).addEventListener('abort', () => reject(new Error('the worker never settled within 180s')));
      }),
    ]);
  } finally {
    restore();
    restoreDb();
  }
  const why = ` (worker said: ${runError?.message || 'nothing'})`;

  // (1) THE ANCHOR IS FIRST — before any other still is bought.
  assert.ok(renders.length >= 3, `expected the anchor + two scene stills, got ${renders.length} image calls${why}`);
  const anchor = renders[0];
  assert.match(anchor.prompt, /DEFINES them/, `the FIRST image call must be the anchor scene, got: ${anchor.prompt.slice(0, 200)}`);
  assert.ok(anchor.prompt.includes(PERSON), 'the anchor is drawn from the plan\'s description of the person');
  assert.ok(anchor.prompt.includes(ROOM), 'and from the plan\'s one room');
  assert.ok(anchor.prompt.includes('close and front-on'), 'the anchor is the anchor scene\'s own beat');
  assert.equal(anchor.options?.castReference, undefined,
    'the anchor IS the reference — it must not be sent a reference image');

  // (2) SCENES 2 AND 3 GET THE ANCHOR'S PICTURE, as a reference image.
  const referenced = renders.slice(1);
  assert.equal(referenced.length, 2, `scenes 2 and 3 must each be drawn, got ${referenced.length}${why}`);
  const reference = referenced[0].options?.castReference;
  assert.equal(typeof reference, 'string', `SCENE 2 WAS DRAWN WITHOUT THE ANCHOR PICTURE: ${JSON.stringify(referenced[0].options)}`);
  assert.ok(String(reference).length > 0);
  for (const call of referenced) {
    assert.equal(call.options?.castReference, reference, 'both scenes reference the SAME picture — one face, not two');
    assert.equal(call.referenceExists, true, `the reference picture did not exist on disk when the call was made: ${call.options?.castReference}`);
    assert.match(call.prompt, /The reference image is the approved picture of this exact person/,
      'the prompt points the model at the picture it was handed');
    assert.ok(call.prompt.includes(PERSON) && call.prompt.includes(ROOM), 'and repeats the cast and the room in words');
  }
  // ...and the two referenced scenes are scenes 2 and 3, by their own beats.
  const referencedText = referenced.map((c) => c.prompt).join(' | ');
  assert.ok(referencedText.includes('leaning back on the sofa') && referencedText.includes('holding up her phone'),
    `the referenced stills are scenes 2 and 3: ${referencedText.slice(0, 300)}`);

  // (3) THE VEO TAKE STARTS FROM THAT SAME PICTURE.
  assert.equal(veoCalls.length, 1, `expected exactly one Veo call, got ${veoCalls.length}${why}`);
  assert.match(String(veoCalls[0].sceneKey), /scene1/, 'the take is the anchor scene\'s window');
  assert.equal(veoCalls[0].imagePath, reference,
    `THE VEO FIRST FRAME IS NOT THE ANCHOR PICTURE: imagePath=${veoCalls[0].imagePath} reference=${reference}`);
});

// ═══ 2. A PLAN THAT SHOWS A PERSON BUT NAMES NO CAST IS REFUSED ═════════════
test('A PLAN THAT SHOWS A PERSON BUT NAMES NO CAST IS REFUSED — ZERO IMAGES BOUGHT', async () => {
  renders.length = 0;
  veoCalls.length = 0;
  const restoreDb = installDb({
    project: { id: 'seed-project', userId: USER_ID, status: 'completed', metadata: {} },
    scenes: [],
  });
  const route: any = (aiRouter as any).route;
  // The plan SHOWS a person in every scene, and never says who that person is.
  const planWithoutCast = {
    scenes: [1, 2, 3].map((n) => ({
      sceneNumber: n,
      duration: 4.8,
      visualType: 'still',
      visualPrompt: `a woman in a mustard jumper sitting on a navy sofa, beat ${n}`,
      narration: `line ${n} of the video`,
    })),
  };
  (aiRouter as any).route = async () => planWithoutCast;
  const hadQuota = Object.prototype.hasOwnProperty.call(usageService, 'getDailyRemaining');
  const origQuota = (usageService as any).getDailyRemaining;
  (usageService as any).getDailyRemaining = async () => WEEKLY_FACELESS_LIMIT;
  const restore = stubPaidBoundaries();

  let err: any;
  try {
    await sceneVideoPipelineService.createProject({
      userId: USER_ID,
      title: 'same person',
      idea: 'A 15 second video of the same woman on the same sofa for my candle shop.',
      durationTarget: 15,
      voice: 'female',
      tone: 'auto',
      mode: 'faceless',
    } as any);
  } catch (e) {
    err = e;
  } finally {
    restore();
    restoreDb();
    (aiRouter as any).route = route;
    if (hadQuota) (usageService as any).getDailyRemaining = origQuota;
    else delete (usageService as any).getDailyRemaining;
  }

  assert.ok(err, 'a plan that never says who the person is must be REFUSED, not rendered');
  assert.equal(err.code, PLANNING_FAILED_CODE, `got ${err?.name}: ${err?.message}`);
  assert.match(String(err.message), /who is in the video/,
    `the refusal names the real problem: ${err?.message}`);
  assert.equal(renders.length, 0,
    `ZERO STILLS MAY BE BOUGHT for a plan with no cast — got ${renders.length}: ${JSON.stringify(renders.map((r) => r.prompt.slice(0, 80)))}`);
  assert.equal(veoCalls.length, 0, 'and no motion second may be bought either');
});
