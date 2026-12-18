/**
 * HER TYPOS, FIXED AND SHOWN — on her own 30 second brief (owner decision, Dec 11 —
 * roadmap 108).
 *
 * Her brief ends "Joint today- go to EmpireLaunchAI.com". Until now the preview showed the
 * typo and the voice said it as written, so a delivered video pronounced "joint today".
 * The owner's decision: obvious typos are corrected, and the preview SHOWS the correction.
 *
 * What this file proves, all $0 and pure:
 *   1. the pass is a dictionary, not a spell-checker: it fixes exactly the listed words and
 *      leaves every other word she wrote alone;
 *   2. it is phrase-aware ("joint today" is two words and one mistake) and case-preserving;
 *   3. it never touches her site, her email or her brand name;
 *   4. on HER 30s brief it corrects one thing and nothing else, so the corrected words are
 *      what is previewed, spoken and captioned;
 *   5. the plan's chat turn STATES the correction, and names the GREEN button — not the
 *      purple "Launch Project" one, which no longer starts a render.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  correctClientTypos,
  correctClientTyposInTurns,
  dedupeTypoFixes,
  typoFixesNotice,
} from '../clientTypoPass.js';
import { buildScriptPreview, previewChatMessage } from '../scriptPreview.js';

/** HER 30s BRIEF, verbatim from row 2fc964d9 — the typo is hers and is the point. */
const HER_BRIEF =
  'IAre you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Stop wasting hours doing it all! Pay a low monthly fee, type in what I want and the video is made. ' +
  'Edits- upload your video and it cuts the gaps and pauses! Save time and money, get more done without doing a lot! ' +
  'Joint today- go to EmpireLaunchAI.com';

// ═══ 1. HER 30s BRIEF — TWO STATED FIXES, AND NOTHING ELSE ══════════════════
test('her 30s brief: the stray I and "Joint today" are both fixed and both stated, her site untouched', () => {
  const pass = correctClientTypos(HER_BRIEF);

  assert.deepEqual(
    pass.fixes,
    [
      { from: 'IAre', to: 'Are', message: 'I removed a stray I at the start of \u201cAre you sick\u2026\u201d' },
      { from: 'Joint today', to: 'Join today' },
    ],
    'both corrections are named — the stray I is a stated fix, not a silent strip',
  );
  assert.ok(
    pass.text.startsWith('Are you sick and tired of paying for credits to get 1 thing done?'),
    `her first sentence must start at "Are", not "IAre": ${JSON.stringify(pass.text.slice(0, 50))}`,
  );
  assert.ok(
    pass.text.endsWith('Join today- go to EmpireLaunchAI.com'),
    `her closing line must be corrected and her site kept: ${JSON.stringify(pass.text.slice(-60))}`,
  );
  assert.equal(pass.text.includes('Joint today'), false, 'the typo must not survive anywhere in the brief');
  assert.equal(pass.text.includes('IAre'), false, 'the welded I must not survive anywhere in the brief');
  // HER SITE IS HERS: unchanged, in the same place, spelled the same way.
  assert.equal(pass.text.includes('EmpireLaunchAI.com'), true, 'her site must survive the pass');
  // HER BRAND NAME IS HERS: the "EmpireLaunchAi" spelling she uses is kept as she uses it.
  assert.equal(pass.text.includes('EmpireLaunchAi gives you 60'), true, 'her brand name must not be respelled');

  // NOTHING ELSE CHANGED — the pass is a dictionary, so the ONLY difference is the fixes.
  const before = HER_BRIEF.slice(1).replace('Joint today', 'Join today');
  assert.equal(pass.text, before, 'the pass changed something that was not on the list');
});

