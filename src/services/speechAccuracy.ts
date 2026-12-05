/**
 * How wrong is our transcript?
 *
 * Every EDIT caption inherits whatever the speech engine heard, and until now
 * the only number anybody had was "words.length >= 1" — an assertion that passes
 * on a transcript that lost nine words out of ten. This module is the measurement
 * that replaces it: normalise both sides, align them, and count the edits.
 *
 *   WER = (substitutions + deletions + insertions) / reference words
 *
 * Recall is the number that matters for captions and for the cutter: of the words
 * actually spoken, how many did we get back at all? A transcript can have a fine
 * WER and still drop the filler words the cutter exists to remove — which is
 * exactly the defect a word count cannot see.
 */

export interface WordAlignment {
  /** What was spoken, normalised. */
  reference: string[];
  /** What the engine came back with, normalised. */
  hypothesis: string[];
  substitutions: number;
  deletions: number;
  insertions: number;
  /** Words that matched in place (reference length - substitutions - deletions). */
  hits: number;
  referenceWords: number;
  hypothesisWords: number;
  /** (S + D + I) / reference words. 0 = perfect. Can exceed 1. */
  wer: number;
  /** hits / reference words — how much of the speech we recovered. */
  recall: number;
  /** hits / hypothesis words — how much of what we returned was real. */
  precision: number;
}

/**
 * Reduce speech to the tokens a transcript can honestly be compared on.
 *
 * Case and punctuation are not information about what was said: "Etsy," and
 * "etsy" are the same word. Curly quotes are folded, currency and percent signs
 * are dropped rather than guessed at (a script for a speech fixture is written in
 * the spoken form — "twenty-four ninety-nine" — so a price is compared on the
 * words the voice actually says), and a repeated word is kept once per repetition
 * because the cutter needs every repetition to cut it.
 */
export function normaliseSpeech(text: string): string[] {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02bc]/g, "'")   // curly apostrophes → straight
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[$€£%]/g, ' ')
    .replace(/[^\p{L}\p{N}'\s-]+/gu, ' ')      // punctuation → space
    .replace(/-/g, ' ')                        // "twenty-four" is two words however it is spelled
    .toLowerCase()
    .split(/\s+/)
    .map(t => t.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

/**
 * Align a hypothesis against a reference and count substitutions, deletions and
 * insertions (Levenshtein, unit costs, back-traced so the counts are real rather
 * than a distance with the composition guessed).
 */
export function wordErrorRate(reference: string | string[], hypothesis: string | string[]): WordAlignment {
  const ref = Array.isArray(reference) ? reference : normaliseSpeech(reference);
  const hyp = Array.isArray(hypothesis) ? hypothesis : normaliseSpeech(hypothesis);

  const n = ref.length;
  const m = hyp.length;
  // dp[i][j] = edits to turn ref[0..i) into hyp[0..j)
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j - 1] + cost, // match or substitute
        dp[i - 1][j] + 1,        // deletion (spoken, not returned)
        dp[i][j - 1] + 1,        // insertion (returned, never spoken)
      );
    }
  }

  let i = n;
  let j = m;
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  let hits = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[i - 1] === hyp[j - 1]) hits += 1;
      else substitutions += 1;
      i -= 1;
      j -= 1;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      deletions += 1;
      i -= 1;
    } else {
      insertions += 1;
      j -= 1;
    }
  }

  const wer = n === 0 ? (m === 0 ? 0 : 1) : (substitutions + deletions + insertions) / n;
  return {
    reference: ref,
    hypothesis: hyp,
    substitutions,
    deletions,
    insertions,
    hits,
    referenceWords: n,
    hypothesisWords: m,
    wer: Number(wer.toFixed(4)),
    recall: n === 0 ? 1 : Number((hits / n).toFixed(4)),
    precision: m === 0 ? (n === 0 ? 1 : 0) : Number((hits / m).toFixed(4)),
  };
}

/** The words spoken that never came back, in order — the deletion list. */
export function missingWords(alignment: WordAlignment): string[] {
  const { reference: ref, hypothesis: hyp } = alignment;
  const n = ref.length;
  const m = hyp.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j - 1] + cost, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
    }
  }

  const missing: string[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      i -= 1;
      j -= 1;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      missing.push(ref[i - 1]);
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return missing.reverse();
}

/** The words heard INSTEAD of the ones spoken, as [spoken, heard] pairs. */
export function substitutedPairs(alignment: WordAlignment): Array<[string, string]> {
  const { reference: ref, hypothesis: hyp } = alignment;
  const n = ref.length;
  const m = hyp.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j - 1] + cost, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
    }
  }

  const pairs: Array<[string, string]> = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[i - 1] !== hyp[j - 1]) pairs.push([ref[i - 1], hyp[j - 1]]);
      i -= 1;
      j -= 1;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return pairs.reverse();
}

/** One line for the log and for the report. */
export function formatWordErrorRate(a: WordAlignment): string {
  return `WER ${(a.wer * 100).toFixed(1)}% (S=${a.substitutions} D=${a.deletions} I=${a.insertions}) ` +
    `recall ${(a.recall * 100).toFixed(1)}% precision ${(a.precision * 100).toFixed(1)}% ` +
    `over ${a.referenceWords} spoken → ${a.hypothesisWords} returned`;
}
