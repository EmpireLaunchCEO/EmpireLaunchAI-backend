/**
 * THE CLIENT'S COPY IS SPOKEN IN WHOLE SENTENCES (owner, Dec 11 — run e23c62c9).
 *
 * What that run did: her brief was her own ad copy — 8 sentences, ~110 words. The
 * inventory layer cut it into "components" at commas and at a 100-character ceiling,
 * so the planner was handed the HALVES of her sentences
 * (`"IAre you sick and tired of paying for."`, `"Save time and money."`) and spoke
 * them as whole lines: scene 1 stopped mid-thought, scene 2 lost "get more done
 * without doing a lot!", and scene 3 welded the CTA on with "plus Go to…".
 *
 * Two guarantees here, both deterministic and free (no LLM, no DB, no paid call):
 *
 *   1. A COMPONENT IS NEVER A FRAGMENT OF A CLIENT SENTENCE. The inventory only
 *      ever carries her WHOLE sentences (or a canonical token she named), so the
 *      planner is never handed half a sentence to speak.
 *
 *   2. THE PLANNER ONLY SPEAKS WHOLE SENTENCES FROM HER BRIEF. Narration is
 *      scheduled from her sentences, in her order, whole. A sentence that does not
 *      fit the length she picked is DROPPED WHOLE and named — never halved, never
 *      silently lost.
 *
 * These are pure functions over her own strings; every fixture in the suite is the
 * text this row actually stored.
 */

export interface ConversationTurnLike {
  role?: string;
  content?: unknown;
}

export interface ClientCopySources {
  brief?: string | null;
  conversation?: ConversationTurnLike[] | null;
  components?: string[] | null;
}

/** An ask about FORMAT (captions, on-screen text, fonts, aspect ratio) is an
 *  instruction about the video, never copy to speak. Her row carries
 *  "No captions except for EmpireLaunchAi.com at the end of the video" — that is
 *  a caption rule, and it must never become a spoken line. */
const FORMAT_ASK_RE = new RegExp(
  '\\b(?:captions?|subtitles?|on[-\\s]?screen\\s+text|text\\s+style|fonts?|typeface|' +
    'aspect\\s+ratio|resolution|frame\\s+rate|orientation|portrait|landscape|vertical|' +
    'horizontal|square\\s+video|no\\s+text|without\\s+text|no\\s+words)\\b',
  'i',
);

export function isFormatAskText(raw: unknown): boolean {
  const t = String(raw ?? '').trim();
  return !!t && FORMAT_ASK_RE.test(t);
}

/** The shortest phrase that counts as "half of her sentence" rather than a
 *  canonical token she named (a platform, a price, a one-word colour). */
const FRAGMENT_MIN_WORDS = 3;

/** A sentence ends at `.` `!` `?` (plus any closing quotes/brackets) followed by
 *  whitespace or the end of the text, or at a line break. A domain is NOT a
 *  boundary: in "go to EmpireLaunchAI.com" the dot is followed by a letter, so
 *  the site stays inside her sentence. */
