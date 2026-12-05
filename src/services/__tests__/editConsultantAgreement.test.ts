import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AGREEMENT_ANSWERS,
  planEditRequest,
  splitAnswerToConsultant,
} from '../editChatIntentService.js';

/**
 * ANSWERING "YES, RUN IT LIKE THAT" RUNS THE EDIT (owner, Dec 2).
 *
 * Reproduced live on /studio with proof2@empirelaunch.ai: she typed *"Put the
 * words at the top in yellow, but only after the first three seconds"*, the
 * consultant said it cannot start at 3s and offered *"Want me to run it like
 * that?"*, she tapped YES, then Generate — and the identical question came back.
 * Nothing ever ran.
 *
 * The client's turns reach this file joined into one string, so her answer sits
 * at the end of her words. These tests drive `planEditRequest` — the exact
 * function `POST /api/cinema/enhance-video` calls — twice: once for the first
 * Generate (a question), once for the Generate after the tap (a run, with the
 * picks she agreed to, and no second question).
 */

const SENTENCE = 'Put the words at the top in yellow, but only after the first three seconds';
const ANSWER = 'Yes, run it like that';
/** What Generate really sends after the tap: her turns, joined. */
const AFTER_THE_TAP = `${SENTENCE} ${ANSWER}`;

const NOTHING = {
  captions: 'none', placement: 'none', font: 'none', colour: 'none', size: 'none', air: 'none',
  asked: [] as string[], cannotDo: [] as string[],
};

/** The model's honest answer to her sentence: top + yellow are real picks, the
 *  3-second start is not something this renderer can do. */
const AGREED_PICKS = {
  ...NOTHING,
  placement: 'top',
  colour: 'yellow',
  asked: ['the words at the top', 'yellow'],
  cannotDo: ['only after the first three seconds'],
};

const CARD = {
  videoPath: '/tmp/whatever.mp4',
  captionStyle: { font: 'clean', colour: 'white', size: 'medium' },
  captionPlacement: 'spaced',
  captionsEnabled: true,
  cardPicked: [] as string[],
};

// ─── The loop: ask → yes → Generate runs once, with the agreed picks ────────

test('ask → yes → Generate runs the edit once with the agreed picks, and asks nothing again', async () => {
  let calls = 0;
  const seen: string[] = [];
  const ask = async (_system: string, user: string) => {
    calls++;
    seen.push(user);
    return JSON.stringify(AGREED_PICKS);
  };

  // 1. The first Generate — her sentence alone.
  const first = await planEditRequest({
    userId: 'user-1',
    body: { ...CARD, idea: SENTENCE },
    ask,
  });

  assert.equal(first.request, null, 'a sentence we cannot fully act on must not run yet');
  assert.equal(first.chat.length, 1, 'it gets exactly one question');
  assert.match(first.chat[0].content, /want me to run it like that\?/i, 'the question is answerable');
  assert.ok(
    (first.chat[0].options || []).includes(ANSWER),
    'and the answer we offer is the one this test taps',
  );

  // 2. She taps that answer, then presses Generate: her turns arrive joined.
  const second = await planEditRequest({
    userId: 'user-1',
    body: { ...CARD, idea: AFTER_THE_TAP },
    ask,
  });

  assert.ok(second.request, 'an answered question must start the run, not ask again');
  assert.equal(second.chat.length, 0, 'the same question must never be asked twice');
  assert.equal(second.merged?.agreed, true, 'the run is recorded as the one she said yes to');
  assert.equal(second.request!.captionPlacement, 'top', 'the words go where she agreed');
  assert.equal(second.request!.captionStyle.colour, 'yellow', 'in the colour she agreed');
  assert.equal(calls, 2, 'one model call per Generate — no retry, no second reading');
  assert.ok(
    !/yes, run it like that/i.test(seen[1]),
    'her answer is not read back to the model as part of the request',
  );

  // The card tells the truth about what ran and what it left out.
  const line = second.merged!.cardLine || '';
  assert.match(line, /said yes/i);
  assert.match(line, /top/i);
  assert.match(line, /yellow/i);
  assert.match(line, /partway in/i, 'the 3-second start is named as not done, not asked again');
  assert.ok(!/[$£]|cost|price|charge|credit|quota/i.test(line), 'no client sentence mentions money');
});

// ─── The negative controls: nothing else counts as a yes ────────────────────

test('the other option we offer — "Change something" — still asks, and never runs', async () => {
  const plan = await planEditRequest({
    userId: 'user-1',
    body: { ...CARD, idea: `${SENTENCE} Change something` },
    ask: async () => JSON.stringify(AGREED_PICKS),
  });

  assert.equal(plan.request, null, 'a client who wants to change something is not agreeing to run');
  assert.equal(plan.chat.length, 1, 'she gets the question back');
});

test('a request that merely ends in an ordinary word is not an answer to anything', async () => {
  const split = splitAnswerToConsultant('make the words bigger yesterday');
  assert.equal(split.agreed, false, '"yesterday" must not be read as "yes"');
  assert.equal(split.request, 'make the words bigger yesterday', 'and nothing is cut off her words');

  const plan = await planEditRequest({
    userId: 'user-1',
    body: { ...CARD, idea: SENTENCE },
    ask: async () => JSON.stringify(AGREED_PICKS),
  });
  assert.equal(plan.request, null, 'without a yes, the question is still the right answer');
});

test('every answer we offer is recognised, and only as the end of her words', () => {
  for (const answer of AGREEMENT_ANSWERS) {
    const split = splitAnswerToConsultant(`${SENTENCE} ${answer}`);
    assert.equal(split.agreed, true, `"${answer}" must count as a yes`);
    assert.equal(split.request, SENTENCE, `"${answer}" must come off her request`);
  }
  assert.equal(splitAnswerToConsultant(`${SENTENCE} maybe later`).agreed, false);
});

test('a bare "yes" runs the card as it stands, without spending a model call', async () => {
  let calls = 0;
  const plan = await planEditRequest({
    userId: 'user-1',
    body: { ...CARD, captionPlacement: 'bottom', idea: 'Yes, run it like that' },
    ask: async () => {
      calls++;
      return JSON.stringify(NOTHING);
    },
  });

  assert.equal(calls, 0, 'there is no request left to read, so no model call is made');
  assert.ok(plan.request, 'she said yes to running it');
  assert.equal(plan.request!.captionPlacement, 'bottom', 'it runs with the card as she left it');
  assert.equal(plan.chat.length, 0);
  assert.match(plan.merged!.cardLine || '', /card says/i);
});
