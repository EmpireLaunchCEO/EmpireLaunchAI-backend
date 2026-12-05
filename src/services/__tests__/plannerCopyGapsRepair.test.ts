/**
 * THE OWNER'S 15s FACELESS RUN THAT SAID "3 of 3" (project ddbb8c27, 2026-12-05).
 *
 * What the row stored: every scene planned (plannerScenes 3 of 3), and the
 * refusal reason was "scenes 1, 2 came back with nothing to say". Both facts are
 * true at once, because the scene's line was deleted AFTER planning: her brief
 * was her own ad copy, the planner spoke her sentences as the narration, and
 * every one of those sentences is also a relayed component — so the defect-2
 * splice sanitiser treated each line as a glued fragment and removed it whole.
 * The copy-gap gate then refused a plan that had planned every scene it needed,
 * and the client was told the shot list "covered 3 of 3 scenes".
 *
 * Two things are asserted here, both on the real strings from that run:
 *   1. the repair — a scene never loses its ONLY line to the splice pass;
 *   2. the message — "covered X of Y" is emitted only when Y > X, so the
 *      contradiction cannot be printed again.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeComponentSpliceFromNarration, sanitizePlanComponentSplices } from '../plannerFidelity.js';
import { plannerFailureNotice, plannerShortfall, type PlannerOutcome } from '../plannerOutcome.js';
import { planScenesMissingCopy, type SceneScript } from '../sceneVideoPipelineService.js';

/** The components the pipeline inventoried from her brief (verbatim from the row). */
const HER_COMPONENTS = [
  'IAre you sick and tired of paying for.',
  'Go to Empirelaunchai.com.',
  'IAre you sick and tired of paying for credits to get 1 thing done?',
  'Spending hundreds to accomplish tasks.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'I no longer waste hours doing it all myself!',
  'I pay a low monthly fee, type in what I want and the video is made.',
  'Edits- I upload my video and it cuts the gaps and pauses!',
  "I'm all about saving time and money.",
  'Joint today- go to EmpireLaunchAI.com I want someone shown on their phone smiling, and then setting it down to watch tv.',
  'Proves the point it takes little time to get a lot done Livingroom No caption',
];

/** A 15s Faceless plan: 3 scenes, each speaking one of her sentences. */
function herPlan(): SceneScript[] {
  return [
    { sceneNumber: 1, duration: 5, narration: 'Spending hundreds to accomplish tasks.', visualPrompt: 'Photoreal cinematic photograph of the creator on the charcoal sofa' },
    { sceneNumber: 2, duration: 5, narration: 'I no longer waste hours doing it all myself!', visualPrompt: 'Photoreal cinematic video shot of the creator uploading a clip' },
    { sceneNumber: 3, duration: 5, narration: 'Joint today- go to EmpireLaunchAI.com', visualPrompt: 'Photoreal cinematic photograph of the creator setting the phone down' },
  ] as SceneScript[];
}

test('repair: her own spoken lines survive the splice pass — no scene is emptied', () => {
  const plan = herPlan();
  const out = sanitizePlanComponentSplices(plan, { phrases: HER_COMPONENTS, protect: [] });

  // Her three sentences come back exactly as she wrote them: this pass un-glues a
  // fragment from a sentence, and there is no host sentence here to un-glue from.
  assert.deepEqual(out.script.map((s) => s.narration), herPlan().map((s) => s.narration));
  // The repair is named for the trace, scene by scene.
  assert.deepEqual(out.keptScenes, [1, 2, 3]);
  // And the copy-gap gate that refused her video now sees nothing missing.
  const gaps = planScenesMissingCopy(out.script, { requireNarration: true });
  assert.deepEqual(gaps.missingNarration, []);
  assert.deepEqual(gaps.missingVisual, []);
});

test('repair is narrow: a fragment glued into a real sentence is still removed', () => {
  // The defect-2 case the sanitiser exists for — something is left, so it tidies.
  const glued = "That's the payoff — real results, right in front of you. 50 designs a month.";
  const out = sanitizeComponentSpliceFromNarration(glued, { phrases: ['50 designs a month'], protect: [] });
  assert.equal(out.text, "That's the payoff — real results, right in front of you.");
  assert.equal(out.keptWholeLine, undefined);
});

/** The outcome exactly as the failing run stored it. */
function herFailingOutcome(): PlannerOutcome {
  return {
    source: 'planner',
    planned: false,
    reason: 'planner-copy-gaps',
    detail: 'scenes 1, 2 came back with nothing to say — nothing was filled in to cover the gap',
    attempts: 1,
    plannerScenes: 3,
    templateScenes: 0,
    copyGapScenes: 2,
    replanDiscarded: false,
    at: '2026-12-05T23:06:35.397Z',
  };
}

test('the message can never say "3 of 3": a complete plan with empty copy is not a short shot list', () => {
  const notice = plannerFailureNotice(herFailingOutcome());
  assert.doesNotMatch(notice.message, /3 of 3/);
  assert.doesNotMatch(notice.message, /came back short/, 'nothing was short — the plan covered every scene');
  assert.match(notice.message, /2 of the 3 came back empty/, 'the real cause is named with real numbers');
  assert.match(notice.message, /We didn't make this video\./);
  assert.equal(plannerShortfall(herFailingOutcome()).missing, 0);
});

test('a shortfall is a subtraction: an incomplete plan still says how short it was', () => {
  const short: PlannerOutcome = {
    source: 'planner',
    planned: false,
    reason: 'planner-incomplete-plan',
    detail: 'plan covered 3 of 5 scenes — 2 came back with no planned scene',
    attempts: 1,
    plannerScenes: 3,
    templateScenes: 2,
    replanDiscarded: false,
    at: '2026-12-05T23:06:35.397Z',
  };
  const notice = plannerFailureNotice(short);
  assert.match(notice.message, /it covered 3 of 5 scenes/);
});

test('the old contradictory shape is guarded even if a reason is mislabelled', () => {
  // plannerScenes === the whole plan, but the reason still says "incomplete".
  const mislabelled: PlannerOutcome = { ...herFailingOutcome(), reason: 'planner-incomplete-plan' };
  const notice = plannerFailureNotice(mislabelled);
  assert.doesNotMatch(notice.message, /3 of 3/);
  assert.doesNotMatch(notice.message, /came back short/);
});