export function splitClientSentences(text: unknown): string[] {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return [];
  const out: string[] = [];
  let start = 0;
  const flush = (end: number): void => {
    const s = src.slice(start, end).replace(/\s+/g, ' ').trim();
    if (s) out.push(s);
    start = end;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n') {
      flush(i + 1);
      continue;
    }
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;
    let j = i + 1;
    while (j < src.length && /[.!?]/.test(src[j] as string)) j++;
    while (j < src.length && /["'\u201d\u2019)\]]/.test(src[j] as string)) j++;
    if (j >= src.length) {
      flush(src.length);
      i = src.length;
      break;
    }
    if (/\s/.test(src[j] as string)) {
      flush(j);
      i = j - 1;
    }
  }
  flush(src.length);
  return out;
}

/** Comparison key: case, surrounding quotes, trailing punctuation, curly quotes and
 *  runs of whitespace folded away — so "Save time and money." and
 *  "save time and money" are the same sentence. */
export function sentenceKey(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^["'\s-]+/, '')
    .replace(/["'.,;:!?\s-]+$/, '');
}

function sentenceWords(raw: unknown): string[] {
  const key = sentenceKey(raw);
  return key ? key.split(' ').filter(Boolean) : [];
}

export function sentenceWordCount(raw: unknown): number {
  return sentenceWords(raw).length;
}

/** Every sentence of the client's own copy, in the order she wrote it, deduped.
 *  Format asks and chat residue are not copy (see isFormatAskText / isResidue). */
export function extractClientCopySentences(
  input: ClientCopySources,
  opts: { isResidue?: (sentence: string) => boolean; minWords?: number } = {},
): string[] {
  const minWords = opts.minWords ?? 3;
  const sources: string[] = [];
  if (input.brief) sources.push(String(input.brief));
  for (const turn of input.conversation ?? []) {
    if (turn?.role !== 'user' || typeof turn?.content !== 'string') continue;
    sources.push(turn.content);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    for (const sentence of splitClientSentences(src)) {
      const key = sentenceKey(sentence);
      if (!key || seen.has(key)) continue;
      if (sentenceWordCount(sentence) < minWords) continue;
      if (isFormatAskText(sentence)) continue;
      if (opts.isResidue?.(sentence)) continue;
      seen.add(key);
      out.push(sentence);
    }
  }
  return out;
}

/** The whole sentence of hers that `candidate` is only a PART of, or undefined.
 *  A fragment is a multi-word phrase (≥3 words) contained in one of her sentences
 *  without being the sentence itself: `"Save time and money."` inside
 *  `"Save time and money, get more done without doing a lot!"`. A canonical token
 *  she named ("TikTok", "$9.99") is not a fragment — it is a component. */
export function isFragmentOfClientSentence(
  candidate: unknown,
  sentences: string[],
): string | undefined {
  const key = sentenceKey(candidate);
  if (!key) return undefined;
  if (sentenceWordCount(candidate) < FRAGMENT_MIN_WORDS) return undefined;
  return sentences.find((s) => {
    const host = sentenceKey(s);
    return host !== key && host.includes(key);
  });
}

/** Longest run of consecutive words the two share. */
function longestCommonRun(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let best = 0;
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const carry = prev[j] as number;
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diag + 1;
        if ((prev[j] as number) > best) best = prev[j] as number;
      } else {
        prev[j] = 0;
      }
      diag = carry;
    }
  }
  return best;
}

/** Her sentences that this line is built from — whole, half, or paraphrased from
 *  the same words. This is how a line is caught being a FRAGMENT of her copy. */
export function overlapClientSentences(narration: unknown, sentences: string[]): string[] {
  const lineKey = sentenceKey(narration);
  if (!lineKey) return [];
  const lineWords = lineKey.split(' ').filter(Boolean);
  const out: string[] = [];
  for (const sentence of sentences) {
    const key = sentenceKey(sentence);
    if (!key || key === lineKey) continue;
    const words = key.split(' ').filter(Boolean);
    const contained = key.includes(lineKey) || lineKey.includes(key);
    const shortest = Math.min(words.length, lineWords.length);
    const run = contained ? shortest : longestCommonRun(words, lineWords);
    if (run >= FRAGMENT_MIN_WORDS + 1) out.push(sentence);
  }
  return out;
}

/** True when the line is made of nothing but whole sentences of hers (or says
 *  nothing at all). */
export function narrationIsWholeSentences(narration: unknown, sentences: string[]): boolean {
  const chunks = splitClientSentences(narration);
  if (!chunks.length) return true;
  const keys = new Set(sentences.map(sentenceKey));
  return chunks.every((c) => keys.has(sentenceKey(c)));
}

/** True when the line says one of her sentences IN FULL. */
export function narrationSpeaksSentence(narration: unknown, sentence: unknown): boolean {
  const key = sentenceKey(sentence);
  if (!key) return false;
  return sentenceKey(narration).includes(key);
}

export interface SentenceFit {
  /** Whole sentences assigned to each scene, in her order. */
  byScene: string[][];
  spoken: string[];
  /** Sentences that did not fit — dropped WHOLE, in her order. */
  dropped: string[];
}

/** SPEAKING TIME IS THE BUDGET (owner: "15 seconds means 15"). Her sentences are
 *  placed in her own order, each one WHOLE, into the room a scene actually has
 *  (3 spoken words a second — the same rate estimateNarrationRoom uses). A sentence
 *  that will not fit the scene moves to the next one; one that fits nowhere is
 *  dropped whole and returned in `dropped`. Pure. */
export function fitClientSentencesToScenes(
  sentences: string[],
  durations: number[],
  opts: { wordsPerSec?: number } = {},
): SentenceFit {
  const wps = opts.wordsPerSec && opts.wordsPerSec > 0 ? opts.wordsPerSec : 3;
  const byScene: string[][] = durations.map(() => []);
  const spoken: string[] = [];
  const dropped: string[] = [];
  if (!sentences.length || !durations.length) return { byScene, spoken, dropped: sentences.slice() };
  let index = 0;
  for (let scene = 0; scene < durations.length && index < sentences.length; scene++) {
    const duration = Number(durations[scene]);
    let room = Math.max(0, Math.floor((Number.isFinite(duration) ? duration : 0) * wps));
    while (index < sentences.length) {
      const sentence = sentences[index] as string;
      const words = sentenceWordCount(sentence);
      if (words === 0) {
        index++;
        continue;
      }
      if (words > room) break;
      byScene[scene]!.push(sentence);
      spoken.push(sentence);
      room -= words;
      index++;
    }
  }
  for (; index < sentences.length; index++) dropped.push(sentences[index] as string);
  return { byScene, spoken, dropped };
}

export interface WholeSentenceResult<S> {
  script: S[];
  /** True when the plan was speaking her copy and at least one line was not whole
   *  sentences — i.e. the defect this pass exists for was present. */
  triggered: boolean;
  /** 1-based scene numbers whose line changed. */
  changedScenes: number[];
  spoken: string[];
  dropped: string[];
  /** 1-based scene numbers left exactly as they were because nothing fit them. */
  unassignedScenes: number[];
}

/** THE POST-PLAN GUARANTEE. When a plan speaks the client's own copy, every line it
 *  speaks is WHOLE sentences of hers, in her order, within the length she chose.
 *  A line that is half a sentence ("IAre you sick and tired of paying for."), or a
 *  paraphrase welded to a CTA ("…plus Go to…"), is replaced by the whole sentence(s)
 *  it came from. Sentences that do not fit are dropped whole and returned in
 *  `dropped`, so the caller can record and name them. Protected lines (a dictated
 *  opening, the end-flash line) are never touched. Pure + idempotent. */
export function enforceWholeClientSentences<S extends { narration?: string | null; duration?: number; sceneNumber?: number }>(
  script: S[],
  sentences: string[],
  opts: { wordsPerSec?: number; protect?: Array<string | null | undefined> } = {},
): WholeSentenceResult<S> {
  const clean = sentences.filter((s) => sentenceKey(s).length > 0);
  /** What the plan actually says, read back off it: every sentence of hers is either
   *  spoken or dropped, never both and never neither. */
  const report = (lines: S[]): { spoken: string[]; dropped: string[] } => {
    const spoken = clean.filter((s) => lines.some((sc) => narrationSpeaksSentence(sc.narration, s)));
    const dropped = clean.filter((s) => !spoken.some((sp) => sentenceKey(sp) === sentenceKey(s)));
    return { spoken, dropped };
  };
  if (!Array.isArray(script) || !script.length || !clean.length) {
    return { script, triggered: false, changedScenes: [], spoken: [], dropped: [], unassignedScenes: [] };
  }
  const protectKeys = (opts.protect ?? [])
    .map((p) => sentenceKey(p))
    .filter((p) => p.length > 0);
  const isProtected = (scene: S): boolean => {
    const line = sentenceKey(scene.narration);
    if (!line) return false;
    return protectKeys.some((p) => line.includes(p));
  };
  const protectedScenes = new Set<number>();
  script.forEach((scene, i) => {
    if (isProtected(scene)) protectedScenes.add(i);
  });
  // Is this plan speaking HER copy at all? If not, the planner wrote its own copy
  // and there is nothing of hers to make whole.
  const derived = script.some(
    (scene, i) => !protectedScenes.has(i) && overlapClientSentences(scene.narration, clean).length > 0,
  );
  if (!derived) {
    return { script, triggered: false, changedScenes: [], ...report(script), unassignedScenes: [] };
  }
  const slots = script.filter((_, i) => !protectedScenes.has(i));
  const fit = fitClientSentencesToScenes(
    clean,
    slots.map((s) => Number(s.duration) || 0),
    opts,
  );
  // A scene that would be left with nothing to say keeps its original line rather
  // than creating a copy gap; if a later sentence still fits it, that sentence is
  // used instead (it can only help — the fit above already placed everything that
  // fitted in her order).
  const placed = new Set(fit.spoken.map(sentenceKey));
  const unassignedScenes: number[] = [];
  const next = script.map((scene, i) => {
    if (protectedScenes.has(i)) return scene;
    const slotIndex = slots.indexOf(scene);
    const lines = fit.byScene[slotIndex] ?? [];
    if (!lines.length) {
      const room = Math.max(0, Math.floor((Number(scene.duration) || 0) * (opts.wordsPerSec ?? 3)));
      const rescue = clean.find((s) => !placed.has(sentenceKey(s)) && sentenceWordCount(s) <= room);
      if (!rescue) {
        unassignedScenes.push(scene.sceneNumber ?? i + 1);
        return scene;
      }
      placed.add(sentenceKey(rescue));
      const droppedIndex = fit.dropped.findIndex((d) => sentenceKey(d) === sentenceKey(rescue));
      if (droppedIndex !== -1) fit.dropped.splice(droppedIndex, 1);
      fit.spoken.push(rescue);
      return { ...scene, narration: rescue };
    }
    const narration = lines.join(' ');
    return sentenceKey(narration) === sentenceKey(scene.narration) ? scene : { ...scene, narration };
  });
  const changedScenes = next
    .map((scene, i) => (scene === script[i] ? null : (scene.sceneNumber ?? i + 1)))
    .filter((n): n is number => n !== null);
  const result = changedScenes.length ? next : script;
  return {
    script: result,
    triggered: true,
    changedScenes,
    ...report(result),
    unassignedScenes,
  };
}
