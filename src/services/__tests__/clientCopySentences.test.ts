/**
 * THE OWNER'S RUN THAT SPOKE HALF HER SENTENCES (project e23c62c9, 2026-12-11).
 *
 * Her brief WAS her own ad copy: 8 sentences, ~110 words. What the row stored:
 *   components[]  "IAre you sick and tired of paying for."   ← half of sentence 1
 *                 "Save time and money."                     ← half of sentence 7
 *   plan.scenes   #1 "IAre you sick and tired of paying for."
 *                 #2 "Upload your video—cuts gaps and pauses. Save time and money."
 *                 #3 "EmpireLaunchAi gives you 60 faceless videos a month, plus Go to
 *                     Empirelaunchai.com."                    ← a CTA welded on with "plus"
 *
 * The cause was upstream of the planner: the inventory cut her sentences at commas and
 * at a 100-character ceiling, so the planner was HANDED the halves and spoke them as
 * whole lines. Every string below is the text that run actually stored.
 *
 * Two guarantees are asserted, on her real words:
 *   1. a component is never a fragment of one of her sentences;
 *   2. the narration is made of her WHOLE sentences, in her order — and a sentence
 *      that does not fit the length she picked is dropped whole and NAMED.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildComponentInventory, clientCopySentencesFor, type SceneScript } from '../sceneVideoPipelineService.js';
import {
  closingCtaIndex,
  enforceWholeClientSentences,
  fitClientSentencesToScenes,
  isClientCtaSentence,
  isFragmentOfClientSentence,
  narrationIsWholeSentences,
  sentenceKey,
  splitClientSentences,
} from '../clientCopySentences.js';

/** Her brief, verbatim from the row's first user turn (typo and all). */
const HER_BRIEF =
  'IAre you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! Save time and money, get more done without doing a lot! ' +
  'Joint today- go to EmpireLaunchAI.com';

/** The rest of her chat, exactly as stored (the answers to our questions). */
const HER_CONVERSATION = [
  { role: 'assistant' as const, content: 'What niche should we dominate? Describe the vibe — backgrounds, motion graphics, overlays, text styles.' },
  { role: 'user' as const, content: HER_BRIEF },
  { role: 'assistant' as const, content: 'What visual style should the backgrounds be: (A) dark tech (black/charcoal) or (B) clean light (white/very light gray)?' },
  { role: 'user' as const, content: 'B' },
  { role: 'assistant' as const, content: 'Locked to clean light (B). One quick check: do you want the captions/text SPREAD DOWN the frame (stacked center), TOP, or BOTTOM for the whole clip?' },
  { role: 'user' as const, content: 'No captions except for EmpireLaunchAi.com at the end of the video' },
  { role: 'assistant' as const, content: 'Locked: no on-screen text except the final end card. One quick question: what platform is this for?' },
  { role: 'user' as const, content: 'TikTok' },
];

/** metadata.components exactly as that run stored it — the fragments included. */
const STORED_COMPONENTS = [
  'tiktok',
  'IAre you sick and tired of paying for.',
  'Save time and money.',
  'Go to Empirelaunchai.com.',
  'IAre you sick and tired of paying for credits to get 1 thing done?',
  'Spending hundreds to accomplish tasks.',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Stop wasting hours doing it all!',
  'Pay a low monthly fee, type in what I want and the video is made.',
  'Edits- upload your video and it cuts the gaps and pauses!',
  'Save time and money, get more done without doing a lot!',
  'Joint today- go to EmpireLaunchAI.com B No captions except for EmpireLaunchAi.com at the end of the video TikTok',
];

/** The plan the row stored: three lines, two of them not sentences of hers. */
function herStoredPlan(): SceneScript[] {
  return [
    { sceneNumber: 1, duration: 6, visualType: 'still', narration: 'IAre you sick and tired of paying for.', visualPrompt: 'Photoreal cinematic photograph of a woman at a laptop in a clean light room' },
    { sceneNumber: 2, duration: 6, visualType: 'still', narration: 'Upload your video—cuts gaps and pauses. Save time and money.', visualPrompt: 'Photoreal cinematic video shot of a phone uploading a clip' },
    { sceneNumber: 3, duration: 5, visualType: 'still', narration: 'EmpireLaunchAi gives you 60 faceless videos a month, plus Go to Empirelaunchai.com.', visualPrompt: 'Photoreal cinematic photograph of the app open on a phone' },
  ] as SceneScript[];
}

