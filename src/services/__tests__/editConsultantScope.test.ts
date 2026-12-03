import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import {
  CANNOT_DO_STATEMENTS,
  EDITOR_RENDERABLE_PICKS,
  PER_SECTION_PATTERNS,
  WHOLE_CLIP_STATEMENT,
  asksAboutSections,
  editorConsultInstructions,
  restrictEditorReply,
} from '../editConsultantScope.js';
import {
  NOT_UNDERSTOOD_QUESTION,
  questionForUnsupported,
} from '../editChatIntentService.js';

/**
 * THE EDITOR CONSULTANT ASKS ONLY WHAT WE CAN RENDER (owner, Dec 2).
 *
 * The Edit chat asked *"top only for the entire clip, or only for specific
 * sections?"*. The renderer places captions ONCE for the whole clip, so the
 * question was a promise the pipeline cannot keep: whichever way she answered,
 * the file came out the same.
 *
 * These tests pin the two halves of the fix: the prompt that lists the only
 * questions allowed, and the deterministic guard that makes a per-section
 * question impossible to produce even if the model ignores the prompt.
 */

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROUTER_SRC = fs.readFileSync(path.join(HERE, '..', 'aiRouter.ts'), 'utf8');
const ROUTE_SRC = fs.readFileSync(path.join(HERE, '..', '..', 'routes', 'studioRoutes.ts'), 'utf8');

// ─── 1. What the model is told ──────────────────────────────────────────────

test('the editor consultant is told the ONLY questions it may ask, and that each maps to a real pick', () => {
  const prompt = editorConsultInstructions();
  for (const pick of EDITOR_RENDERABLE_PICKS) {
    assert.ok(prompt.includes(pick.field), `the prompt names the "${pick.field}" pick`);
    for (const choice of pick.choices) {
      assert.ok(prompt.includes(choice), `the prompt offers "${choice}" for ${pick.field}`);
    }
  }
  assert.ok(/whole clip/i.test(prompt), 'placement is stated to be one place for the whole clip');
  assert.ok(/NEVER ask whether a pick applies to the whole clip or to some sections/.test(prompt),
    'and the per-section question is banned in so many words');
  assert.ok(/never ask for timestamps/i.test(prompt), 'timestamps are banned');
  assert.ok(/never ask for left \/ centre \/ right/i.test(prompt), 'left/centre/right is banned');
});

test('the editor consultant says plainly what will happen instead of asking about what we cannot do', () => {
  const prompt = editorConsultInstructions();
  for (const item of CANNOT_DO_STATEMENTS) {
    assert.ok(prompt.includes(item.says), `the plain answer is in the prompt: ${item.says}`);
  }
  // Every one of those is a statement, not a question.
  for (const item of CANNOT_DO_STATEMENTS) {
    assert.ok(!/\?/.test(item.says), `"${item.says}" is a statement, not a question`);
    assert.ok(!asksAboutSections(item.says), `"${item.says}" never implies a part of the clip`);
  }
});

// ─── 2. The detector ────────────────────────────────────────────────────────

test('the question she was actually asked is recognised as a per-section question', () => {
  const asked = 'Top only for the entire clip, or only for specific sections?';
  assert.ok(asksAboutSections(asked), 'the reported question is caught');

  const variants = [
    'Do you want that for the whole clip or just certain parts?',
    'Should the captions be at the top for the first half too?',
    'Which part of the clip should carry the words?',
    'Do you want it from 0:12 onwards?',
    'Should the words move halfway through?',
    'Do you want the words only in the opening?',
    'Tell me the timestamps and I will place them.',
    'Do you want the same face in some sections?',
    'Shall I keep the pauses in the last third?',
  ];
  for (const variant of variants) {
    assert.ok(asksAboutSections(variant), `caught: ${variant}`);
  }
});

