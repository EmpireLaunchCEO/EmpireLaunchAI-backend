/**
 * THE ROUTE FORWARDS THE ENGINE MODE (wiring fix, Dec 18).
 *
 * `POST /api/studio/video-project` never read `req.body.mode` and never put it on
 * `projectInput`, so `createProject` resolved EVERY request to 'scene' — and the
 * Faceless strict copy pass (`mode === 'faceless'` → whole-sentence pass STRICT and
 * unconditional) never ran on the real chat path. A green suite proved the strict
 * pass existed, not that the product could reach it (rule 7).
 *
 * This fixture drives the REAL express router (real HTTP request, real route code,
 * real createProject / planProject entry) with the database captured and the paid
 * boundaries stubbed — ZERO paid APIs, no network, no DB. It asserts:
 *
 *   1. mode:'faceless' arrives on projectInput → resolves to 'faceless' → the strict
 *      whole-sentence pass runs and removes the planner's own invented line;
 *   2. mode absent arrives as 'scene' → the strict pass does NOT run (existing
 *      callers unchanged);
 *   3. an unknown mode is a readable 400 and starts nothing;
 *   4. the plan-only path (planOnly:true) carries the same mode.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { db } from '../../db/index.js';
import {
  sceneVideoPipelineService,
  resolveProjectMode,
  clientCopyPassOptions,
  type SceneScript,
} from '../sceneVideoPipelineService.js';
import { enforceWholeClientSentences } from '../clientCopySentences.js';

const USER_ID = '5e247b01-f697-495c-aec2-5d0995642efc';
const SESSION_TOKEN = 'fixture-session-token';

let server: import('node:http').Server;
let baseUrl = '';
const createInputs: any[] = [];
const planInputs: any[] = [];

const realSelect = (db as any).select;
const realInsert = (db as any).insert;
const realProcessProject = (sceneVideoPipelineService as any).processProject;
const realCreateProject = (sceneVideoPipelineService as any).createProject;
const realPlanProject = (sceneVideoPipelineService as any).planProject;

before(async () => {
  (db as any).select = () => ({
    from: () => ({
      where: () => ({
        limit: async () => [{ id: USER_ID, email: 'empirelaunchai@gmail.com', tier: 'OWNER_MASTER' }],
      }),
    }),
  });
  (db as any).insert = () => ({
    values: async () => ({}),
  });
  (sceneVideoPipelineService as any).processProject = async () => { /* no render */ };
  (sceneVideoPipelineService as any).createProject = async (input: any) => {
    createInputs.push(input);
    return 'fixture-project-id';
  };
  (sceneVideoPipelineService as any).planProject = async (input: any) => {
    planInputs.push(input);
    return {
      projectId: 'fixture-plan-id',
      status: 'awaiting-approval',
      preview: { spokenLines: [], droppedLines: [], endFlash: null },
    };
  };

  const { default: studioRoutes } = await import('../../routes/studioRoutes.js');
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/studio', studioRoutes);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  (db as any).select = realSelect;
  (db as any).insert = realInsert;
  (sceneVideoPipelineService as any).processProject = realProcessProject;
  (sceneVideoPipelineService as any).createProject = realCreateProject;
  (sceneVideoPipelineService as any).planProject = realPlanProject;
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