const HER_SENTENCES = clientCopySentencesFor({ cleanBrief: HER_BRIEF, conversation: HER_CONVERSATION });

test('her copy is read as whole sentences, in her order — never as comma-cut halves', () => {
  assert.deepEqual(HER_SENTENCES, [
    'Are you sick and tired of paying for credits to get 1 thing done?',
    'Spending hundreds to accomplish tasks.',
    'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
    'Stop wasting hours doing it all!',
    'Pay a low monthly fee, type in what I want and the video is made.',
    'Edits- upload your video and it cuts the gaps and pauses!',
    'Save time and money, get more done without doing a lot!',
    'Joint today- go to EmpireLaunchAI.com',
  ]);
  // Her site stays inside her sentence: a domain is not a full stop.
  assert.equal(splitClientSentences('go to EmpireLaunchAI.com').length, 1);
  // An answer and a caption rule are not copy.
  assert.equal(HER_SENTENCES.some((s) => /^B$|^TikTok$/.test(s)), false);
  assert.equal(HER_SENTENCES.some((s) => /no captions/i.test(s)), false);
});

test('a component is never a fragment of one of her sentences', () => {
  const inventory = buildComponentInventory({
    components: STORED_COMPONENTS,
    cleanBrief: HER_BRIEF,
    conversation: HER_CONVERSATION,
  });
  // The two halves the planner spoke are gone...
  assert.equal(inventory.includes('IAre you sick and tired of paying for.'), false, 'half of sentence 1 must not be a component');
  assert.equal(inventory.includes('Save time and money.'), false, 'half of sentence 7 must not be a component');
  // ...and no other half survives, from any source.
  for (const component of inventory) {
    const host = isFragmentOfClientSentence(component, HER_SENTENCES);
    assert.equal(host, undefined, `"${component}" is only part of "${host}"`);
  }
  // The whole sentences are what the planner is handed instead.
  assert.ok(inventory.includes('Save time and money, get more done without doing a lot!'));
  assert.ok(inventory.includes('Are you sick and tired of paying for credits to get 1 thing done?'));
  // Two chat turns can no longer be welded into one fake "sentence".
  assert.equal(inventory.some((c) => /No captions except/i.test(c) && /TikTok/i.test(c)), false);
});

test('the stored plan was not sentences of hers — that is the defect', () => {
  for (const scene of herStoredPlan()) {
    assert.equal(narrationIsWholeSentences(scene.narration, HER_SENTENCES), false, `scene ${scene.sceneNumber} was not whole sentences`);
  }
});

test('the plan now speaks her whole sentences, in her order, and names what did not fit', () => {
  const plan = herStoredPlan();
  const out = enforceWholeClientSentences(plan, HER_SENTENCES, { protect: [] });

  assert.equal(out.triggered, true);
  assert.deepEqual(out.changedScenes, [1, 2, 3]);
  // Every line is now a whole sentence of hers — no half, no "plus Go to…" weld.
  for (const scene of out.script) {
    assert.equal(narrationIsWholeSentences(scene.narration, HER_SENTENCES), true, `scene ${scene.sceneNumber}: ${scene.narration}`);
  }
  // 15 seconds cannot hold 110 words, so the MIDDLE of her copy is what goes.
  // Her opening sentence and her closing CTA — the line that says her site — stay.
  assert.equal(out.script[0]!.narration?.startsWith(HER_SENTENCES[0]!), true, 'her opening sentence leads scene 1');
  assert.equal(
    narrationIsWholeSentences(out.script[2]!.narration, HER_SENTENCES) &&
      splitClientSentences(out.script[2]!.narration).includes('Joint today- go to EmpireLaunchAI.com'),
    true,
    `the closing scene must SAY her site: ${out.script[2]!.narration}`,
  );
  assert.deepEqual(out.reserved, {
    opening: HER_SENTENCES[0],
    offer: 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
    cta: 'Joint today- go to EmpireLaunchAI.com',
  });
  // The CTA and her OFFER are never among the lines that did not fit (offer: Dec 18).
  assert.equal(out.dropped.includes('Joint today- go to EmpireLaunchAI.com'), false, 'her site line was dropped');
  assert.equal(out.dropped.includes(HER_SENTENCES[0]!), false, 'her opening was dropped');
  assert.equal(
    out.dropped.includes('EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.'),
    false,
    'her offer was dropped — the video would never say what she sells',
  );
  assert.ok(out.spoken.includes('EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.'));
  // What went is the rest of the MIDDLE of her copy. "Spending hundreds to accomplish
  // tasks." is the one dropped instead of "Stop wasting hours doing it all!" because
  // her order is kept ACROSS SCENES (owner, Dec 18): the offer is already in scene 2,
  // so a sentence she wrote before the offer may not be pushed into scene 3 behind it.
  assert.deepEqual(out.dropped, [
    'Spending hundreds to accomplish tasks.',
    'Pay a low monthly fee, type in what I want and the video is made.',
    'Edits- upload your video and it cuts the gaps and pauses!',
    'Save time and money, get more done without doing a lot!',
  ]);
  assert.equal(out.spoken.length, 4);
  // Her order is kept in the plan itself, not just in the spoken list.
  const sceneOf = (sentence: string) => out.script.findIndex((sc) => narrationIsWholeSentences(sc.narration, HER_SENTENCES) && splitClientSentences(sc.narration).includes(sentence));
  const placed = out.spoken.map((s) => sceneOf(s));
  assert.deepEqual(placed, [...placed].sort((a, b) => a - b), 'a sentence of hers sits behind one she wrote later');
  // Nothing vanished: spoken + dropped is every sentence she wrote, once each.
  assert.deepEqual([...out.spoken, ...out.dropped].sort(), [...HER_SENTENCES].sort());
});

