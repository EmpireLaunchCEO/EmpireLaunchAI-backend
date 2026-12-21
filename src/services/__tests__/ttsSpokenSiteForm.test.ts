/**
 * SPOKEN FORM FOR SITE NAMES — VOICE ONLY (owner Dec 21, render d1faaf09).
 *
 * The closing line is stored as "Join today- go to EmpireLaunchAI.com" and the owner
 * heard "dot" and "com" run together (".TOM"). The TTS call now gets a spaced spoken
 * form ("Empire Launch AI, dot com"); the stored/previewed script, captions, end card
 * and QC comparisons keep the real spelling.
 *
 * Asserted on the COMPOSED REQUEST BODY (not on source text), plus the pure helper.
 * No paid calls: globalThis.fetch is stubbed and never leaves the process.
 *   npx tsx --test src/services/__tests__/ttsSpokenSiteForm.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ttsSpokenForm } from '../ttsSpokenForm.js';
import { generateSceneAudio } from '../sceneVideoPipelineService.js';

test('EmpireLaunchAI.com is spoken as "Empire Launch AI, dot com"', () => {
  assert.equal(ttsSpokenForm('EmpireLaunchAI.com'), 'Empire Launch AI, dot com');
});

test('her closing line keeps every other character and only the site changes', () => {
  assert.equal(
    ttsSpokenForm('Join today- go to EmpireLaunchAI.com'),
    'Join today- go to Empire Launch AI, dot com',
  );
});

test('www. is dropped from the spoken form', () => {
  assert.equal(ttsSpokenForm('www.empirelaunchai.com'), 'Empire Launch AI, dot com');
  assert.ok(!ttsSpokenForm('Visit www.empirelaunchai.com today').includes('www'));
});

test('a line with no domain is returned unchanged, character for character', () => {
  const lines = [
    'Join today- go to EmpireLaunchAI.com',
    'You can spend hundreds doing that.',
    'Start getting more done without doing and spending more!',
    'Simple. Fast. Done.',
  ];
  for (const line of lines.slice(1)) {
    assert.equal(ttsSpokenForm(line), line);
  }
  // sanity: the one with a domain DOES change (so the equality above is not vacuous)
  assert.notEqual(ttsSpokenForm(lines[0]), lines[0]);
});

test('a client site with several labels: every dot becomes ", dot "', () => {
  assert.equal(ttsSpokenForm('shop.bellavibes.co'), 'Shop, dot Bella Vibes, dot co');
});

test('letter/digit and hyphen boundaries are separated too', () => {
  assert.equal(ttsSpokenForm('Brand2Go.com'), 'Brand 2 Go, dot com');
  assert.equal(ttsSpokenForm('my-shop.com'), 'My Shop, dot com');
});

test('the TTS call gets the spoken form; the client-facing line is not touched', async () => {
  const bodies: any[] = [];
  const realFetch = globalThis.fetch;
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key-not-used';
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(String(init?.body || '{}')));
    return { ok: false, status: 401, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) } as any;
  }) as any;
  const line = 'Join today- go to EmpireLaunchAI.com';
  try {
    await generateSceneAudio(line, 'test-user', 'spoken_form_probe', 'female', 'auto');
  } catch {
    /* the stub always fails the chain — the composed bodies are what we keep */
  } finally {
    globalThis.fetch = realFetch;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }
  assert.ok(bodies.length >= 2, 'expected the gpt-audio body and the /v1/audio/speech fallback body');

  // attempt 1 — gpt-audio chat: the user message is the spoken form, not the real spelling
  const chat = bodies[0];
  assert.equal(chat.messages?.[1]?.content, 'Join today- go to Empire Launch AI, dot com');
  assert.ok(!JSON.stringify(chat.messages).includes('EmpireLaunchAI.com'));

  // attempt 2 — /v1/audio/speech fallback: same spoken form
  const speech = bodies.find((b) => typeof b.input === 'string');
  assert.ok(speech, 'no /v1/audio/speech body composed');
  assert.equal(speech.input, 'Join today- go to Empire Launch AI, dot com');

  // the stored line itself is never rewritten by this helper
  assert.equal(line, 'Join today- go to EmpireLaunchAI.com');
});
