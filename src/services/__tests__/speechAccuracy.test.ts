/**
 * The number that replaces "words.length >= 1".
 *
 * A word count cannot see a transcript that lost the clip, merged two words into
 * one, or invented words nobody said. WER and recall can — but only if the
 * measurement is shown to FAIL when the transcript is wrong. That is what the
 * negative control below is for: the same function, given a transcript that is
 * not the speech, must come back bad. A metric that is green on everything is
 * decoration.
 *
 * Run: node --import tsx --test src/services/__tests__/speechAccuracy.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normaliseSpeech,
  wordErrorRate,
  missingWords,
  substitutedPairs,
  formatWordErrorRate,
} from '../speechAccuracy.js';

const SPOKEN = 'Okay, so, um, I have been selling on Etsy for about a year.';

test('the same words score perfect, whatever the punctuation and case', () => {
  const a = wordErrorRate(SPOKEN, 'okay so um i have been selling on etsy for about a year');
  assert.equal(a.wer, 0);
  assert.equal(a.recall, 1);
  assert.equal(a.precision, 1);
  assert.deepEqual([a.substitutions, a.deletions, a.insertions], [0, 0, 0]);
});

test('normalise folds case, punctuation, curly quotes and hyphens — and keeps fillers', () => {
  assert.deepEqual(normaliseSpeech('Okay, so…  UM — “twenty-four” ninety-nine!'), [
    'okay', 'so', 'um', 'twenty', 'four', 'ninety', 'nine',
  ]);
  // Every repetition of a filler is kept: the cutter needs each one to cut it.
  assert.deepEqual(normaliseSpeech('um um uh'), ['um', 'um', 'uh']);
  assert.deepEqual(normaliseSpeech('$24.99'), ['24', '99']);
  assert.deepEqual(normaliseSpeech("it's"), ["it's"]);
});

test('one wrong word is one substitution, and recall stays high', () => {
  const a = wordErrorRate('selling on Etsy', 'selling on eBay');
  assert.equal(a.substitutions, 1);
  assert.deepEqual([a.deletions, a.insertions], [0, 0]);
  assert.equal(a.wer, Number((1 / 3).toFixed(4)));
  assert.equal(a.recall, Number((2 / 3).toFixed(4)));
  assert.deepEqual(substitutedPairs(a), [['etsy', 'ebay']]);
});

test('a dropped filler is a deletion — the defect a word count hides', () => {
  const a = wordErrorRate('um I sell on Etsy', 'i sell on etsy');
  assert.equal(a.deletions, 1);
  assert.equal(a.substitutions, 0);
  assert.deepEqual(missingWords(a), ['um']);
  assert.equal(a.wer, Number((1 / 5).toFixed(4)));
});

test('a word nobody said is an insertion, and it costs precision', () => {
  const a = wordErrorRate('i sell on etsy', 'i sell on etsy right');
  assert.equal(a.insertions, 1);
  assert.equal(a.substitutions, 0);
  assert.equal(a.deletions, 0);
  assert.ok(a.precision < 1, `precision must drop for an invented word: ${formatWordErrorRate(a)}`);
});

test('NEGATIVE CONTROL: a transcript of the wrong speech scores badly', () => {
  // Same length, plausible English, nothing to do with what was said. If this
  // comes back green the metric is measuring nothing.
  const wrong = wordErrorRate(
    'selling on etsy for about a year',
    'buying a car from a man in leeds',
  );
  assert.ok(wrong.wer >= 0.8, `a transcript of different speech must score badly, got ${formatWordErrorRate(wrong)}`);
  assert.ok(wrong.recall <= 0.2, `recall must collapse on the wrong speech, got ${wrong.recall}`);
  assert.equal(wrong.hits, 0);
});

test('NEGATIVE CONTROL: the right words in the wrong order are not a good transcript', () => {
  const a = wordErrorRate('one two three four five six', 'six five four three two one');
  assert.ok(a.wer > 0.5, `reordered speech must not score as correct: ${formatWordErrorRate(a)}`);
  assert.ok(a.recall < 0.5, `recall must fall on a reordered transcript: ${a.recall}`);
});

test('NEGATIVE CONTROL: a half-transcript is half recall, and it is visible', () => {
  const a = wordErrorRate('i have been selling on etsy for about a year now', 'i have been selling on etsy');
  assert.equal(a.hits, 6);
  assert.equal(a.deletions, 5);
  assert.equal(a.recall, Number((6 / 11).toFixed(4)));
  assert.deepEqual(missingWords(a), ['for', 'about', 'a', 'year', 'now']);
});

test('WER can exceed 100% when the engine invents more than was said', () => {
  const a = wordErrorRate('etsy', 'etsy and tiktok and instagram and youtube');
  assert.ok(a.wer > 1, `invented speech must cost more than the whole clip: ${formatWordErrorRate(a)}`);
});

test('an empty answer over real speech is a total loss, not a perfect score', () => {
  const a = wordErrorRate('i sell on etsy', '');
  assert.equal(a.wer, 1);
  assert.equal(a.recall, 0);
  assert.equal(a.hypothesisWords, 0);
});
