import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import {
  FACELESS_BANNED_CAPTION_STYLING,
  FACELESS_FIXED_CAPTION_STATEMENT,
  facelessConsultInstructions,
} from '../facelessConsultantScope.js';
import { buildConsultInstructions } from '../aiRouter.js';

/**
 * THE FACELESS CONSULTANT ASKS ONLY WHAT A FACELESS VIDEO CAN RENDER (owner, Dec 22).
 *
 * In Faceless the chat asked where the captions go — top, spread out, bottom —
 * and all three render, so that question stays. Caption colour is NOT offered:
 * Faceless captions are fixed white with a black outline, so the Faceless chat
 * must never ask or offer caption colour, font, size, background colour or
 * effects — and the shared consult prompt's "cover vibe/colors, fonts" line
 * must not reach the Faceless chat.
 */

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROUTER_SRC = fs.readFileSync(path.join(HERE, '..', 'aiRouter.ts'), 'utf8');

// ─── 1. What the Faceless chat is told ──────────────────────────────────────

test('the Faceless consultant keeps the captions placement question — all three places', () => {
  const prompt = facelessConsultInstructions();
  assert.ok(/captions placement/i.test(prompt), 'placement is named as a question it may ask');
  assert.ok(/\btop\b/.test(prompt) && /\bbottom\b/.test(prompt), 'top and bottom are offered');
  assert.ok(/spread down the frame/i.test(prompt), 'spread down the frame is offered');
  assert.ok(/ONE place for the whole clip/i.test(prompt), 'one place for the whole clip is stated');
  assert.ok(/horizontally centred/i.test(prompt), 'the words are always centred');
  // The placement question the model is told to ask is the one the parser reads
  // off the transcript (top + bottom + spread).
  const q = prompt.split('\n').find((l) => /Where should the captions sit/i.test(l)) || '';
  assert.ok(/\btop\b/i.test(q) && /\bbottom\b/i.test(q) && /\bspread down\b/i.test(q),
    'the question it is told to ask names top, bottom and spread down');
});

test('the Faceless consultant is banned from asking about caption colour, font, size, background or effects', () => {
  const prompt = facelessConsultInstructions();
  for (const banned of FACELESS_BANNED_CAPTION_STYLING) {
    assert.ok(prompt.toLowerCase().includes(banned.toLowerCase()), `the ban names: ${banned}`);
  }
  assert.ok(/NEVER ask about, offer or suggest caption colour/i.test(prompt), 'the ban is stated in so many words');
  assert.ok(/ALWAYS bold white text with a black outline/i.test(prompt), 'it states the fixed look it does render');
  assert.ok(prompt.includes(FACELESS_FIXED_CAPTION_STATEMENT), 'and the plain sentence she gets if she asks for styling');
  assert.ok(!/\?/.test(FACELESS_FIXED_CAPTION_STATEMENT), 'that sentence is a statement, not a question');
  assert.ok(/never ask about left, centre or right/i.test(prompt), 'left/centre/right stays banned');
  assert.ok(/never mention price, cost, plan, quota or credits/i.test(prompt), 'no money in the Faceless chat');
});

// ─── 2. The shared consult prompt, with and without Faceless ────────────────

test('the "cover vibe/colors, fonts" lines do NOT reach the Faceless chat', () => {
  const facelessPrompt = buildConsultInstructions({ faceless: true, actionHint: 'Tap Launch.' });
  assert.ok(!/Cover vibe\/colors, fonts/i.test(facelessPrompt), '"Cover vibe/colors, fonts" is gone');
  assert.ok(!/warm amber \+ a clean sans-serif/i.test(facelessPrompt), 'the colour/font example is gone');
  assert.ok(!/vibe, colors, font, effects/i.test(facelessPrompt), 'the style-pick offer is gone');
  assert.ok(!/font style, colors, or background/i.test(facelessPrompt), 'the style examples in the skip line are gone');
  assert.ok(facelessPrompt.includes(facelessConsultInstructions()), 'the Faceless block is what takes their place');
  assert.ok(/captions placement/i.test(facelessPrompt), 'and the placement question survives');
  assert.ok(facelessPrompt.includes('Tap Launch.'), 'the generate reply still carries the action hint');
});

test('every other chat gets the consultant exactly as it was — style lines intact, no Faceless block', () => {
  const other = buildConsultInstructions({ actionHint: 'Tap Launch.' });
  assert.ok(/Cover vibe\/colors, fonts, CTA\/text, effects/.test(other), '"Cover vibe/colors, fonts" still applies elsewhere');
  assert.ok(/warm amber \+ a clean sans-serif/.test(other), 'the style example still applies elsewhere');
  assert.ok(/vibe, colors, font, effects/.test(other), 'the style-pick offer still applies elsewhere');
  assert.ok(/CAPTIONS \(the editor's own step\)/.test(other), 'the original captions line is unchanged');
  assert.ok(!other.includes('FACELESS MODE'), 'the Faceless block never appears in another chat');
  assert.ok(!other.includes(facelessConsultInstructions()), 'no Faceless block leaks out');
});

// ─── 3. Wiring: the real request path turns it on for Faceless only ─────────

test('WIRING: the router sends the Faceless block when the Faceless chat asks', () => {
  assert.ok(/import \{ facelessConsultInstructions \} from '\.\/facelessConsultantScope\.js'/.test(ROUTER_SRC),
    'the router imports the Faceless block');
  assert.ok(/request\.context === 'faceless'/.test(ROUTER_SRC), 'and turns it on for the Faceless chat only');
  assert.ok(/buildConsultInstructions\(\{ actionHint, faceless: facelessMode \}\)/.test(ROUTER_SRC),
    'the consult block is built with the faceless flag');
  assert.ok(/const facelessInstructions = faceless \? `\\n\$\{facelessConsultInstructions\(\)\}` : ''/.test(ROUTER_SRC),
    'the Faceless block is appended only in faceless mode');
});