// ═══ 1b. THE STRAY I IS STATED, AND NEVER HER SITE OR BRAND ════════════════
test('the stray I welded to her first word is a stated fix, and her site or brand is never touched', () => {
  // The notice says it in plain words, the same way a corrected typo is said.
  const notice = typoFixesNotice(correctClientTypos(HER_BRIEF).fixes);
  assert.ok(
    notice.includes('I removed a stray I at the start of \u201cAre you sick\u2026\u201d'),
    `the notice must state the stray I: ${JSON.stringify(notice)}`,
  );
  assert.ok(notice.includes('\u201cJoint today\u201d is now \u201cJoin today\u201d'), 'and still state the typo');
  assert.ok(notice.includes('Your site and brand name are untouched.'), 'and say her site was left alone');

  // Same guardrails as the dictionary: a site, an email, a path or the brand is hers to spell.
  for (const protectedText of [
    'IEmpireLaunchAI.com is where to go',
    'IEmpireLaunchAi gives you 60 videos',
    'IAmazon.com is my shop',
    'Ihello@empirelaunch.ai wrote to me',
    '/IShop is the path',
  ]) {
    assert.deepEqual(
      correctClientTypos(protectedText),
      { text: protectedText, fixes: [] },
      `the pass must not touch ${JSON.stringify(protectedText)}`,
    );
  }

  // The weld is only at the START of the text, and only a capital I glued to a capital letter.
  assert.deepEqual(correctClientTypos('I Are you sick'), { text: 'I Are you sick', fixes: [] });
  assert.deepEqual(correctClientTypos('It is a great day').fixes, [], 'a real word starting with I is not a weld');
});

// ═══ 2. IT IS A DICTIONARY, NOT A SPELL-CHECKER ═════════════════════════════
test('only the listed words are corrected; every other word she wrote is left alone', () => {
  const text = 'teh cat adn the dog recieve a seperate treat';
  const pass = correctClientTypos(text);
  assert.equal(pass.text, 'the cat and the dog receive a separate treat');
  assert.equal(pass.fixes.length, 4, 'four listed words, four fixes');

  // A real misspelling that is NOT on the list is her voice, not our mistake.
  const herVoice = 'this platform is a must have cor content creation, definately';
  assert.deepEqual(correctClientTypos(herVoice), { text: herVoice, fixes: [] }, 'the pass must not rewrite her');
  // And a listed word inside a longer word is not a word.
  assert.deepEqual(correctClientTypos('tehran adns').fixes, [], 'substrings are not words');
});

// ═══ 3. PHRASE-AWARE, CASE-PRESERVING ═══════════════════════════════════════
test('the phrase is one mistake, and the casing she typed is kept', () => {
  assert.equal(correctClientTypos('joint today').text, 'join today');
  assert.equal(correctClientTypos('Joint today!').text, 'Join today!');
  assert.equal(correctClientTypos('JOINT TODAY').text, 'JOIN TODAY');
  assert.equal(correctClientTypos('Joint Today').text, 'Join Today');
  assert.equal(correctClientTypos('joint now and get started').text, 'join now and get started');
  // "joint" on its own is a word (a knee, a document), and is never touched.
  assert.deepEqual(correctClientTypos('my joint hurts'), { text: 'my joint hurts', fixes: [] });
  assert.deepEqual(correctClientTypos('Joint tomorrow we talk').fixes, [], 'only the listed phrase is a fix');

  assert.equal(correctClientTypos('Teh').text, 'The');
  assert.equal(correctClientTypos('TEH').text, 'THE');
  assert.equal(correctClientTypos('teh').text, 'the');
});

// ═══ 4. HER SITE, HER EMAIL, HER BRAND ARE NEVER TOUCHED ═══════════════════
test('a word welded to a dot, slash or @ is hers to spell — and so is the brand', () => {
  for (const protectedText of [
    'go to teh.com',
    'mail hello@adn.co',
    'open /teh/shop',
    'EmpireLaunchAi.com',
    'EmpireLaunchAI',
  ]) {
    assert.deepEqual(
      correctClientTypos(protectedText),
      { text: protectedText, fixes: [] },
      `the pass must not touch ${JSON.stringify(protectedText)}`,
    );
  }
  // The same words outside a site are corrected, so the protection is about the site and
  // not about the word.
  assert.equal(correctClientTypos('teh shop at teh.com').text, 'the shop at teh.com');
});

// ═══ 5. IT SETTLES: A SECOND PASS FINDS NOTHING ═════════════════════════════
test('the pass is idempotent — corrected copy is not corrected again', () => {
  const once = correctClientTypos(HER_BRIEF);
  const twice = correctClientTypos(once.text);
  assert.deepEqual(twice.fixes, [], 'a second pass must find nothing to fix');
  assert.equal(twice.text, once.text);
});