test('a sentence that does not fit is never halved to make it fit', () => {
  // 10 seconds, one scene: only whole sentences may be spoken.
  const out = enforceWholeClientSentences(
    [{ sceneNumber: 1, duration: 10, narration: 'IAre you sick and tired of paying for.' }],
    HER_SENTENCES,
  );
  const spoken = out.script[0]!.narration ?? '';
  assert.equal(narrationIsWholeSentences(spoken, HER_SENTENCES), true);
  for (const line of splitClientSentences(spoken)) {
    assert.equal(HER_SENTENCES.includes(line), true, `"${line}" is not one of her sentences`);
  }
  assert.equal(sentenceKey(spoken).endsWith('paying for'), false, 'her sentence never ends where a character cap says');
  assert.ok(out.dropped.length >= 1);
});

test('the pass is idempotent and leaves a plan that already speaks whole sentences alone', () => {
  const once = enforceWholeClientSentences(herStoredPlan(), HER_SENTENCES);
  const twice = enforceWholeClientSentences(once.script, HER_SENTENCES);
  assert.deepEqual(twice.changedScenes, []);
  assert.deepEqual(twice.script.map((s) => s.narration), once.script.map((s) => s.narration));
  assert.deepEqual(twice.dropped, once.dropped);
});

test('a dictated opening and the end-flash line are never rewritten', () => {
  const plan = [
    { sceneNumber: 1, duration: 6, narration: 'Introducing EmpireLaunchAI.', visualPrompt: 'x' },
    { sceneNumber: 2, duration: 6, narration: 'Save time and money.', visualPrompt: 'y' },
  ];
  const out = enforceWholeClientSentences(plan, HER_SENTENCES, { protect: ['Introducing EmpireLaunchAI.'] });
  assert.equal(out.script[0]!.narration, 'Introducing EmpireLaunchAI.');
  assert.equal(narrationIsWholeSentences(out.script[1]!.narration, HER_SENTENCES), true);
});

test('a plan that never touched her copy is left byte-identical', () => {
  const plan = [
    { sceneNumber: 1, duration: 5, narration: 'A calm morning routine for a busy maker.', visualPrompt: 'x' },
    { sceneNumber: 2, duration: 5, narration: 'Everything in one quiet place.', visualPrompt: 'y' },
  ];
  const out = enforceWholeClientSentences(plan, HER_SENTENCES);
  assert.equal(out.triggered, false);
  assert.deepEqual(out.changedScenes, []);
  assert.deepEqual(out.script.map((s) => s.narration), plan.map((s) => s.narration));
});

/** Her copy with NO call to action: no site, no business name, no "go to…". */
const NO_CTA_SENTENCES = [
  'Tired of paying for credits to get one thing done?',
  'Spending hundreds to accomplish every small task.',
  'Stop wasting hours doing it all yourself.',
  'Pay a low monthly fee and the video is made for you.',
];