async function postVideoProject(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/studio/video-project`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SESSION_TOKEN}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

/** Her copy, as the pipeline reads it off her brief. */
const HER_SENTENCES = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'EmpireLaunchAi gives you 60 faceless videos a month.',
  'Join today- go to EmpireLaunchAI.com',
];

/** The planner's own plan: her opening, ONE line she never wrote, and her product line. */
const PLANNER_PLAN: SceneScript[] = [
  { sceneNumber: 1, duration: 8, visualType: 'still', narration: HER_SENTENCES[0], visualPrompt: 'a woman at a desk in a bright clean room' },
  { sceneNumber: 2, duration: 8, visualType: 'still', narration: 'Want the look clean and bold? Go to Empirelaunchai.com.', visualPrompt: 'a phone showing a dashboard' },
  { sceneNumber: 3, duration: 8, visualType: 'still', narration: HER_SENTENCES[1], visualPrompt: 'a relaxed maker with coffee' },
];

test('ROUTE: mode:"faceless" reaches projectInput and the strict whole-sentence pass runs', { timeout: 60_000 }, async () => {
  createInputs.length = 0;
  const { status, json } = await postVideoProject({
    userId: USER_ID,
    idea: 'A launch video for EmpireLaunchAI.',
    durationTarget: 30,
    mode: 'faceless',
  });
  assert.equal(status, 202, `route rejected mode:"faceless": ${JSON.stringify(json)}`);
  assert.equal(createInputs.length, 1, 'the route did not reach createProject');
  const input = createInputs[0];

  // 1. the request's mode arrived on projectInput.
  assert.equal(input.mode, 'faceless', 'req.body.mode did not reach projectInput');

  // 2. the pipeline's OWN resolution of that input is faceless, and the strict pass is
  //    what it runs — measured on the real copy pass, not on a promise.
  const mode = resolveProjectMode(input.mode);
  assert.equal(mode, 'faceless');
  assert.deepEqual(clientCopyPassOptions(mode), { strict: true });
  const out = enforceWholeClientSentences(PLANNER_PLAN, HER_SENTENCES, clientCopyPassOptions(mode));
  for (const scene of out.script) {
    assert.equal(
      String(scene.narration ?? '').includes('Want the look clean and bold'),
      false,
      `the planner's own invented line was spoken under the Faceless strict pass: ${scene.narration}`,
    );
  }
  assert.ok(
    out.removedLines.some((r) => r.narration.includes('Want the look clean and bold')),
    'the invented line was not named as removed by the strict pass',
  );
});

test('ROUTE: mode absent arrives as "scene" — the strict pass does not run', { timeout: 60_000 }, async () => {
  createInputs.length = 0;
  const { status, json } = await postVideoProject({
    userId: USER_ID,
    idea: 'A launch video for EmpireLaunchAI.',
    durationTarget: 30,
  });
  assert.equal(status, 202, `route rejected a mode-less request: ${JSON.stringify(json)}`);
  assert.equal(createInputs.length, 1, 'the route did not reach createProject');
  const input = createInputs[0];
  assert.equal(input.mode, 'scene', 'a mode-less request must stay Scene (existing callers unchanged)');

  const mode = resolveProjectMode(input.mode);
  assert.equal(mode, 'scene');
  assert.deepEqual(clientCopyPassOptions(mode), {});
  const out = enforceWholeClientSentences(PLANNER_PLAN, HER_SENTENCES, clientCopyPassOptions(mode));
  assert.ok(
    out.script.some((s) => String(s.narration ?? '').includes('Want the look clean and bold')),
    'Scene must keep its derived/triggered gate: the strict Faceless pass must not have run',
  );
});

test('ROUTE: an unknown mode is a readable 400 and starts nothing', { timeout: 60_000 }, async () => {
  createInputs.length = 0;
  const { status, json } = await postVideoProject({
    userId: USER_ID,
    idea: 'A launch video for EmpireLaunchAI.',
    durationTarget: 30,
    mode: 'twin',
  });
  assert.equal(status, 400, `expected 400 for an unknown mode, got ${status} ${JSON.stringify(json)}`);
  assert.match(String(json.error || ''), /mode/i, 'the 400 must name mode as the problem');
  assert.equal(createInputs.length, 0, 'an unknown mode must not start a project');
});

test('ROUTE: planOnly carries the same mode', { timeout: 60_000 }, async () => {
  planInputs.length = 0;
  const { status } = await postVideoProject({
    userId: USER_ID,
    idea: 'A launch video for EmpireLaunchAI.',
    durationTarget: 30,
    mode: 'faceless',
    planOnly: true,
  });
  assert.equal(status, 200, 'the plan-only request was rejected');
  assert.equal(planInputs.length, 1, 'planOnly did not reach planProject');
  assert.equal(planInputs[0].mode, 'faceless', 'planOnly lost the mode');
});
