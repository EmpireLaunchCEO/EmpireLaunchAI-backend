/**
 * THE OWNER'S 30s RUN THAT SPOKE THE PLANNER'S WORDS (project 2fc964d9, 2026-12-11).
 *
 * Four defects, all in that row's own `metadata`:
 *
 *   A. Her chat ANSWERS became ad copy. `metadata.clientCopy.sentences` carried her 8
 *      brief sentences PLUS "The second one" and "Black is fine" — answers to questions
 *      WE asked — and `metadata.components` carried "tiktok" as well.
 *   B. That residue defeated the closing-CTA reservation. `closingCtaIndex` only
 *      recognised her LAST sentence as the CTA, and the last two were answers, so no
 *      CTA was found and "Joint today- go to EmpireLaunchAI.com" was DROPPED.
 *   C. The planner's own lines survived into scenes 2 and 3 while the record claimed
 *      only her sentences were spoken:
 *        #2 "Want the look clean and bold? Go to Empirelaunchai.com."
 *        #3 "If you're comparing options, pick The IAre you sick and tired of paying for."
 *        #4 "Edits- upload your video and it cuts the gaps and pauses! Save time and money."
 *   D. A stray "I" welded to her first sentence — "IAre you sick…" — which must never
 *      be spoken.
 *
 * Every string below is copied from that row. The guarantees asserted:
 *   1. her copy list is her whole sentences only — no answers, no stray "I";
 *   2. her closing CTA is found (and reserved) even with answers at the end of the list;
 *   3. a scene speaks one of her WHOLE sentences or nothing at all — the planner never
 *      supplies narration on the Faceless path, and what it would have said is named;
 *   4. the record matches the script: every non-empty line is hers, and every sentence
 *      of hers is either spoken or named as dropped.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildComponentInventory, clientCopySentencesFor, type SceneScript } from '../sceneVideoPipelineService.js';
import {
  closingCtaIndex,
  enforceWholeClientSentences,
  isClientAnswerInstruction,
  narrationIsWholeSentences,
  splitClientSentences,
  stripWeldPrefix,
} from '../clientCopySentences.js';

/** Her brief, verbatim from that row's first user turn (typo and all). */
const HER_BRIEF_30 =
  'IAre you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! Save time and money, get more done without doing a lot! ' +
  'Joint today- go to EmpireLaunchAI.com';

/** The rest of her chat, exactly as that row stored it — three answers and a caption rule. */
const HER_CONVERSATION_30 = [
  { role: 'assistant' as const, content: 'What niche should we dominate? Describe the vibe — backgrounds, motion graphics, overlays, text styles. I\'ll pull trending footage and build the visuals around your preferences.' },
  { role: 'user' as const, content: HER_BRIEF_30 },
  { role: 'assistant' as const, content: 'What visual vibe should we lock in for the backgrounds and graphics: dark-mode SaaS (black/charcoal with neon accents) or bright clean SaaS (white/light gray with bold color blocks)?' },
  { role: 'user' as const, content: 'The second one' },
  { role: 'assistant' as const, content: 'Locked: bright clean SaaS (white/light gray + bold color blocks). One quick thing—what platform is this for (TikTok, Instagram Reels, YouTube Shorts, or website) so I set the correct aspect ratio?' },
  { role: 'user' as const, content: 'TikTok' },
  { role: 'assistant' as const, content: 'One quick lock-in: where should the on-screen text sit for the whole video—TOP, BOTTOM, or SPREAD DOWN the frame?' },
  { role: 'user' as const, content: 'No captions, except for at the end showing EmpireLaunchAi.com at the bottom' },
  { role: 'assistant' as const, content: 'Locked: no captions except the final end card with “EmpireLaunchAi.com” at the bottom. One quick question: do you want the end-card URL styled as plain black text, or in your brand colors (if so, tell me the hex codes)?' },
  { role: 'user' as const, content: 'Black is fine' },
  { role: 'assistant' as const, content: 'Locked: end-card URL will be plain black text at the bottom. One last thing to lock the visuals: do you want the video to show any on-screen UI mockups of EmpireLaunchAI (dashboard/editor-style screens), or keep it purely abstract motion graphics + icons?' },
  { role: 'assistant' as const, content: 'Locked: purely abstract motion graphics + icons (no UI mockups). Press Launch Project to generate your video.' },
];

