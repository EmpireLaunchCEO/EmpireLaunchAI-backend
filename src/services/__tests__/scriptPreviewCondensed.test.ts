/**
 * NOTHING SHORTENED, NOTHING SAID ABOUT SHORTENING (Dec 18).
 *
 * Live 30s run on her brief: the condense pass handed back her 5 lines byte-identical
 * to her 5 originals, yet the preview said "Your copy was longer than 30 seconds, so
 * I shortened the script to fit" and printed "Your original wording, for comparison"
 * against itself. Both may appear ONLY when the spoken lines actually differ.
 *
 * All $0: pure functions, no model, no DB.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScriptPreview,
  condensedChangedHerWords,
  previewChatMessage,
} from '../scriptPreview.js';

/** Her 5 lines, as the live 30s plan had them (spoken === original). */
const HER_LINES = [
  'Are you sick and tired of paying for credits to get 1 thing done?',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
  'Stop wasting hours doing it all!',
  'Edits- upload your video and it cuts the gaps and pauses!',
  'Join today- go to EmpireLaunchAI.com',
];

const spoken = HER_LINES.map((line, i) => ({ scene: i + 1, duration: 6, line }));

test('a condense that changed nothing says nothing about shortening', () => {
  const msg = previewChatMessage({
    durationSeconds: 30,
    spokenLines: spoken,
    droppedLines: [],
    endFlash: { text: 'EmpireLaunchAI.com' },
    condensed: { lines: HER_LINES.slice(), original: HER_LINES.slice() },
  });
  assert.equal(/longer than 30 seconds/.test(msg), false, 'no "your copy was longer" claim');
  assert.equal(/shortened/i.test(msg), false, 'no shortening claim at all');
  assert.equal(/Your original wording/i.test(msg), false, 'no comparison block against itself');
  assert.ok(msg.includes('Here is exactly what your 30 second video will say, scene by scene. Nothing is made until you press the green'));
  for (const line of HER_LINES) assert.ok(msg.includes(line), `still lists her line: ${line}`);
});

test('a condense that DID shorten still says so and shows her original beside it', () => {
  const shortened = [
    'Are you sick and tired of paying for credits to get 1 thing done?',
    'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
    'Join today- go to EmpireLaunchAI.com',
  ];
  const msg = previewChatMessage({
    durationSeconds: 30,
    spokenLines: shortened.map((line, i) => ({ scene: i + 1, duration: 10, line })),
    droppedLines: [],
    endFlash: null,
    condensed: { lines: shortened, original: HER_LINES.slice() },
  });
  assert.ok(/Your copy was longer than 30 seconds, so I shortened the script to fit/.test(msg));
  assert.ok(/Your original wording, for comparison:/.test(msg));
  assert.ok(msg.includes('Stop wasting hours doing it all!'), 'her original wording is shown');
});

test('buildScriptPreview drops the condensed field when her words are unchanged', () => {
  const same = buildScriptPreview({
    projectId: 'p1',
    durationSeconds: 30,
    spokenLines: spoken,
    sentences: HER_LINES.slice(),
    droppedLines: [],
    endFlash: { text: 'EmpireLaunchAI.com' },
    condensed: { lines: HER_LINES.slice(), original: HER_LINES.slice() },
  });
  assert.equal('condensed' in same, false);
  assert.equal(/shortened/i.test(same.chatMessage), false);

  const changed = buildScriptPreview({
    projectId: 'p2',
    durationSeconds: 30,
    spokenLines: spoken.slice(0, 2),
    sentences: HER_LINES.slice(),
    droppedLines: [],
    endFlash: null,
    condensed: { lines: HER_LINES.slice(0, 2), original: HER_LINES.slice() },
  });
  assert.ok(changed.condensed && changed.condensed.lines.length === 2);
  assert.ok(/Your original wording, for comparison:/.test(changed.chatMessage));
});

test('whitespace-only differences are not a shortening; a real word change is', () => {
  assert.equal(
    condensedChangedHerWords({ lines: ['  Join today- go to EmpireLaunchAI.com  '], original: ['Join today- go to EmpireLaunchAI.com'] }),
    false,
  );
  assert.equal(
    condensedChangedHerWords({ lines: ['Join today, go to EmpireLaunchAI.com'], original: ['Join today- go to EmpireLaunchAI.com'] }),
    true,
  );
});
