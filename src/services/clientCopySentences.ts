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
 *   3. HER CLOSING CTA IS RESERVED FIRST AND NEVER DROPPED (owner, Dec 11). The
 *      15s fit dropped her LAST sentence — "Joint today- go to EmpireLaunchAI.com"
 *      — so the video never said her site, it only flashed it. The closing CTA is
 *      now given its room BEFORE anything else, so a copy that does not fit loses
 *      MIDDLE sentences and keeps her opening sentence and her closing CTA.
 *
 * These are pure functions over her own strings; every fixture in the suite is the
 * text this row actually stored.
 */

import { extractClientIdentity } from './requestedVisuals.js';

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

/** A call to action: the verbs a client uses to send someone to their site or
 *  their door. Matched on the folded key, so case and punctuation do not matter. */
const CTA_PHRASE_RE = new RegExp(
  '\\b(?:go\\s+to|goto|visit|check\\s+(?:us\\s+)?out|head\\s+to|shop\\s+(?:now|at)|sign\\s+up|' +
    'find\\s+us\\s+at|order\\s+(?:now|today|at)|buy\\s+(?:now|today|at)|book\\s+(?:now|today|at)|' +
    'get\\s+started|join\\s+(?:us|today|now)|link\\s+in\\s+bio|dm\\s+(?:us|me)|follow\\s+(?:us|me)|' +
    'subscribe|download\\s+(?:the\\s+app|now)|try\\s+it|start\\s+(?:today|now|free)|call\\s+(?:us|today)|' +
    'grab\\s+yours|shop\\s+the|www\\.|https?://)\\b',
  'i',
);

/** A domain inside her sentence ("EmpireLaunchAI.com", "www.bloomandco.com"). */
const DOMAIN_IN_SENTENCE_RE = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i;

/** "your go to platform" is a benefit, not a call to action — the word "to" after
 *  a possessive is not a verb. Folded away before the CTA verbs are looked for. */
function stripGoToIdiom(key: string): string {
  return key.replace(/\b(?:your|my|our|their|his|her|the|a)\s+go\s+to\b/g, 'go-to-platform');
}

/** TRUE when this sentence is a call to action: it names her SITE or her BUSINESS
 *  (owner, Dec 11 — "a sentence naming her site or business counts as CTA"), or it
 *  tells the viewer to do something ("go to…", "visit…", "sign up…", "link in bio").
 *  Pure. */
export function isClientCtaSentence(sentence: unknown, identity: string[] = []): boolean {
  const key = sentenceKey(sentence);
  if (!key) return false;
  const folded = stripGoToIdiom(key);
  if (DOMAIN_IN_SENTENCE_RE.test(folded)) return true;
  const tokens = identity.map(sentenceKey).filter((t) => t.length >= 4);
  if (tokens.some((t) => folded.includes(t))) return true;
  return CTA_PHRASE_RE.test(folded);
}

/** The index of her CLOSING CTA in her own copy, or undefined when she wrote none.
 *  Her identity (their site, the business name inside it) is read from her own
 *  words; a caller may hand in extra tokens. The CTA is only ever the LAST sentence
 *  she wrote, or a run of qualifying sentences at the end — her copy is never
 *  reordered to make a CTA out of a middle sentence. Pure. */
export function closingCtaIndex(sentences: string[], identity: string[] = []): number | undefined {
  const clean = sentences.filter((s) => sentenceKey(s).length > 0);
  if (!clean.length) return undefined;
  const tokens = [...identity, ...extractClientIdentity(clean.join(' '))];
  for (let i = clean.length - 1; i >= 0; i--) {
    if (!isClientCtaSentence(clean[i], tokens)) continue;
    // Everything after it must also qualify, or reserving it would move her copy.
    const tailAllQualify = clean.slice(i + 1).every((s) => isClientCtaSentence(s, tokens));
    return tailAllQualify ? i : undefined;
  }
  return undefined;
}

export interface SentenceFit {
  /** Whole sentences assigned to each scene, in her order. */
  byScene: string[][];
  spoken: string[];
  /** Sentences that did not fit — dropped WHOLE, in her order. */
  dropped: string[];
  /** What was given its room first and can never appear in `dropped`: her opening
   *  sentence, and her closing CTA when her copy has one. */
  reserved: { opening?: string; cta?: string };
}