/** `metadata.components` exactly as that row stored it. */
const STORED_COMPONENTS_30 = [
  'tiktok',
  'IAre you sick and tired of paying for credits to get 1 thing done?',
  'Spending hundreds to accomplish tasks.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Stop wasting hours doing it all!',
  'Pay a low monthly fee, type in what I want and the video is made.',
  'Edits- upload your video and it cuts the gaps and pauses!',
  'Save time and money, get more done without doing a lot!',
  'Joint today- go to EmpireLaunchAI.com',
  'The second one',
  'Black is fine',
];

/** `metadata.plan.scenes` exactly as that row stored it — the five lines it would speak. */
function herStoredPlan30(): SceneScript[] {
  return [
    { sceneNumber: 1, duration: 8, visualType: 'still', narration: 'IAre you sick and tired of paying for credits to get 1 thing done?', visualPrompt: 'Photoreal cinematic photograph of a woman at a desk in a bright clean room' },
    { sceneNumber: 2, duration: 8, visualType: 'still', narration: 'Want the look clean and bold? Go to Empirelaunchai.com.', visualPrompt: 'Photoreal cinematic photograph of a phone showing a dashboard' },
    { sceneNumber: 3, duration: 6, visualType: 'still', narration: 'If you’re comparing options, pick The IAre you sick and tired of paying for.', visualPrompt: 'Photoreal cinematic photograph of a person comparing laptops' },
    { sceneNumber: 4, duration: 6, visualType: 'still', narration: 'Edits- upload your video and it cuts the gaps and pauses! Save time and money.', visualPrompt: 'Photoreal cinematic photograph of a video editor on a laptop' },
    { sceneNumber: 5, duration: 6, visualType: 'still', narration: 'Save time and money, get more done without doing a lot!', visualPrompt: 'Photoreal cinematic photograph of a relaxed maker with coffee' },
  ] as SceneScript[];
}

/** Her copy as the pipeline now reads it. */
const HER_SENTENCES_30 = clientCopySentencesFor({ cleanBrief: HER_BRIEF_30, conversation: HER_CONVERSATION_30 });

/** Her eight sentences, whole, in her order — and the stray "I" gone. */
const HER_EIGHT = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'Spending hundreds to accomplish tasks.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Stop wasting hours doing it all!',
  'Pay a low monthly fee, type in what I want and the video is made.',
  'Edits- upload your video and it cuts the gaps and pauses!',
  'Save time and money, get more done without doing a lot!',
  'Joint today- go to EmpireLaunchAI.com',
];

const CLOSING_CTA_30 = 'Joint today- go to EmpireLaunchAI.com';

test('DEFECT A — an answer to our question is an instruction, never copy', () => {
  assert.deepEqual(HER_SENTENCES_30, HER_EIGHT);
  for (const answer of ['The second one', 'Black is fine', 'TikTok']) {
    assert.equal(isClientAnswerInstruction(answer), true, `"${answer}" is an answer, not copy`);
    assert.equal(HER_SENTENCES_30.some((s) => s.toLowerCase() === answer.toLowerCase()), false, `"${answer}" must not be spoken`);
  }
  // ...and a sentence of hers is never mistaken for one.
  for (const sentence of HER_EIGHT) {
    assert.equal(isClientAnswerInstruction(sentence), false, `"${sentence}" is her copy`);
  }
  // "tiktok" never becomes a spoken component of her copy either.
  assert.equal(HER_SENTENCES_30.some((s) => /^tiktok$/i.test(s)), false);
});

