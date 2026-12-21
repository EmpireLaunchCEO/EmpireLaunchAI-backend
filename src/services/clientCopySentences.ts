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
import { isSceneReorderInstruction } from './sceneReorderInstruction.js';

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

/** HER FIRST SENTENCE NEVER STARTS WITH A STRAY "I" (owner, Dec 11 — run 2fc964d9).
 *  The stored brief begins `"IAre you sick and tired of paying…"`. There is no English
 *  word "IAre": a capital `I` glued to a following capital letter is ours, not hers,
 *  and "I are you sick" must never be spoken. The weld is stripped before the text
 *  becomes copy — and before it is compared, so a stored plan that still carries the
 *  weld still matches her sentence. Pure. */
export function stripWeldPrefix(raw: unknown): string {
  return String(raw ?? '').replace(/^I(?=[A-Z])/, '');
}

/** AN ANSWER TO OUR QUESTION IS AN INSTRUCTION, NEVER COPY (owner, Dec 11 — run
 *  2fc964d9). Her chat turns in that run were "The second one", "TikTok" and "Black
 *  is fine" — answers to questions WE asked. The copy list carried them as sentences
 *  9 and 10 of her brief, so they were scheduled as ad copy, and their presence at the
 *  end of the list defeated the closing-CTA reservation (her "Joint today- go to
 *  EmpireLaunchAI.com" was then dropped). An option pick, a bare token, or a sentence
 *  made only of colours and answer filler is a SELECTION, and a selection is the
 *  contract for the video — never a line to say. Pure. */
const OPTION_PICK_RE = new RegExp(
  '^(?:(?:the|option|number|choice)\\s+)?' +
    '(?:first|second|third|fourth|fifth|sixth|last|1st|2nd|3rd|4th|5th|6th|[1-5]|[a-e])' +
    '(?:\\s+(?:one|option|choice|style|look|design|version|please|for\\s+me))?$',
  'i',
);

/** The words an ANSWER is made of: nothing that could carry a claim. */
const ANSWER_FILLER_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'be', 'yes', 'no', 'yep', 'nope', 'sure', 'ok',
  'okay', 'fine', 'good', 'great', 'perfect', 'nice', 'works', 'work', 'please', 'thanks',
  'thank', 'you', 'that', 'this', 'it', 'its', "it's", 'one', 'and', 'but', 'or', 'too',
  'as', 'well', 'sounds', 'sound', 'let', 'lets', "let's", 'use', 'using', 'go', 'with',
  'for', 'me', 'my', 'i', 'we', 'our', 'your', 'both', 'either', 'instead', 'prefer',
  'like', 'want', 'then', 'also', 'do', 'does', 'make', 'style', 'look', 'design',
  'version', 'option', 'choice', 'number', 'first', 'second', 'third', 'last', 'default',
]);

/** Colour names — a colour choice is a style instruction (it already has its own home
 *  in buildStyleGuidance), never a spoken line. */
const COLOUR_WORDS = new Set([
  'black', 'white', 'gray', 'grey', 'charcoal', 'navy', 'blue', 'red', 'green', 'teal',
  'purple', 'pink', 'orange', 'yellow', 'gold', 'golden', 'beige', 'cream', 'silver',
  'brown', 'maroon', 'dark', 'light', 'bright', 'pastel', 'neon', 'bold', 'subtle',
]);

/** THE REPLIES WE ASK FOR (owner, Dec 18 — live 30s/15s plans). The consultant chat
 *  asks the client a handful of questions: which platform, where the captions sit,
 *  which style, a length change, a CTA confirmation. A reply to one of those is an
 *  INSTRUCTION about the video, never copy to speak — however many words it takes.
 *  These are the closed shapes such a reply has. */