/** SPEAKING TIME IS THE BUDGET (owner: "15 seconds means 15"). Her sentences are
 *  placed in her own order, each one WHOLE, into the room a scene actually has
 *  (3 spoken words a second — the same rate estimateNarrationRoom uses). A sentence
 *  that will not fit the scene moves to the next one; one that fits nowhere is
 *  dropped whole and returned in `dropped`. Pure.
 *
 *  HER OPENING AND HER CLOSING CTA COME FIRST (owner, Dec 11 — run e23c62c9). The
 *  old fit filled the scenes from the top and let the tail fall off, so the one
 *  sentence that sends the viewer to her site was the one thrown away: the video
 *  flashed her domain and never said it. Their room is now taken off the budget
 *  before a single middle sentence is placed — her first sentence in the first
 *  scene, her CTA in the last one — so a copy that is too long loses MIDDLE
 *  sentences and keeps both ends. Neither can ever appear in `dropped`. */
export function fitClientSentencesToScenes(
  sentences: string[],
  durations: number[],
  opts: { wordsPerSec?: number; identity?: string[] } = {},
): SentenceFit {
  const wps = opts.wordsPerSec && opts.wordsPerSec > 0 ? opts.wordsPerSec : 3;
  const byScene: string[][] = durations.map(() => []);
  const reserved: { opening?: string; cta?: string } = {};
  if (!sentences.length || !durations.length) {
    return { byScene, spoken: [], dropped: sentences.slice(), reserved };
  }
  const clean = sentences.filter((s) => sentenceWordCount(s) > 0);
  if (!clean.length) return { byScene, spoken: [], dropped: sentences.slice(), reserved };

  const lastSlot = durations.length - 1;
  const room = durations.map((d) => {
    const n = Number(d);
    return Math.max(0, Math.floor((Number.isFinite(n) ? n : 0) * wps));
  });
  const middles: string[][] = durations.map(() => []);
  const keep = new Set<number>();

  // HER FIRST SENTENCE — her hook — is spoken whatever the budget says.
  const opening = clean[0] as string;
  keep.add(0);
  reserved.opening = opening;
  room[0] = (room[0] as number) - sentenceWordCount(opening);

  // HER CLOSING CTA — the line that says her site — is reserved before anything
  // else, in the last scene, so it is never the sentence that falls off the end.
  const ctaIdx = closingCtaIndex(clean, opts.identity ?? []);
  let cta: string | undefined;
  if (ctaIdx !== undefined && !keep.has(ctaIdx)) {
    cta = clean[ctaIdx] as string;
    keep.add(ctaIdx);
    reserved.cta = cta;
    room[lastSlot] = (room[lastSlot] as number) - sentenceWordCount(cta);
  } else if (ctaIdx !== undefined) {
    reserved.cta = clean[ctaIdx] as string;
  }

  // The middle of her copy fills whatever room is left, in her order.
  let cursor = 0;
  for (let i = 0; i < clean.length; i++) {
    if (keep.has(i)) continue;
    const sentence = clean[i] as string;
    const words = sentenceWordCount(sentence);
    let slot = -1;
    for (let s = cursor; s <= lastSlot; s++) {
      if ((room[s] as number) >= words) {
        slot = s;
        break;
      }
    }
    if (slot === -1) continue;
    middles[slot]!.push(sentence);
    room[slot] = (room[slot] as number) - words;
    cursor = slot;
  }

  for (let s = 0; s <= lastSlot; s++) {
    const lines = [...(middles[s] as string[])];
    if (s === 0) lines.unshift(opening);
    if (cta && s === lastSlot) lines.push(cta);
    byScene[s] = lines;
  }

  // What is spoken and what is dropped is read back off the placement, in her
  // order, so every sentence of hers is exactly one of the two.
  const placedKeys = new Set(byScene.flat().map(sentenceKey));
  const spoken = clean.filter((s) => placedKeys.has(sentenceKey(s)));
  const dropped = clean.filter((s) => !placedKeys.has(sentenceKey(s)));
  return { byScene, spoken, dropped, reserved };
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
  /** Her opening sentence and her closing CTA — given their room FIRST, so they can
   *  never be in `dropped` (owner, Dec 11). `cta` is absent when her copy has none. */
  reserved: { opening?: string; cta?: string };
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
  opts: { wordsPerSec?: number; protect?: Array<string | null | undefined>; identity?: string[] } = {},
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
    return { script, triggered: false, changedScenes: [], spoken: [], dropped: [], unassignedScenes: [], reserved: {} };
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
    return { script, triggered: false, changedScenes: [], ...report(script), unassignedScenes: [], reserved: {} };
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
    reserved: fit.reserved,
  };
}