test('DEFECT D — a stray "I" welded to her first word is stripped before it is spoken', () => {
  assert.equal(stripWeldPrefix('IAre you sick and tired of paying for credits?'), 'Are you sick and tired of paying for credits?');
  // A real "I" is hers and is never touched.
  assert.equal(stripWeldPrefix('I want to get more done.'), 'I want to get more done.');
  assert.equal(HER_SENTENCES_30[0], 'Are you sick and tired of paying for credits to get 1 thing done?');
  // No line anywhere in her copy starts with the weld.
  for (const sentence of HER_SENTENCES_30) assert.equal(/^I[A-Z]/.test(sentence), false, sentence);
  // The planner is never handed the welded form as a component either.
  const inventory = buildComponentInventory({
    components: STORED_COMPONENTS_30,
    cleanBrief: HER_BRIEF_30,
    conversation: HER_CONVERSATION_30,
  });
  assert.equal(inventory.some((c) => /^IAre/.test(c)), false, 'the welded "IAre…" must not reach the planner');
  assert.ok(inventory.includes('Are you sick and tired of paying for credits to get 1 thing done?'));
});

test('DEFECT B — her closing CTA is found even when answers sit at the end of her copy', () => {
  // The list the run actually stored: her eight sentences, then two answers.
  const storedList = [...HER_EIGHT, 'The second one', 'Black is fine'];
  assert.equal(closingCtaIndex(storedList), storedList.length - 1 - 2, 'the CTA is her closing line, not the answers after it');
  assert.equal(storedList[closingCtaIndex(storedList) as number], CLOSING_CTA_30);
  // Junk it cannot classify as copy still does not defeat the reservation.
  assert.equal(closingCtaIndex([...HER_EIGHT, 'hmm']), HER_EIGHT.length - 1);
  // A sentence that IS her copy after the CTA still defeats it — her words are never reordered.
  assert.equal(closingCtaIndex([CLOSING_CTA_30, 'Stop wasting hours doing it all!']), undefined);
});

test('DEFECT C — a scene speaks one of her whole sentences or nothing, never the planner’s copy', () => {
  const plan = herStoredPlan30();
  const out = enforceWholeClientSentences(plan, HER_SENTENCES_30, { strict: true });

  assert.equal(out.triggered, true);
  // Nothing the planner wrote is spoken anywhere in the script.
  const spokenText = out.script.map((s) => String(s.narration ?? '')).join(' \n ');
  for (const invented of [
    'Want the look clean and bold',
    'If you’re comparing options',
    'If you\'re comparing options',
    'pick The',
  ]) {
    assert.equal(spokenText.includes(invented), false, `the planner's own line survived: "${invented}"`);
  }
  // Every line that IS spoken is one or more of her whole sentences.
  for (const scene of out.script) {
    assert.equal(
      narrationIsWholeSentences(scene.narration, HER_SENTENCES_30),
      true,
      `scene ${scene.sceneNumber} speaks something that is not hers: ${JSON.stringify(scene.narration)}`,
    );
    for (const line of splitClientSentences(scene.narration)) {
      assert.ok(HER_EIGHT.includes(line), `scene ${scene.sceneNumber} says "${line}", which she never wrote`);
    }
  }
  // What it took out is NAMED, scene by scene — not silently dropped.
  const removed = out.removedLines.map((r) => r.scene);
  assert.deepEqual(removed.sort((a, b) => a - b), [2, 3, 4]);
  assert.equal(out.removedLines.find((r) => r.scene === 2)!.narration, 'Want the look clean and bold? Go to Empirelaunchai.com.');
  assert.equal(out.removedLines.find((r) => r.scene === 3)!.narration, 'If you’re comparing options, pick The IAre you sick and tired of paying for.');
  assert.deepEqual(out.silentScenes, [], 'her copy fills every scene at 34 seconds, so no scene goes silent');
});