const PLATFORM_ANSWER_RE = /^(?:tiktok|instagram(?:\s+reels?)?|youtube(?:\s+shorts?)?|facebook|snapchat)$/i;
const CAPTION_POSITION_RE = /^(?:top|bottom|middle|center|spread\s+down(?:\s+the\s+frame)?)$/i;
export const DELEGATION_ANSWER_RE = /^(?:you|u)\s+(?:pick|choose|decide|select|call\s+it)\b/i;
const LENGTH_CHANGE_ANSWER_RE = /\b(?:change[ds]?|switch(?:ed)?|set|make\s+it|shorten(?:ed)?|cut|trim(?:med)?)\b.*\b\d+\s*(?:seconds?|secs?|minutes?|mins?)\b/i;
const BARE_LENGTH_RE = /^(?:to\s+)?\d+\s*(?:seconds?|secs?|minutes?|mins?)$/i;
const CTA_CONFIRM_ANSWER_RE = /^(?:join\s+(?:today|now|us)|yes|no|sure|ok|okay|perfect|sounds\s+good|that(?:'s|\s+is)\s+fine|looks\s+good)$/i;

/** TRUE when this text is a reply to a question we asked — a platform, a caption
 *  position, a style pick ("You pick - it's for a creation platform"), a length
 *  change ("I changed this to 15 seconds"), a CTA confirmation ("Join today").
 *  Such a reply is an instruction about the video and may never be spoken. Pure. */
export function isAnswerPhrase(raw: unknown): boolean {
  const key = sentenceKey(raw);
  if (!key) return false;
  // A CHAT INSTRUCTION TO REORDER SCENES IS AN INSTRUCTION, NEVER COPY (owner, Dec 21):
  // "Switch scene 2 and 3" was accepted as one of her lines, listed under "lines that
  // won't fit" and took copy room, pushing "You can spend hundreds doing that." out.
  if (isSceneReorderInstruction(key)) return true;
  return (
    PLATFORM_ANSWER_RE.test(key) ||
    CAPTION_POSITION_RE.test(key) ||
    DELEGATION_ANSWER_RE.test(key) ||
    LENGTH_CHANGE_ANSWER_RE.test(key) ||
    BARE_LENGTH_RE.test(key) ||
    CTA_CONFIRM_ANSWER_RE.test(key)
  );
}

/** TRUE when this text is an ANSWER to a question we asked — an option pick, a bare
 *  token, a reply to one of the consultant's questions, or a colour/filler-only
 *  sentence. Such a turn is an instruction about the video and may never be spoken.
 *  Pure. */
export function isClientAnswerInstruction(raw: unknown): boolean {
  const key = sentenceKey(raw);
  if (!key) return false;
  // A bare token ("TikTok", "B") is a selection, not a sentence.
  if (!key.includes(' ')) return true;
  if (OPTION_PICK_RE.test(key)) return true;
  if (isAnswerPhrase(key)) return true;
  const words = key.split(' ').filter(Boolean);
  if (words.every((w) => ANSWER_FILLER_WORDS.has(w) || COLOUR_WORDS.has(w))) return true;
  return false;
}

/** Words a sentence cannot end on — a strip that leaves one of these behind has cut
 *  INTO her sentence, not after it. */
const DANGLING_END_WORDS = new Set([
  'to', 'the', 'a', 'an', 'and', 'or', 'but', 'for', 'on', 'at', 'in', 'of', 'with', 'by',
  'from', 'is', 'are', 'was', 'were', 'be', 'my', 'your', 'our', 'their', 'his', 'her',
  'its', 'this', 'that', 'than', 'then', 'so', 'if', 'as', 'into', 'about', 'like', 'per',
  'via', 'vs', 'plus', 'also', 'very', 'just', 'we', 'you', 'they', 'i',
]);

function foldText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function endsDangling(text: string): boolean {
  const words = foldText(text).toLowerCase().split(' ').filter(Boolean);
  if (!words.length) return true;
  const last = (words[words.length - 1] as string).replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9'.-]+$/, '');
  if (!last) return true;
  return DANGLING_END_WORDS.has(last);
}

/** STRIP A WELDED CHAT ANSWER OFF HER SENTENCE (owner, Dec 18 — live 30s/15s plans).
 *  Her brief's closing line was stored with her chat replies welded onto it:
 *  "Join today- go to EmpireLaunchAI.com TikTok Bottom You pick - it's for a creation
 *  platform I changed this to 15 seconds Join Today". That is her sentence plus the
 *  ANSWERS she gave to our questions, and it was accepted as one sentence of her copy
 *  — so the video spoke "TikTok Bottom You pick…" and her real closing line was lost.
 *
 *  A trailing run of answer replies (the conversation turns `answerTurns`, or any
 *  closed-dictionary answer phrase) is stripped off, repeatedly, until what remains
 *  is her sentence. A bare platform name only counts as a weld when it directly
 *  follows her site ("….com TikTok"). A strip that would leave her sentence ending on
 *  a dangling word is refused. Pure. */
export function stripWeldedAnswerSuffix(raw: unknown, answerTurns: string[] = []): string {
  let text = foldText(raw);
  const turns = answerTurns
    .map((t) => foldText(t))
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);
  for (let pass = 0; pass < 8; pass++) {
    const lower = text.toLowerCase();
    let stripped = '';
    for (const turn of turns) {
      if (lower.length > turn.length + 1 && lower.endsWith(` ${turn.toLowerCase()}`)) {
        stripped = text.slice(0, text.length - turn.length).trim();
        break;
      }
    }
    if (!stripped) {
      const words = text.split(' ').filter(Boolean);
      for (let k = 1; k < words.length; k++) {
        const tail = words.slice(words.length - k).join(' ');
        if (!isAnswerPhrase(tail)) continue;
        if (PLATFORM_ANSWER_RE.test(sentenceKey(tail))) {
          const before = words[words.length - k - 1] ?? '';
          if (!before.includes('.')) continue;
        }
        stripped = words.slice(0, words.length - k).join(' ').trim();
        break;
      }
    }
    if (!stripped || endsDangling(stripped)) break;
    text = stripped;
  }
  return text;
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
    // The stray "I" welded to her first word is stripped here, at the one place a
    // sentence is born, so every consumer reads the same sentence (owner, Dec 11).
    const s = stripWeldPrefix(src.slice(start, end).replace(/\s+/g, ' ').trim());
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
  return stripWeldPrefix(String(raw ?? ''))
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
  // THE REPLIES SHE GAVE TO OUR QUESTIONS (owner, Dec 18): a chat answer welded onto
  // the end of her brief's last sentence ("Join today- go to EmpireLaunchAI.com TikTok
  // Bottom You pick - it's for a creation platform") is stripped before the sentence
  // is accepted — see stripWeldedAnswerSuffix.
  const answerTurns = (input.conversation ?? [])
    .filter((turn) => turn?.role === 'user' && typeof turn?.content === 'string')
    .map((turn) => String(turn.content))
    .filter((content) => isClientAnswerInstruction(content));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    for (const rawSentence of splitClientSentences(src)) {
      const sentence = stripWeldedAnswerSuffix(rawSentence, answerTurns);
      const key = sentenceKey(sentence);
      if (!key || seen.has(key)) continue;
      if (sentenceWordCount(sentence) < minWords) continue;
      if (isFormatAskText(sentence)) continue;
      // AN ANSWER IS AN INSTRUCTION, NEVER COPY (owner, Dec 11 — run 2fc964d9):
      // "The second one", "TikTok", "Black is fine" are selections, not lines.
      if (isClientAnswerInstruction(sentence)) continue;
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
 *  reordered to make a CTA out of a middle sentence. Pure.
 *
 *  THE RESERVATION SURVIVES JUNK IT CANNOT CLASSIFY (owner, Dec 11 — run 2fc964d9):
 *  that row's copy ended with "The second one" and "Black is fine", so no CTA was
 *  found at the end and the reservation silently did nothing — her closing line was
 *  then dropped. A trailing ANSWER (a selection, not copy — see
 *  isClientAnswerInstruction) no longer counts as "her copy continues after the CTA",
 *  so the reservation still finds her closing line. A trailing sentence that IS her
 *  copy still defeats it, because promoting a middle sentence would reorder her words. */
export function closingCtaIndex(
  sentences: string[],
  identity: string[] = [],
  opts: { isJunk?: (sentence: string) => boolean } = {},
): number | undefined {
  const clean = sentences.filter((s) => sentenceKey(s).length > 0);
  if (!clean.length) return undefined;
  const tokens = [...identity, ...extractClientIdentity(clean.join(' '))];
  const isJunk = opts.isJunk ?? isClientAnswerInstruction;
  for (let i = clean.length - 1; i >= 0; i--) {
    if (!isClientCtaSentence(clean[i], tokens)) continue;
    // Everything after it must also qualify, or be junk that is not her copy at all.
    const tailAllQualify = clean.slice(i + 1).every((s) => isClientCtaSentence(s, tokens) || isJunk(s));
    return tailAllQualify ? i : undefined;
  }
  return undefined;
}

/** A sentence that states what she SELLS: a number, or one of these. */
export const OFFER_RE = /\b(gives?|gives you|plus|unlimited|includes?|comes with|a month|per month|a week|per week|every month|every week|each month|for \$|costs?|price|plan|faceless|edits?)\b/i;

/** A figure inside a sentence — digits or a number word ("60", "sixty"). */
const OFFER_NUMBER_RE = /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|dozen|half)\b/i;

/** HER OFFER — the sentence that says what she sells — or undefined. Never her
 *  opening and never her closing CTA; the sentence carrying a number (a count, a
 *  price) is preferred over one that only carries an offer word. Pure. */
export function primaryOfferIndex(sentences: string[], ctaIdx?: number): number | undefined {
  const clean = (sentences ?? []).filter((s) => sentenceKey(s).length > 0);
  const candidates: number[] = [];
  clean.forEach((s, i) => {
    if (i === 0 || i === ctaIdx) return;
    if (OFFER_RE.test(s) || OFFER_NUMBER_RE.test(s)) candidates.push(i);
  });
  return candidates.find((i) => OFFER_NUMBER_RE.test(clean[i] as string)) ?? candidates[0];
}

export interface SentenceFit {
  /** Whole sentences assigned to each scene, in her order. */
  byScene: string[][];
  spoken: string[];
  /** Sentences that did not fit — dropped WHOLE, in her order. */
  dropped: string[];
  /** What was given its room first and can never appear in `dropped`: her opening
   *  sentence, her OFFER (what she sells), and her closing CTA when her copy has one. */
  reserved: { opening?: string; offer?: string; cta?: string };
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
  const reserved: { opening?: string; offer?: string; cta?: string } = {};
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
  const keep = new Set<number>();
  /** Which scene each kept sentence of hers speaks in — read back in her order. */
  const slotOf = new Map<number, number>();

  // HER FIRST SENTENCE — her hook — is spoken whatever the budget says.
  const opening = clean[0] as string;
  keep.add(0);
  slotOf.set(0, 0);
  reserved.opening = opening;
  room[0] = (room[0] as number) - sentenceWordCount(opening);

  // HER CLOSING CTA — the line that says her site — is reserved before anything
  // else, in the last scene, so it is never the sentence that falls off the end.
  const ctaIdx = closingCtaIndex(clean, opts.identity ?? []);
  let cta: string | undefined;
  if (ctaIdx !== undefined && !keep.has(ctaIdx)) {
    cta = clean[ctaIdx] as string;
    keep.add(ctaIdx);
    slotOf.set(ctaIdx, lastSlot);
    reserved.cta = cta;
    room[lastSlot] = (room[lastSlot] as number) - sentenceWordCount(cta);
  } else if (ctaIdx !== undefined) {
    reserved.cta = clean[ctaIdx] as string;
  }

  // HER OFFER — the line that says what she SELLS — IS NEVER DROPPED (Dec 18). On her
  // own brief at 10s the condense gave up and this fallback dropped "EmpireLaunchAi
  // gives you 60 faceless videos a month, plus unlimited edits of your own videos."
  // whole, so the video pitched the pain and the CTA and never said what she sells.
  // Her offer sentence is given its room BEFORE any other middle sentence: it takes
  // the first scene that has room, and when no scene has room it takes the scene with
  // the most room (over its estimate rather than out of the video, as her opening
  // already does). Never in `dropped`.
  const offerIdx = primaryOfferIndex(clean, ctaIdx);
  if (offerIdx !== undefined && !keep.has(offerIdx)) {
    const offer = clean[offerIdx] as string;
    const words = sentenceWordCount(offer);
    keep.add(offerIdx);
    reserved.offer = offer;
    let slot = -1;
    for (let s = 0; s <= lastSlot; s++) {
      if ((room[s] as number) >= words) {
        slot = s;
        break;
      }
    }
    if (slot === -1) {
      slot = 0;
      for (let s = 1; s <= lastSlot; s++) {
        if ((room[s] as number) > (room[slot] as number)) slot = s;
      }
    }
    slotOf.set(offerIdx, slot);
    room[slot] = (room[slot] as number) - words;
  }

  // The middle of her copy fills whatever room is left, in her order.
  // HER ORDER IS KEPT ACROSS SCENES (owner, Dec 18 — live 15s plan): a middle sentence
  // may never land in a LATER scene than a sentence she wrote AFTER it. The reserved
  // offer and CTA are already placed, so a middle sentence is only allowed up to the
  // earliest scene any later sentence of hers sits in. On the live 15s brief this is
  // what stops "You can spend hundreds doing that." from being pushed into scene 3
  // behind the offer: it is placed at or before the offer, or dropped WHOLE.
  let cursor = 0;
  for (let i = 0; i < clean.length; i++) {
    if (keep.has(i)) continue;
    const sentence = clean[i] as string;
    const words = sentenceWordCount(sentence);
    let limit = lastSlot;
    for (const [j, placedSlot] of slotOf.entries()) if (j > i) limit = Math.min(limit, placedSlot);
    let slot = -1;
    for (let s = cursor; s <= limit; s++) {
      if ((room[s] as number) >= words) {
        slot = s;
        break;
      }
    }
    if (slot === -1) continue;
    slotOf.set(i, slot);
    room[slot] = (room[slot] as number) - words;
    cursor = slot;
  }

  // Every scene speaks its sentences in HER order — the reserved lines are placed by
  // index, not glued to the front or back of whatever else landed there.
  for (let s = 0; s <= lastSlot; s++) {
    byScene[s] = [...slotOf.entries()]
      .filter(([, slot]) => slot === s)
      .map(([i]) => i)
      .sort((a, b) => a - b)
      .map((i) => clean[i] as string);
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
  /** 1-based scene numbers that speak NOTHING because none of her whole sentences
   *  fitted them (strict mode only — a scene speaks one of hers or nothing). */
  silentScenes: number[];
  /** Lines the strict pass took OUT of a scene because they were not hers — the
   *  planner's own copy that used to be spoken beside her sentences. */
  removedLines: Array<{ scene: number; narration: string }>;
  /** Her opening sentence, her OFFER (what she sells) and her closing CTA — given
   *  their room FIRST, so they can never be in `dropped` (owner, Dec 11; offer Dec 18).
   *  `cta` is absent when her copy has none; `offer` when her copy states no offer. */
  reserved: { opening?: string; offer?: string; cta?: string };
}

/** THE POST-PLAN GUARANTEE. When a plan speaks the client's own copy, every line it
 *  speaks is WHOLE sentences of hers, in her order, within the length she chose.
 *  A line that is half a sentence ("IAre you sick and tired of paying for."), or a
 *  paraphrase welded to a CTA ("…plus Go to…"), is replaced by the whole sentence(s)
 *  it came from. Sentences that do not fit are dropped whole and returned in
 *  `dropped`, so the caller can record and name them. Protected lines (a dictated
 *  opening, the end-flash line) are never touched. Pure + idempotent.
 *
 *  STRICT MODE — A SCENE SPEAKS ONE OF HERS OR NOTHING (owner, Dec 11 — run 2fc964d9).
 *  That run's plan kept the PLANNER'S OWN LINES in scenes 2 and 3 ("Want the look
 *  clean and bold? Go to Empirelaunchai.com." / "If you're comparing options, pick
 *  The IAre you sick and tired of paying for.") while the record claimed only her
 *  sentences were spoken. In strict mode a scene that nothing of hers fits is left
 *  with NO line at all (and is named in `silentScenes`) instead of keeping the
 *  planner's copy, and a line that was not hers is named in `removedLines`. The
 *  planner never supplies narration on the Faceless path. */
export function enforceWholeClientSentences<S extends { narration?: string | null; duration?: number; sceneNumber?: number }>(
  script: S[],
  sentences: string[],
  opts: { wordsPerSec?: number; protect?: Array<string | null | undefined>; identity?: string[]; strict?: boolean } = {},
): WholeSentenceResult<S> {
  const strict = opts.strict === true;
  const clean = sentences.filter((s) => sentenceKey(s).length > 0);
  /** What the plan actually says, read back off it: every sentence of hers is either
   *  spoken or dropped, never both and never neither. */
  const report = (lines: S[]): { spoken: string[]; dropped: string[] } => {
    const spoken = clean.filter((s) => lines.some((sc) => narrationSpeaksSentence(sc.narration, s)));
    const dropped = clean.filter((s) => !spoken.some((sp) => sentenceKey(sp) === sentenceKey(s)));
    return { spoken, dropped };
  };
  if (!Array.isArray(script) || !script.length || !clean.length) {
    return { script, triggered: false, changedScenes: [], spoken: [], dropped: [], unassignedScenes: [], silentScenes: [], removedLines: [], reserved: {} };
  }
  const protectKeys = (opts.protect ?? [])
    .map((p) => sentenceKey(p))
    .filter((p) => p.length > 0);
  // A PROTECTED LINE IS THE PROTECTED TEXT, NOT A LINE THAT MENTIONS IT (owner, Dec 11 —
  // run 2fc964d9). The protected values are her dictated opening and her end-flash text
  // ("EmpireLaunchAI.com"). Matching them with `includes` shielded EVERY line that
  // happened to mention her site — including the planner's own "Want the look clean and
  // bold? Go to Empirelaunchai.com." — from the strict pass, so a line she never wrote
  // survived into the script she was about to approve. Protection is for the line that
  // IS that text (allowing the surrounding punctuation the planner may add), never for a
  // line that merely contains it.
  const isProtected = (scene: S): boolean => {
    const line = sentenceKey(scene.narration);
    if (!line) return false;
    return protectKeys.some((p) => line === p || line.replace(/[^a-z0-9]+/g, '') === p.replace(/[^a-z0-9]+/g, ''));
  };
  const protectedScenes = new Set<number>();
  script.forEach((scene, i) => {
    if (isProtected(scene)) protectedScenes.add(i);
  });
  // Is this plan speaking HER copy at all? If not, the planner wrote its own copy
  // and there is nothing of hers to make whole. In STRICT mode there is no such
  // escape: the caller has already established that her copy is the script, so a
  // scene that speaks something else speaks nothing.
  const derived = script.some(
    (scene, i) => !protectedScenes.has(i) && overlapClientSentences(scene.narration, clean).length > 0,
  );
  if (!derived && !strict) {
    return { script, triggered: false, changedScenes: [], ...report(script), unassignedScenes: [], silentScenes: [], removedLines: [], reserved: {} };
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
  // fitted in her order). IN STRICT MODE THERE IS NO "KEEPS ITS ORIGINAL LINE":
  // that is exactly how the planner's invented lines survived into scenes 2 and 3
  // of run 2fc964d9 while the record claimed only her sentences were spoken.
  const placed = new Set(fit.spoken.map(sentenceKey));
  const unassignedScenes: number[] = [];
  const silentScenes: number[] = [];
  const removedLines: Array<{ scene: number; narration: string }> = [];
  /** A line the plan was going to say that is NOT whole sentences of hers — the
   *  planner's own copy, or a weld of it onto half of hers. Named, never lost silently. */
  const noteRemoved = (sceneNumber: number, had: string): void => {
    if (had && !narrationIsWholeSentences(had, clean)) removedLines.push({ scene: sceneNumber, narration: had });
  };
  const next = script.map((scene, i) => {
    if (protectedScenes.has(i)) return scene;
    const sceneNumber = scene.sceneNumber ?? i + 1;
    const had = String(scene.narration ?? '').trim();
    const slotIndex = slots.indexOf(scene);
    const lines = fit.byScene[slotIndex] ?? [];
    if (!lines.length) {
      const room = Math.max(0, Math.floor((Number(scene.duration) || 0) * (opts.wordsPerSec ?? 3)));
      const rescue = clean.find((s) => !placed.has(sentenceKey(s)) && sentenceWordCount(s) <= room);
      if (!rescue) {
        if (strict) {
          // ONE OF HERS OR NOTHING: the scene keeps its picture and its length and
          // says nothing at all. The line it would have spoken is named, not lost
          // silently — it is the planner's own copy.
          silentScenes.push(sceneNumber);
          noteRemoved(sceneNumber, had);
          return had ? { ...scene, narration: '' } : scene;
        }
        unassignedScenes.push(sceneNumber);
        return scene;
      }
      placed.add(sentenceKey(rescue));
      const droppedIndex = fit.dropped.findIndex((d) => sentenceKey(d) === sentenceKey(rescue));
      if (droppedIndex !== -1) fit.dropped.splice(droppedIndex, 1);
      fit.spoken.push(rescue);
      noteRemoved(sceneNumber, had);
      return { ...scene, narration: rescue };
    }
    const narration = lines.join(' ');
    // The TEXT is compared, not just the folded key: a line that carries the stray
    // welded "I" ("IAre you sick and tired of paying…") folds to the same key as her
    // sentence, so a key-only comparison would leave "I are you sick" in the file and
    // let it be spoken. Her sentence is written exactly as she wrote it (owner, Dec 11).
    if (had === narration) return scene;
    noteRemoved(sceneNumber, had);
    return { ...scene, narration };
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
    silentScenes,
    removedLines,
    reserved: fit.reserved,
  };
}