// ═══ 6. HER CHAT TURNS TOO — AND NEVER OURS ═════════════════════════════════
test('her chat turns are corrected and our own turns are left exactly as they are', () => {
  const turns = [
    { role: 'assistant', content: 'Shall we begin? teh plan is ready.' },
    { role: 'user', content: 'Joint today- go to EmpireLaunchAI.com' },
  ];
  const pass = correctClientTyposInTurns(turns);
  assert.equal(pass.turns[1]!.content, 'Join today- go to EmpireLaunchAI.com', 'her turn is corrected');
  assert.equal(pass.turns[0]!.content, 'Shall we begin? teh plan is ready.', 'our turn is not her copy');
  assert.deepEqual(dedupeTypoFixes([...pass.fixes, ...pass.fixes]), [{ from: 'Joint today', to: 'Join today' }]);
});

// ═══ 7. THE PLAN'S CHAT TURN: IT SAYS THE FIX, AND NAMES THE GREEN BUTTON ═══
test('the plan chat turn names the green button and states the correction', () => {
  const lines = [
    { scene: 1, duration: 15, line: 'Are you sick and tired of paying for credits to get 1 thing done?' },
    { scene: 2, duration: 15, line: 'Join today- go to EmpireLaunchAI.com' },
  ];
  const preview = buildScriptPreview({
    projectId: 'her-30s-plan',
    durationSeconds: 30,
    spokenLines: lines,
    sentences: ['Are you sick and tired of paying for credits to get 1 thing done?', 'Join today- go to EmpireLaunchAI.com'],
    droppedLines: [],
    endFlash: { text: 'EmpireLaunchAI.com' },
    typoFixes: [{ from: 'Joint today', to: 'Join today' }],
  });
  const chat = preview.chatMessage;

  // THE BUTTON IT NAMES IS THE GREEN ONE (the purple "Launch Project" button no longer
  // starts a render, so a turn that says "press Launch" points at nothing).
  assert.ok(
    chat.includes('Press the green \u201cLooks right, make my video\u201d button and I will make exactly this.'),
    `the turn must name the green button: ${JSON.stringify(chat.slice(-160))}`,
  );
  assert.equal(chat.includes('Press Launch'), false, 'the turn must not name a button that renders nothing');
  // THE CORRECTION IS STATED, IN HER OWN WORDS, AND HER SITE IS NOT PART OF IT.
  assert.ok(chat.includes('\u201cJoint today\u201d is now \u201cJoin today\u201d'), 'the turn must name the correction');
  assert.ok(chat.includes('Your site and brand name are untouched.'), 'and say her site was left alone');

  // HER 30s BRIEF'S STRAY I: the same turn states it, in the same place, beside the typo.
  const herFixes = correctClientTypos(HER_BRIEF).fixes;
  const herPreview = buildScriptPreview({
    projectId: 'her-30s-plan',
    durationSeconds: 30,
    spokenLines: lines,
    sentences: ['Are you sick and tired of paying for credits to get 1 thing done?', 'Join today- go to EmpireLaunchAI.com'],
    droppedLines: [],
    endFlash: { text: 'EmpireLaunchAI.com' },
    typoFixes: herFixes,
  });
  assert.ok(
    herPreview.chatMessage.includes('I removed a stray I at the start of \u201cAre you sick\u2026\u201d'),
    `the plan's chat turn must state the stray I: ${JSON.stringify(herPreview.chatMessage)}`,
  );
  // THE LINES QUOTED ARE THE CORRECTED ONES — the words she will hear.
  assert.ok(chat.includes('\u201cJoin today- go to EmpireLaunchAI.com\u201d'), 'the turn must quote the corrected line');
  assert.equal(chat.includes('\u201cJoint today- go to EmpireLaunchAI.com\u201d'), false, 'never the typo as spoken');

  // NO CORRECTION, NO SENTENCE: a clean brief is not told about fixes that did not happen.
  const clean = previewChatMessage({ durationSeconds: 30, spokenLines: lines, droppedLines: [], endFlash: null });
  assert.equal(clean.includes('typo'), false, 'a clean brief must not be told about typos');
  assert.equal(typoFixesNotice([]), '');
});