test('her closing CTA is spoken, last, and the record matches the script', () => {
  const out = enforceWholeClientSentences(herStoredPlan30(), HER_SENTENCES_30, { strict: true });

  // Her opening leads scene 1 and her site closes the video.
  assert.equal(splitClientSentences(out.script[0]!.narration)[0], HER_EIGHT[0]);
  const lastSceneLines = splitClientSentences(out.script[out.script.length - 1]!.narration);
  assert.equal(lastSceneLines[lastSceneLines.length - 1], CLOSING_CTA_30, 'her closing line always survives');
  assert.equal(out.reserved.cta, CLOSING_CTA_30);
  assert.equal(out.dropped.includes(CLOSING_CTA_30), false, 'her site line was dropped');
  assert.equal(out.dropped.includes(HER_EIGHT[0]!), false, 'her opening was dropped');
  // Her order is never broken.
  const order = out.spoken.map((s) => HER_EIGHT.indexOf(s));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // Nothing vanished and nothing was invented: every sentence of hers is spoken or dropped, once.
  assert.deepEqual([...out.spoken, ...out.dropped].sort(), [...HER_EIGHT].sort());
  // 34 seconds of scenes hold all eight whole sentences — so nothing is lost at all.
  assert.equal(out.spoken.length, HER_EIGHT.length);
  assert.deepEqual(out.dropped, []);
  // The record reads back off the script: every spoken sentence really is in it.
  for (const sentence of out.spoken) {
    assert.ok(
      out.script.some((sc) => splitClientSentences(sc.narration).includes(sentence)),
      `the record claims "${sentence}" is spoken but no scene says it`,
    );
  }
});

test('a scene with nothing of hers to say says nothing — it never keeps the planner’s line', () => {
  // Two two-second scenes cannot hold one of her whole sentences, and no sentence of
  // hers is left over to rescue them with — so they say NOTHING, and the planner's own
  // line that would have filled them is named.
  const plan: SceneScript[] = [
    { sceneNumber: 1, duration: 8, visualType: 'still', narration: 'IAre you sick and tired of paying for credits to get 1 thing done?', visualPrompt: 'a' },
    { sceneNumber: 2, duration: 2, visualType: 'still', narration: 'Want the look clean and bold? Go to Empirelaunchai.com.', visualPrompt: 'b' },
    { sceneNumber: 3, duration: 2, visualType: 'still', narration: 'If’re comparing options, pick The IAre you sick and tired of paying for.', visualPrompt: 'c' },
    { sceneNumber: 4, duration: 8, visualType: 'still', narration: 'Save time and money, get more done without doing a lot!', visualPrompt: 'd' },
  ] as SceneScript[];
  const out = enforceWholeClientSentences(plan, HER_SENTENCES_30, { strict: true });
  for (const scene of out.script) {
    assert.equal(narrationIsWholeSentences(scene.narration, HER_SENTENCES_30), true, `scene ${scene.sceneNumber}: ${scene.narration}`);
  }
  assert.ok(out.silentScenes.length >= 1, 'a scene that cannot hold a whole sentence of hers goes silent');
  for (const sceneNumber of out.silentScenes) {
    assert.equal(String(out.script[sceneNumber - 1]!.narration ?? '').trim(), '', `scene ${sceneNumber} must say nothing`);
  }
  // The pictures are untouched — only the copy is hers-or-nothing.
  assert.deepEqual(out.script.map((s) => s.visualPrompt), ['a', 'b', 'c', 'd']);
  // The line a silent scene would have spoken is NAMED.
  for (const sceneNumber of out.silentScenes) {
    assert.ok(out.removedLines.some((r) => r.scene === sceneNumber), `silent scene ${sceneNumber} must name the line it dropped`);
  }
  // Her site still closes the video.
  const lastLines = splitClientSentences(out.script[out.script.length - 1]!.narration);
  assert.equal(lastLines[lastLines.length - 1], CLOSING_CTA_30);
});

test('the strict pass is idempotent — it runs twice on the persisted plan', () => {
  const once = enforceWholeClientSentences(herStoredPlan30(), HER_SENTENCES_30, { strict: true });
  const twice = enforceWholeClientSentences(once.script, HER_SENTENCES_30, { strict: true });
  assert.deepEqual(twice.changedScenes, []);
  assert.deepEqual(twice.removedLines, []);
  assert.deepEqual(twice.script.map((s) => s.narration), once.script.map((s) => s.narration));
  assert.deepEqual(twice.spoken, once.spoken);
  assert.deepEqual(twice.dropped, once.dropped);
});