test('the honest whole-clip answer is NOT mistaken for a per-section question', () => {
  assert.ok(!asksAboutSections(WHOLE_CLIP_STATEMENT), 'our own plain answer never trips the guard');
  const honest = [
    'The words sit along the top for the whole clip. Want me to run it?',
    'I can put the words along the top, along the bottom, or spread down the frame — which one?',
    'I can cut the ums and the dead air, and set yellow words. Want me to run it like that?',
    'I can’t add music — you pick that in the app you post from.',
    'Your pauses are kept up to 1.5s. Shall I cut it now?',
  ];
  for (const line of honest) {
    assert.ok(!asksAboutSections(line), `left alone: ${line}`);
  }
});

// ─── 3. The guarantee ───────────────────────────────────────────────────────

test('A PER-SECTION QUESTION CAN NEVER BE PRODUCED — whatever the model writes', () => {
  // Model-shaped replies, each carrying the defect in a different disguise.
  const modelReplies = [
    'Got it — top it is. Top only for the entire clip, or only for specific sections?',
    'Before I run it: should the yellow words sit at the top for the whole clip, or only in some parts?',
    'Which part of the clip do you want the captions on?',
    'Do you want that from 0:12 onwards?',
    'Should the words move halfway through the clip?',
    'Want the tighter cut in the last third only?',
    'Nice clip. Do you want the words only in the opening? I can do that.',
  ];

  for (const reply of modelReplies) {
    const out = restrictEditorReply(reply);
    assert.equal(out.rewritten, true, `rewritten: ${reply}`);
    assert.ok(!asksAboutSections(out.text), `no per-section wording survives: ${out.text}`);
    assert.ok(out.text.includes(WHOLE_CLIP_STATEMENT), 'the plain whole-clip answer is what she reads instead');
    assert.ok(!/\?/.test(out.text.replace(WHOLE_CLIP_STATEMENT, '')), 'no leftover question about a part of the clip');
  }
});

test('a reply that asks only about real picks passes through untouched', () => {
  const good = 'The words can sit along the top, along the bottom, or spread down the frame — which do you want?';
  const out = restrictEditorReply(good);
  assert.equal(out.rewritten, false);
  assert.equal(out.text, good);
});

test('a per-section reply keeps the honest part of its answer', () => {
  const out = restrictEditorReply('I can trim the dead air for you. Do you want the words only in the first half?');
  assert.equal(out.rewritten, true);
  assert.ok(out.text.startsWith('I can trim the dead air for you.'), 'the useful half survives');
  assert.ok(out.text.includes(WHOLE_CLIP_STATEMENT));
  assert.ok(!asksAboutSections(out.text));
});

test('an empty reply is never turned into a question', () => {
  assert.deepEqual(restrictEditorReply(''), { text: '', rewritten: false });
});

test('EVERY question the pipeline itself can ask is whole-clip', () => {
  const questions = [
    NOT_UNDERSTOOD_QUESTION,
    questionForUnsupported(['music'], {}),
    questionForUnsupported(['stock clips'], { placement: 'top' }),
    questionForUnsupported(['change what I said'], { colour: 'yellow', size: 'large' }),
  ];
  for (const q of questions) {
    assert.ok(!asksAboutSections(q), `the pipeline's own question never asks about a part of the clip: ${q}`);
  }
  assert.ok(PER_SECTION_PATTERNS.length > 0, 'the detector is not empty');
});

// ─── 4. Wiring: the real request path uses both halves ─────────────────────

test('WIRING: the router sends the editor block when the Edit box asks', () => {
  assert.ok(/editorConsultInstructions/.test(ROUTER_SRC), 'the router imports the editor block');
  assert.ok(/request\.context === 'editor'/.test(ROUTER_SRC), 'and turns it on for the Edit box only');
  assert.ok(/const editorInstructions = editorMode \?/.test(ROUTER_SRC), 'appended to the consult instructions');
});

test('WIRING: the /process route reads the context and guards the reply', () => {
  const at = ROUTE_SRC.indexOf("router.post('/process'");
  assert.ok(at > -1, 'the route exists');
  const body = ROUTE_SRC.slice(at, at + 6000);
  assert.ok(/context: chatContext/.test(body), 'the chat context reaches the router');
  assert.ok(/chatContext === 'editor'/.test(body), 'the guard only runs for the Edit box');
  assert.ok(/restrictEditorReply\(decision\.response/.test(body), 'the model\'s reply is guarded before it is returned');
});