test('a sentence that names her site or her business counts as a CTA', () => {
  // A verb and a domain — her row's closing line.
  assert.equal(isClientCtaSentence('Joint today- go to EmpireLaunchAI.com'), true);
  // The bare site, with no verb at all.
  assert.equal(isClientCtaSentence('EmpireLaunchAI.com'), true);
  // Her business name, with no verb and no domain.
  assert.equal(isClientCtaSentence('Find us at Bloom and Co today'), true);
  // "your go to platform" is a benefit, not a call to action.
  assert.equal(isClientCtaSentence('EmpireLaunch AI is your go to platform for video'), false);
  // A plain benefit is not a CTA either.
  assert.equal(isClientCtaSentence('Spending hundreds to accomplish every small task.'), false);
});

test('the closing CTA is the LAST sentence of hers, never a middle one moved to the end', () => {
  // Her row: the CTA is the last thing she wrote.
  assert.equal(closingCtaIndex(HER_SENTENCES), HER_SENTENCES.length - 1);
  // A middle sentence naming her business is not turned into a closing CTA: her
  // copy may never be reordered to manufacture one.
  assert.equal(
    closingCtaIndex([
      'EmpireLaunchAi gives you 60 faceless videos a month.',
      'Stop wasting hours doing it all.',
    ]),
    undefined,
  );
  // No CTA at all → nothing reserved.
  assert.equal(closingCtaIndex(NO_CTA_SENTENCES), undefined);
});

test('CONTROL: a brief with no CTA reserves nothing — the tail still falls off', () => {
  const fit = fitClientSentencesToScenes(NO_CTA_SENTENCES, [3, 3, 3]);
  assert.equal(fit.reserved.cta, undefined, 'there is no CTA in this brief to reserve');
  assert.equal(fit.reserved.opening, NO_CTA_SENTENCES[0]);
  // The opening is still protected; the overflow is still the tail, dropped whole.
  assert.equal(fit.dropped.includes(NO_CTA_SENTENCES[0]!), false);
  assert.ok(fit.dropped.length >= 1);
  assert.equal(fit.dropped[fit.dropped.length - 1], NO_CTA_SENTENCES[NO_CTA_SENTENCES.length - 1]);
  // Same brief through the post-plan pass: nothing reserved, nothing invented.
  const out = enforceWholeClientSentences(
    [{ sceneNumber: 1, duration: 6, narration: NO_CTA_SENTENCES[0] }, { sceneNumber: 2, duration: 6, narration: 'Spending hundreds to accomplish' }],
    NO_CTA_SENTENCES,
  );
  assert.equal(out.reserved.cta, undefined);
});

test('her closing CTA is spoken even when the budget cannot hold anything else', () => {
  // 4 seconds: 12 words of room, and her opening sentence alone is longer.
  const fit = fitClientSentencesToScenes(HER_SENTENCES, [4]);
  assert.equal(fit.reserved.cta, 'Joint today- go to EmpireLaunchAI.com');
  assert.equal(fit.spoken.includes('Joint today- go to EmpireLaunchAI.com'), true, 'her site line must be spoken');
  assert.equal(fit.spoken.includes(HER_SENTENCES[0]!), true, 'her opening must be spoken');
  assert.equal(fit.dropped.includes('Joint today- go to EmpireLaunchAI.com'), false);
  // Her OFFER is spoken too — it is never the line that pays for the room (Dec 18).
  const OFFER = 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.';
  assert.equal(fit.reserved.offer, OFFER);
  assert.equal(fit.dropped.includes(OFFER), false, 'her offer was dropped');
  // Everything else between them is what pays for it.
  assert.deepEqual(fit.dropped, [
    'Spending hundreds to accomplish tasks.',
    'Stop wasting hours doing it all!',
    'Pay a low monthly fee, type in what I want and the video is made.',
    'Edits- upload your video and it cuts the gaps and pauses!',
    'Save time and money, get more done without doing a lot!',
  ]);
  assert.deepEqual(fit.byScene[0], [HER_SENTENCES[0], OFFER, 'Joint today- go to EmpireLaunchAI.com']);
});

test('the CTA keeps its place at the end of the video, in her order', () => {
  const fit = fitClientSentencesToScenes(HER_SENTENCES, [6, 6, 5]);
  const last = fit.byScene[fit.byScene.length - 1]!;
  assert.equal(last[last.length - 1], 'Joint today- go to EmpireLaunchAI.com', 'the CTA closes the last scene');
  // Her order is never broken: the sentences spoken are in the order she wrote them.
  const order = fit.spoken.map((s) => HER_SENTENCES.indexOf(s));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // A middle sentence is never promoted into the CTA slot.
  assert.equal(fit.byScene[0]![0], HER_SENTENCES[0]);
});
