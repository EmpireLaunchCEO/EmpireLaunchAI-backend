/**
 * CONDENSE TO FIT (owner, Dec 18 — /home/team/shared/CONDENSE-TO-FIT.md).
 *
 * Owner's words: "if its to long for the 15 seconds… then it needs to take what I'm
 * saying and just make it shorter so it fits… it could change some words around, if it
 * did make it sound stupid." And: "I don't want a whole scene with nothing but a photo."
 *
 * Until now a Faceless plan whose copy was longer than the length she picked DROPPED her
 * longer sentences whole and named them (clientCopySentences.ts). On her own brief at 10s
 * and 15s that dropped THE OFFER — "EmpireLaunchAi gives you 60 faceless videos a month,
 * plus unlimited edits of your own videos." — so the video pitched the pain and the CTA
 * and never said what she sells.
 *
 * This is the alternative: when her copy does not fit, WRITE A SHORTER SCRIPT that still
 * lands the hook, the offer and her closing CTA, inventing nothing, and where every scene
 * speaks. It is writing, not trimming: one model call writes the short script, a second
 * call judges whether it says the same thing as well as her original and rewrites it if
 * not. Between and after them, DETERMINISTIC GUARDS decide what may be shown to her:
 *
 *   1. every scene speaks — one line per scene, none empty;
 *   2. her closing CTA is verbatim and last;
 *   3. nothing invented — no number she did not write, no claim word she did not write,
 *      no brand or product name she did not write;
 *   4. the offer survives — every number and the brand from her offer sentence, and its
 *      key words;
 *   5. her order stays — each line is anchored to a sentence of hers and the anchors
 *      never go backwards;
 *   6. not stupid — every sentence is complete (ends in . ! ?, starts like a sentence,
 *      no trailing fragment word, no ellipsis, no dash-welded sentences);
 *   7. each line fits its scene (3 spoken words a second, the same rate the whole-sentence
 *      fit uses).
 *
 * Only a script that passes the guards AND the quality pass is returned as `ok`. Anything
 * else returns ok:false with the reasons, and the caller keeps her whole sentences (what
 * the pipeline did before) — a script that fits but is wrong is never shown to her.
 *
 * Zero media calls. Pure guards, exported so a $0 fixture can assert them.
 */

import {
  OFFER_RE,
  closingCtaIndex,
  isAnswerPhrase,
  isClientAnswerInstruction,
  sentenceKey,
  splitClientSentences,
  stripWeldedAnswerSuffix,
} from './clientCopySentences.js';
import { extractClientIdentity } from './requestedVisuals.js';

/** The same speaking rate the whole-sentence fit uses (clientCopySentences.ts). */
export const CONDENSE_WORDS_PER_SEC = 3;

/** How many times a guard-breaking rewrite is sent back to the editor with its failures. */
export const MAX_CONDENSE_REPAIRS = 2;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'so', 'if', 'then', 'than', 'that', 'this', 'these',
  'those', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did',
  'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'may', 'might', 'must',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'into', 'over', 'about',
  'up', 'out', 'off', 'down', 'not', 'no', 'yes', 'you', 'your', 'yours', 'i', 'me', 'my',
  'mine', 'we', 'us', 'our', 'ours', 'they', 'them', 'their', 'it', 'its', "it's", 'he',
  'she', 'his', 'her', 'all', 'any', 'each', 'every', 'more', 'most', 'much', 'many', 'lot',
  'get', 'gets', 'got', 'just', 'too', 'very', 'also', 'there', 'here', 'what', 'when',
  'who', 'how', 'why', 'which', 'one', 'ones', 'own', 'plus', 'without', 'doing', 'done',
]);

/** Words a sentence cannot end on — if it does, it trailed off. */
const TRAILING_FRAGMENT_WORDS = new Set([
  'of', 'for', 'and', 'or', 'but', 'to', 'with', 'the', 'a', 'an', 'in', 'on', 'at', 'by',
  'from', 'as', 'that', 'this', 'is', 'are', 'was', 'were', 'be', 'been', 'than', 'then',
  'if', 'so', 'because', 'when', 'while', 'which', 'who', 'whose', 'into', 'over', 'about',
  'after', 'before', 'under', 'between', 'through', 'your', 'my', 'our', 'their', 'his',
  'her', 'its', "it's", 'plus', 'also', 'very', 'just', 'like', 'per', 'via', 'vs',
]);

/**
 * "…doing that." IS A COMPLETE SENTENCE (Dec 18). A closing "that"/"this" is only a
 * dangling determiner or conjunction after a noun or a reporting verb ("the video
 * that", "I think that"); after an object-taking verb it is the object of the sentence
 * ("You can spend hundreds doing that."). Reporting verbs stay on the fragment list.
 */
const REPORTING_VERBS = new Set([
  'think', 'thinks', 'thought', 'believe', 'believes', 'believed', 'say', 'says', 'said',
  'mean', 'means', 'meant', 'feel', 'feels', 'felt', 'hope', 'hopes', 'hoped', 'wish',
  'wishes', 'wished', 'suppose', 'supposes', 'supposed', 'guess', 'guesses', 'guessed',
  'assume', 'assumes', 'assumed', 'ensure', 'ensures', 'ensured', 'suggest', 'suggests',
  'suggested', 'pretend', 'pretends', 'pretended',
]);
const OBJECT_TAKING_VERBS = new Set([
  'do', 'does', 'did', 'done', 'doing', 'want', 'wants', 'wanted', 'need', 'needs',
  'needed', 'like', 'likes', 'liked', 'love', 'loves', 'loved', 'hate', 'hates', 'hated',
  'get', 'gets', 'got', 'gotten', 'getting', 'have', 'has', 'had', 'having', 'make',
  'makes', 'made', 'making', 'buy', 'buys', 'bought', 'try', 'tries', 'tried', 'use',
  'uses', 'used', 'using', 'keep', 'keeps', 'kept', 'find', 'finds', 'found', 'spend',
  'spends', 'spent', 'spending', 'take', 'takes', 'took', 'taken', 'pay', 'pays', 'paid',
  'paying', 'give', 'gives', 'gave', 'given', 'show', 'shows', 'showed', 'tell', 'tells',
  'told', 'watch', 'watches', 'watched', 'avoid', 'avoids', 'avoided', 'fix', 'fixes',
  'fixed', 'start', 'starts', 'started', 'stop', 'stops', 'stopped', 'handle', 'handles',
  'handled', 'run', 'runs', 'ran', 'sell', 'sells', 'sold', 'offer', 'offers', 'offered',
  'know', 'knows', 'knew', 'known', 'see', 'sees', 'saw', 'seen', 'notice', 'notices',
  'noticed', 'expect', 'expects', 'expected', 'achieve', 'achieves', 'achieved',
]);

/** Does a closing "that"/"this" stand as the object of the verb before it? */
function endsAsPronounObject(prevWord: string): boolean {
  const w = String(prevWord ?? '').toLowerCase().replace(/[^a-z']/g, '');
  if (!w || REPORTING_VERBS.has(w)) return false;
  if (OBJECT_TAKING_VERBS.has(w)) return true;
  return w.length >= 5 && /(ing|ed)$/.test(w); // "doing", "wanted", "accomplished"
}

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7',
  eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', fifteen: '15', twenty: '20',
  thirty: '30', forty: '40', fifty: '50', sixty: '60', seventy: '70', eighty: '80',
  ninety: '90', hundred: '100', thousand: '1000', million: '1000000', billion: '1000000000',
  dozen: '12', half: '0.5',
};

/** Marketing claims that may only appear if SHE wrote them. Lowercased substrings. */
const CLAIM_TERMS = [
  'free', 'guarantee', 'guaranteed', 'money-back', 'money back', 'discount', 'bonus',
  'risk-free', 'risk free', 'no credit card', 'cancel anytime', 'cancel any time',
  'instant', 'instantly', 'fastest', 'cheapest', 'best', '#1', 'number one', 'proven',
  'award-winning', 'award winning', 'limited time', 'act now', 'today only', 'trial',
  'double', 'half price', '% off', 'save up to', 'lifetime', 'forever', 'unlimited',
  'no cost', 'lowest', 'top-rated', 'trusted by', 'thousands of', 'millions of',
];

// OFFER_RE (a sentence that states what she SELLS) is shared with the whole-sentence
// fit so the condense guards and the fallback agree on what her offer is.

/** Spoken words in a line: whitespace tokens that carry a letter or digit. */
export function spokenWordCount(line: unknown): number {
  return String(line ?? '')
    .trim()
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w)).length;
}

/** HER COPY AS THE CONDENSE MAY READ IT (owner, Dec 18 — live 30s/15s plans). A chat
 *  answer welded onto one of her sentences ("Join today- go to EmpireLaunchAI.com
 *  TikTok Bottom You pick - it's for a creation platform") is stripped off before the
 *  sentence is accepted, and a sentence that IS an answer ("You pick - it's for a
 *  creation platform", "I changed this to 15 seconds", "Join Today") is never her copy
 *  — otherwise her real closing line is lost and the answer becomes an "offer" (the
 *  number in "I changed this to 15 seconds" made the whole condense refuse). Pure. */
export function cleanCondenseSentences(sentences: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of sentences ?? []) {
    const sentence = stripWeldedAnswerSuffix(String(raw ?? ''));
    const key = sentenceKey(sentence);
    if (!key || seen.has(key)) continue;
    if (isClientAnswerInstruction(sentence)) continue;
    seen.add(key);
    out.push(sentence);
  }
  return out;
}

/** How many words each scene has room for at 3 words a second. */
export function sceneWordRooms(durations: number[], wordsPerSec = CONDENSE_WORDS_PER_SEC): number[] {
  const wps = wordsPerSec > 0 ? wordsPerSec : CONDENSE_WORDS_PER_SEC;
  return durations.map((d) => {
    const n = Number(d);
    return Math.max(0, Math.floor((Number.isFinite(n) ? n : 0) * wps));
  });
}

export interface BudgetOverrun { scene: number; words: number; room: number; over: number; line: string }

/** The word-budget overruns in a guard failure list, read from the guard's own words. */
export function budgetOverruns(failures: string[]): BudgetOverrun[] {
  const out: BudgetOverrun[] = [];
  for (const f of failures ?? []) {
    const m = /^scene (\d+) has (\d+) words but room for (\d+) in [\d.]+s: "(.*)"$/.exec(String(f ?? '').trim());
    if (!m) continue;
    const words = Number(m[2]);
    const room = Number(m[3]);
    out.push({ scene: Number(m[1]), words, room, over: words - room, line: m[4] ?? '' });
  }
  return out;
}

/** TRUE when the ONLY thing wrong with a candidate is one or two words over a scene's
 *  budget — the case a repair can fix. Dec 18, her live 10s plan: scene 2 was 13 words
 *  for a 12-word scene ("Empire Launch AI gives you 60 faceless videos a month, plus
 *  unlimited Editing."), the shortening was given up instead of asking for one word
 *  less, and the fallback then dropped her offer from the video. */
export function isNearBudgetOnly(failures: string[]): boolean {
  const list = (failures ?? []).filter((f) => String(f ?? '').trim().length > 0);
  if (!list.length) return false;
  const over = budgetOverruns(list);
  return over.length === list.length && over.every((o) => o.over >= 1 && o.over <= 2);
}

function contentWords(text: unknown): string[] {
  return sentenceKey(text)
    .replace(/[^a-z0-9\s'.-]/g, ' ')
    .split(/[\s.-]+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

/** Every number a piece of text states — digits and number words, as canonical strings. */
export function numericValues(text: unknown): string[] {
  const src = String(text ?? '');
  const out = new Set<string>();
  for (const m of src.match(/\d+(?:[.,]\d+)*/g) ?? []) {
    out.add(m.replace(/,/g, '').replace(/^0+(?=\d)/, ''));
  }
  // Only an exact number word ("sixty") counts — a plural ("hundreds", "thousands")
  // is a vague figure she wrote, never a number the short script must keep.
  for (const w of src.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/)) {
    const v = NUMBER_WORDS[w];
    if (v) out.add(v);
  }
  return [...out];
}

function hasNumber(src: string, value: string): boolean {
  return numericValues(src).includes(value);
}

/** Her offer sentences: what she sells (a number or an offer word), never the CTA. */
export function offerSentences(sentences: string[], ctaIdx?: number): string[] {
  return sentences.filter((s, i) => i !== ctaIdx && (numericValues(s).length > 0 || OFFER_RE.test(s)));
}

/** The deterministic guards on one candidate script. Returns every rule it breaks. */
export function condenseGuards(input: {
  lines: string[];
  durations: number[];
  sentences: string[];
  wordsPerSec?: number;
}): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  const lines = (input.lines ?? []).map((l) => String(l ?? '').replace(/\s+/g, ' ').trim());
  const durations = input.durations ?? [];
  const sentences = cleanCondenseSentences((input.sentences ?? []).filter((s) => sentenceKey(s).length > 0));
  const copyText = sentences.join(' ');
  const copyLower = copyText.toLowerCase();
  const candidate = lines.join(' ');
  const ctaIdx = closingCtaIndex(sentences);
  const cta = ctaIdx !== undefined ? sentences[ctaIdx] : undefined;

  // 1. EVERY SCENE SPEAKS — one line per scene, none empty.
  if (lines.length !== durations.length) {
    failures.push(`the script has ${lines.length} lines for ${durations.length} scenes — every scene must speak exactly one line`);
  }
  lines.forEach((l, i) => {
    if (!l) failures.push(`scene ${i + 1} says nothing`);
    // A CHAT ANSWER IS NEVER A LINE (owner, Dec 18 — live 30s/15s plans). Neither a
    // reply to one of our questions ("You pick - it's for a creation platform") nor
    // her sentence with that reply welded onto it may be spoken.
    if (l && isAnswerPhrase(l)) failures.push(`scene ${i + 1} is a chat answer, not her copy: "${l}"`);
    if (l && stripWeldedAnswerSuffix(l) !== l) failures.push(`scene ${i + 1} has a chat answer welded onto her line: "${l}"`);
  });

  // 2. HER CLOSING CTA IS VERBATIM AND LAST.
  if (cta) {
    const last = lines[lines.length - 1] ?? '';
    if (last !== cta.replace(/\s+/g, ' ').trim()) {
      failures.push(`the last line must be her closing line exactly ("${cta}"), got "${last}"`);
    }
    lines.slice(0, -1).forEach((l, i) => {
      if (l === cta.trim()) failures.push(`her closing line is repeated in scene ${i + 1}`);
    });
  }

  // 3. NOTHING INVENTED — no number, no claim word, no capitalised name she did not write.
  const copyNumbers = numericValues(copyText);
  for (const n of numericValues(candidate)) {
    if (!copyNumbers.includes(n)) failures.push(`the number "${n}" is not in her copy`);
  }
  const candLower = candidate.toLowerCase();
  for (const term of CLAIM_TERMS) {
    if (candLower.includes(term) && !copyLower.includes(term)) {
      failures.push(`the claim "${term}" is not in her copy`);
    }
  }
  for (const s of splitClientSentences(candidate)) {
    const tokens = s.split(/\s+/);
    tokens.slice(1).forEach((t) => {
      const word = t.replace(/^["'\u201c\u2018(]+/, '').replace(/[^A-Za-z0-9].*$/, '');
      if (word.length < 3 || !/^[A-Z]/.test(word)) return;
      if (word === 'I' || word === "I'm" || word === "I've" || word === "I'll") return;
      if (!copyLower.includes(word.toLowerCase())) failures.push(`the name "${word}" is not in her copy`);
    });
  }

  // 4. THE OFFER SURVIVES.
  const offers = offerSentences(sentences, ctaIdx);
  for (const offer of offers) {
    for (const n of numericValues(offer)) {
      if (!hasNumber(candidate, n)) failures.push(`her offer states "${n}" and the short script drops it: "${offer}"`);
    }
    const words = contentWords(offer);
    const kept = words.filter((w) => candLower.includes(w));
    if (words.length >= 3 && kept.length < Math.min(2, words.length)) {
      failures.push(`her offer is lost: "${offer}"`);
    }
  }
  const identity = extractClientIdentity(copyText);
  for (const token of identity) {
    if (!candLower.includes(token.toLowerCase())) failures.push(`her name or site "${token}" is missing from the script`);
  }

  // 5. HER ORDER STAYS — every line anchors to a sentence of hers and the anchors never go back.
  const anchorOf = (line: string): number | null => {
    const lw = new Set(contentWords(line));
    let best = -1;
    let bestScore = 0;
    sentences.forEach((s, i) => {
      const shared = contentWords(s).filter((w) => lw.has(w)).length;
      if (shared > bestScore) { bestScore = shared; best = i; }
    });
    return bestScore >= 2 ? best : null;
  };
  let prevAnchor = -1;
  lines.forEach((l, i) => {
    if (!l) return;
    const a = anchorOf(l);
    if (a === null) return;
    if (a < prevAnchor) failures.push(`scene ${i + 1} goes back to an earlier part of her copy (her order is kept)`);
    prevAnchor = Math.max(prevAnchor, a);
  });

  // 6. NOT STUPID — complete, natural sentences only.
  const rooms = sceneWordRooms(durations, input.wordsPerSec);
  lines.forEach((l, i) => {
    if (!l) return;
    const isCtaLine = !!cta && l === cta.replace(/\s+/g, ' ').trim();
    if (rooms[i] !== undefined && spokenWordCount(l) > rooms[i]) {
      failures.push(`scene ${i + 1} has ${spokenWordCount(l)} words but room for ${rooms[i]} in ${durations[i]}s: "${l}"`);
    }
    if (isCtaLine) return; // her closing line is verbatim by rule 2 — never edited to please a style check
    if (/\u2026|\.\.\./.test(l)) failures.push(`scene ${i + 1} trails off with an ellipsis: "${l}"`);
    if (/\s[\u2014\u2013-]\s/.test(l)) failures.push(`scene ${i + 1} welds two sentences together with a dash: "${l}"`);
    for (const s of splitClientSentences(l)) {
      const words = spokenWordCount(s);
      if (words < 2) { failures.push(`scene ${i + 1} is a fragment, not a sentence: "${s}"`); continue; }
      if (!/[.!?]$/.test(s)) failures.push(`scene ${i + 1} is not a complete sentence (no full stop): "${s}"`);
      if (!/^[A-Z0-9"'\u201c\u2018(]/.test(s)) failures.push(`scene ${i + 1} starts mid-sentence: "${s}"`);
      const endTokens = s.replace(/[.!?,;:"'\u201d\u2019)\]]+$/, '').split(/\s+/);
      const lastWord = endTokens[endTokens.length - 1]?.toLowerCase() ?? '';
      const prevWord = endTokens[endTokens.length - 2] ?? '';
      // "…doing that." is a complete sentence — a closing that/this after a verb that
      // takes an object is the object, not a trailing fragment (Dec 18).
      const pronounObject = (lastWord === 'that' || lastWord === 'this') && endsAsPronounObject(prevWord);
      if (TRAILING_FRAGMENT_WORDS.has(lastWord) && !pronounObject) {
        failures.push(`scene ${i + 1} trails off on "${lastWord}": "${s}"`);
      }
    }
  });

  return { ok: failures.length === 0, failures };
}

/** The lines a model reply carried, or null when it carried none. Accepts the shapes
 *  the router can hand back: {script:{lines:[...]}}, {lines:[...]}, or an array. */
export function parseCondenseLines(raw: any): string[] | null {
  const r = raw?.script ?? raw;
  const arr = Array.isArray(r) ? r : Array.isArray(r?.lines) ? r.lines : Array.isArray(r?.scenes) ? r.scenes.map((s: any) => s?.narration ?? s?.line) : null;
  if (!arr) return null;
  return arr.map((v: any) => String(v ?? '').replace(/\s+/g, ' ').trim());
}

export function parseQualityVerdict(raw: any): { verdict: 'ok' | 'rewrite'; lines: string[] | null; reason?: string } | null {
  const r = raw?.script ?? raw;
  if (!r || typeof r !== 'object') return null;
  const verdict = String(r.verdict ?? '').toLowerCase();
  if (verdict !== 'ok' && verdict !== 'rewrite') return null;
  return {
    verdict,
    lines: verdict === 'rewrite' ? parseCondenseLines(r) : null,
    reason: typeof r.reason === 'string' ? r.reason : undefined,
  };
}

/** THE SYSTEM CONTRACT for the condense call (pure, exported so a fixture can read it). */
export function buildCondenseSystemPrompt(): string {
  return `You are the EmpireLaunch AI SCRIPT EDITOR — you shorten a paying client's own script so it fits the video length they picked.

Her copy is her script. You never replace it with someone else's pitch and you never invent a claim, a price, a number, a statistic, a promise, a discount, a product or a feature she did not write. Your job is to say what SHE said, in fewer words, so it fits the time she chose.

HOW TO SHORTEN (this is writing, not trimming):
- Read her whole copy first and decide what her pitch actually is: the HOOK (her opening), the OFFER (what she gives the viewer), the CLOSING LINE (her call to action).
- The hook stays FIRST, in her words or a shorter way of saying it. The offer stays IN THE SCRIPT — in fewer words if you must, keeping every fact (its numbers, what she gives). Her closing line stays LAST and EXACTLY as she wrote it, character for character.
- Drop repetition and secondary detail first. Never drop the hook, the offer or her closing line to make room for a secondary point.
- Her voice and her order stay: first person stays first person ("I want", "my"), and the lines follow the order of her copy. Cutting a whole sentence is fine; reversing her order is not.
- NOT STUPID: each line is one or more complete, natural sentences a person would say out loud. No sentence that trails off ("…sick and tired of paying for."), no welded fragments, no two sentences jammed together with a dash, no ellipsis.
- EVERY SCENE SPEAKS: one line per scene, never an empty line.
- Each line must fit its scene's word limit (about 3 spoken words a second).
- Never change her site or her brand name. Never add a marketing word she did not write (free, guaranteed, instant, best, discount, bonus, trial…).

Return ONLY the JSON object the request describes — no markdown fences, no commentary.`;
}

/** THE REQUEST: her copy, the scene lengths and word limits, the exact closing line. */
export function buildCondenseRequest(input: {
  sentences: string[];
  durations: number[];
  durationSeconds: number;
  wordsPerSec?: number;
}): string {
  const rooms = sceneWordRooms(input.durations, input.wordsPerSec);
  const ctaIdx = closingCtaIndex(input.sentences);
  const cta = ctaIdx !== undefined ? input.sentences[ctaIdx] : undefined;
  const offers = offerSentences(input.sentences, ctaIdx);
  const numbered = input.sentences.map((s, i) => `${i + 1}. ${s}`).join('\n');
  return `SHORTEN HER SCRIPT TO FIT A ${input.durationSeconds}-SECOND VIDEO.

Her own copy, sentence by sentence — the ONLY material you may use:
${numbered}

${cta ? `HER CLOSING LINE (must be the LAST line, exactly as she wrote it, character for character): "${cta}"` : 'She wrote no closing call to action — do not add one.'}
${offers.length ? `HER OFFER (must stay in the script — shorten the wording if you must, keep every fact and number): ${offers.map((o) => `"${o}"`).join(' ')}` : ''}

THE VIDEO: ${input.durationSeconds} seconds, ${input.durations.length} scenes. Write EXACTLY ${input.durations.length} lines — line 1 is what scene 1 says, line 2 is what scene 2 says, and so on. Every scene speaks; no line may be empty.
Scene lengths and word limits:
${input.durations.map((d, i) => `Scene ${i + 1}: ${d}s — at most ${rooms[i]} words`).join('\n')}

Rules (all checked after you answer — a script that breaks one is thrown away):
- Keep the hook first, the offer in, and her closing line last and exact.
- Say only what she said, in her order, in her voice. No new number, price, claim, statistic, promise, discount, product or feature. No marketing word she did not write. No second-person sales pitch she did not write.
- Every line is a complete, natural sentence (or two) a person would say out loud. No trailing fragment, no ellipsis, no two sentences welded with a dash.
- Each line fits its scene's word limit.
- Her site and brand name are never changed.

Return ONLY: {"script":{"lines":["…","…"]}}`;
}

/** THE QUALITY PASS: is the short script as good as her original? Rewrite it if not. */
export function buildQualityPassRequest(input: {
  sentences: string[];
  lines: string[];
  durations: number[];
  durationSeconds: number;
  wordsPerSec?: number;
}): string {
  const rooms = sceneWordRooms(input.durations, input.wordsPerSec);
  const ctaIdx = closingCtaIndex(input.sentences);
  const cta = ctaIdx !== undefined ? input.sentences[ctaIdx] : undefined;
  return `JUDGE A SHORTENED SCRIPT — is it as good as her original?

Her original copy:
${input.sentences.map((s, i) => `${i + 1}. ${s}`).join('\n')}
${cta ? `\nHer closing line (must be last, exactly this): "${cta}"` : ''}

The shortened script for a ${input.durationSeconds}-second video (one line per scene; scene lengths and word limits: ${input.durations.map((d, i) => `scene ${i + 1}: ${d}s / ${rooms[i]} words`).join(', ')}):
${input.lines.map((l, i) => `${i + 1}. "${l}"`).join('\n')}

Answer honestly:
1. Does the short script say the same thing as her original — her hook, her offer, her closing line?
2. Does it sound like her, and as good as her original — a complete, natural script a person would say out loud, not a chopped summary?
3. Does it add anything she did not say?
4. Does every scene speak, and does every line fit its scene's word limit?

If all four are yes: {"script":{"verdict":"ok"}}
If not: rewrite it better — exactly ${input.lines.length} lines, each within its scene's word limit, her closing line last and exact, nothing invented, no trailing fragment, no dash-welded sentences, every scene speaking — and return:
{"script":{"verdict":"rewrite","lines":["…","…"]}}

Return ONLY that JSON — no markdown fences, no commentary.`;
}

/** THE REPAIR: the guarded lines that were rejected, and every rule they broke. */
export function buildCondenseRepairRequest(input: {
  sentences: string[];
  lines: string[];
  failures: string[];
  durations: number[];
  durationSeconds: number;
  wordsPerSec?: number;
}): string {
  const rooms = sceneWordRooms(input.durations, input.wordsPerSec);
  const ctaIdx = closingCtaIndex(input.sentences);
  const cta = ctaIdx !== undefined ? input.sentences[ctaIdx] : undefined;
  const offers = offerSentences(input.sentences, ctaIdx);
  const over = budgetOverruns(input.failures ?? []);
  const budgetBlock = over.length
    ? `\nWORD BUDGET — HARD LIMIT (cut words from these lines; never add a word):\n${over.map((o) => `- Scene ${o.scene} has ${o.words} words and its limit is ${o.room} words (${input.durations[o.scene - 1]}s): cut at least ${o.over} word${o.over === 1 ? '' : 's'} from "${o.line}" — it must be ${o.room} words or fewer.`).join('\n')}\n`
    : '';
  return `FIX A REJECTED SHORT SCRIPT. Your lines broke the rules below — repair them.

Her own copy, sentence by sentence — the ONLY material you may use:
${input.sentences.map((s, i) => `${i + 1}. ${s}`).join('\n')}
${cta ? `\nHER CLOSING LINE (must be the LAST line, exactly as she wrote it, character for character): "${cta}"` : ''}
${offers.length ? `\nHER OFFER (must stay in the script — shorten the wording if you must, keep every fact and number): ${offers.map((o) => `"${o}"`).join(' ')}` : ''}

The rejected script for a ${input.durationSeconds}-second video:
${input.lines.map((l, i) => `${i + 1}. "${l}"`).join('\n')}

WHY IT WAS REJECTED (fix every one):
- ${input.failures.join('\n- ')}
${budgetBlock}

Rewrite it so EVERY rule holds: exactly ${input.durations.length} lines, one per scene, each within its scene's word limit (${input.durations.map((d, i) => `scene ${i + 1}: ${d}s / at most ${rooms[i]} words`).join(', ')}), her closing line last and exact, her hook first and her offer in, nothing invented, her order and her voice kept, every line a complete natural sentence a person would say out loud (no trailing fragment, no ellipsis, no dash-welded sentences).

Return ONLY: {"script":{"lines":["…","…"]}}`;
}

export interface CondenseResult {
  ok: boolean;
  lines?: string[];
  original: string[];
  attempts: number;
  qualityVerdict?: 'ok' | 'rewrite';
  /** The trailing clauses the deterministic comma trim cut, named for the preview/trace. */
  trimmedClauses?: Array<{ scene: number; removed: string }>;
  failures?: string[];
  reason?: string;
}

/** Drop trailing comma-clauses until the line fits `room` spoken words; keeps a full stop. */
function trimLineAtClause(line: string, room: number): string | null {
  const clauses = String(line ?? '').split(/,\s+/);
  if (clauses.length < 2) return null;
  for (let k = clauses.length - 1; k >= 1; k--) {
    let candidate = clauses.slice(0, k).join(', ').replace(/[\s,;:]+$/, '');
    if (!candidate) continue;
    if (!/[.!?]$/.test(candidate)) candidate += '.';
    if (spokenWordCount(candidate) <= room) return candidate;
  }
  return null;
}

/** What the trim removed, read off the two strings (never guessed). */
function removedClause(before: string, after: string): string {
  const b = String(before ?? '').trim();
  const a = String(after ?? '').trim().replace(/[.!?]$/, '');
  if (a && b.startsWith(a)) {
    return b.slice(a.length).replace(/^[,\s]+/, '').replace(/[.!?]$/, '');
  }
  return b;
}

/**
 * THE CLAUSE TRIM — the deterministic last resort when the editor will not cut its own
 * over-budget line (Dec 18, live 10s plan: scene 2 was 13 words for a 12-word scene and
 * both repairs returned the same 13 words — the model reads "plus unlimited Editing" as
 * part of her offer and will not drop it). Trims the trailing clause at a comma boundary
 * ("…a month, plus unlimited Editing." → "…a month.") until the line fits its scene's word
 * room, then RE-GUARDS THE WHOLE SCRIPT: only a script that passes every guard is
 * returned, so a trim can never drop her number, her offer or her closing line. Her
 * closing line is never trimmed. Returns null when no trim gets a passing script.
 */
export function trimOverBudgetAtClause(input: {
  lines: string[];
  durations: number[];
  sentences: string[];
  wordsPerSec?: number;
}): { lines: string[]; trims: Array<{ scene: number; removed: string }> } | null {
  const sentences = cleanCondenseSentences((input.sentences ?? []).filter((s) => sentenceKey(s).length > 0));
  const ctaIdx = closingCtaIndex(sentences);
  const cta = ctaIdx !== undefined ? sentences[ctaIdx].replace(/\s+/g, ' ').trim() : undefined;
  const rooms = sceneWordRooms(input.durations, input.wordsPerSec);
  const out = (input.lines ?? []).map((l) => String(l ?? '').replace(/\s+/g, ' ').trim());
  const trims: Array<{ scene: number; removed: string }> = [];
  for (let pass = 0; pass < 4; pass++) {
    const g = condenseGuards({ lines: out, durations: input.durations, sentences, wordsPerSec: input.wordsPerSec });
    const over = budgetOverruns(g.failures);
    if (!over.length) break;
    let changed = false;
    for (const o of over) {
      const i = o.scene - 1;
      const line = out[i];
      if (line === undefined || (cta && line === cta)) continue;
      const trimmed = trimLineAtClause(line, rooms[i] ?? o.room);
      if (trimmed && trimmed !== line) {
        out[i] = trimmed;
        trims.push({ scene: o.scene, removed: removedClause(line, trimmed) });
        changed = true;
      }
    }
    if (!changed) break;
  }
  if (!trims.length) return null;
  const final = condenseGuards({ lines: out, durations: input.durations, sentences, wordsPerSec: input.wordsPerSec });
  if (!final.ok) return null;
  return { lines: out, trims };
}

/**
 * WRITE THE SHORT SCRIPT, GUARD IT, JUDGE IT, AND ONLY THEN HAND IT BACK.
 * `callModel(request)` returns whatever the router returned (its `.script` payload).
 * At most two writing attempts (the first, plus one rewrite naming what a guard broke),
 * then ONE quality pass that may rewrite it once — and a rewrite that breaks a guard is
 * sent back with its failures for repair (MAX_CONDENSE_REPAIRS) before giving up. Zero media calls.
 */
export async function condenseScriptToFit(input: {
  sentences: string[];
  durations: number[];
  durationSeconds: number;
  wordsPerSec?: number;
  callModel: (request: string) => Promise<any>;
}): Promise<CondenseResult> {
  const original = cleanCondenseSentences(input.sentences.slice());
  // HER COPY, CLEANED: a chat answer welded onto a sentence (or an answer turn) is
  // never sent to the editor as her copy (owner, Dec 18 — live 30s/15s plans).
  const work = { ...input, sentences: original };
  const guard = (lines: string[]) => condenseGuards({ lines, durations: input.durations, sentences: original, wordsPerSec: input.wordsPerSec });
  let failures: string[] = [];
  let lines: string[] | null = null;
  let lastCandidate: string[] | null = null;
  let attempts = 0;
  let trimmedClauses: Array<{ scene: number; removed: string }> = [];
  let request = buildCondenseRequest(work);
  for (let i = 0; i < 2; i++) {
    attempts += 1;
    let reply: any;
    try {
      reply = await input.callModel(request);
    } catch (e: any) {
      return { ok: false, original, attempts, reason: `the editor call failed: ${e?.message || e}`, failures };
    }
    const candidate = parseCondenseLines(reply);
    if (!candidate) { failures = ['the editor returned no lines']; request = `${buildCondenseRequest(work)}\n\nYour last answer had no "script.lines" array. Return ONLY {"script":{"lines":["…"]}}`; continue; }
    lastCandidate = candidate;
    const g = guard(candidate);
    if (g.ok) { lines = candidate; failures = []; break; }
    failures = g.failures;
    request = `${buildCondenseRequest(work)}\n\nYOUR LAST ANSWER WAS REJECTED. Fix every one of these and return the corrected {"script":{"lines":["…"]}}:\n- ${g.failures.join('\n- ')}`;
  }
  // A CANDIDATE ONE OR TWO WORDS OVER ITS SCENE BUDGET GETS A REPAIR, NOT A REFUSAL
  // (Dec 18 — her live 10s plan: scene 2 was 13 words for a 12-word scene and the
  // shortening was given up, which dropped her offer from the video). The repair names
  // the exact word budget of every over-budget scene and asks for the missing word(s)
  // cut — bounded by MAX_CONDENSE_REPAIRS, then the shortening is given up on as before.
  if (!lines && lastCandidate && isNearBudgetOnly(failures)) {
    let candidate = lastCandidate;
    let g = guard(candidate);
    for (let r = 0; r < MAX_CONDENSE_REPAIRS && !g.ok; r++) {
      attempts += 1;
      let reply: any;
      try {
        reply = await input.callModel(buildCondenseRepairRequest({
          sentences: original, lines: candidate, failures: g.failures,
          durations: input.durations, durationSeconds: input.durationSeconds, wordsPerSec: input.wordsPerSec,
        }));
      } catch (e: any) {
        return { ok: false, original, attempts, reason: `the repair call failed: ${e?.message || e}`, failures: g.failures };
      }
      const fixed = parseCondenseLines(reply);
      if (!fixed) continue; // no lines back — the next repair names the same failures again
      candidate = fixed;
      g = guard(candidate);
    }
    if (g.ok) { lines = candidate; failures = []; }
    else { lastCandidate = candidate; failures = g.failures; }
  }
  // THE EDITOR WOULD NOT CUT IT — SO THE TRIM DOES (Dec 18, live 10s plan).
  // The live candidate was "…a month, plus unlimited Editing." (13 words in a 12-word
  // scene). It also broke a second guard — the capitalised "Editing" is not in her copy —
  // so `isNearBudgetOnly` was false and the repair never even ran. The trim cuts the
  // trailing clause at a comma boundary and then RE-GUARDS THE WHOLE SCRIPT: it is only
  // accepted when EVERY guard passes, so it can never drop her number, her offer or her
  // closing line — and the invented-name failure disappears with the clause it came from.
  if (!lines && lastCandidate && budgetOverruns(failures).length > 0) {
    const trimmed = trimOverBudgetAtClause({ lines: lastCandidate, durations: input.durations, sentences: original, wordsPerSec: input.wordsPerSec });
    if (trimmed) { lines = trimmed.lines; failures = []; trimmedClauses = trimmed.trims; }
  }
  if (!lines) {
    return { ok: false, original, attempts, reason: 'no candidate passed the guards', failures };
  }
  // ONE QUALITY PASS — only a script that passes this too is shown to her.
  let verdict: 'ok' | 'rewrite' = 'ok';
  try {
    const raw = await input.callModel(buildQualityPassRequest({ sentences: original, lines, durations: input.durations, durationSeconds: input.durationSeconds, wordsPerSec: input.wordsPerSec }));
    const v = parseQualityVerdict(raw);
    if (!v) {
      return { ok: false, original, attempts, reason: 'the quality pass returned no verdict', failures };
    }
    verdict = v.verdict;
    if (v.verdict === 'rewrite') {
      if (!v.lines) return { ok: false, original, attempts, reason: 'the quality pass asked for a rewrite and returned no lines', failures };
      let candidate = v.lines;
      let g = guard(candidate);
      // A REWRITE THAT BREAKS A GUARD IS REPAIRED, NOT THROWN AWAY (Dec 18). The failures
      // are fed back to the editor, which rewrites the offending lines — up to
      // MAX_CONDENSE_REPAIRS times — before the shortening is given up on.
      for (let r = 0; r < MAX_CONDENSE_REPAIRS && !g.ok; r++) {
        attempts += 1;
        let reply: any;
        try {
          reply = await input.callModel(buildCondenseRepairRequest({
            sentences: original, lines: candidate, failures: g.failures,
            durations: input.durations, durationSeconds: input.durationSeconds, wordsPerSec: input.wordsPerSec,
          }));
        } catch (e: any) {
          return { ok: false, original, attempts, qualityVerdict: 'rewrite', reason: `the repair call failed: ${e?.message || e}`, failures: g.failures };
        }
        const fixed = parseCondenseLines(reply);
        if (!fixed) continue; // no lines back — the next repair names the same failures again
        candidate = fixed;
        g = guard(candidate);
      }
      if (!g.ok) {
        // The rewrite's over-budget line gets the same deterministic comma trim as above.
        const trimmed = trimOverBudgetAtClause({ lines: candidate, durations: input.durations, sentences: original, wordsPerSec: input.wordsPerSec });
        if (trimmed) { candidate = trimmed.lines; g = guard(candidate); trimmedClauses = trimmed.trims; }
      }
      if (!g.ok) {
        return { ok: false, original, attempts, qualityVerdict: 'rewrite', reason: 'the quality pass rewrite broke a guard and the repair did not fix it', failures: g.failures };
      }
      failures = [];
      lines = candidate;
    }
  } catch (e: any) {
    return { ok: false, original, attempts, reason: `the quality pass failed: ${e?.message || e}`, failures };
  }
  return { ok: true, lines, original, attempts, qualityVerdict: verdict, ...(trimmedClauses.length ? { trimmedClauses } : {}) };
}

/** What she is told when her script was shortened: plain words, no money word. */
export function condensedToFitNotice(durationSeconds: number, lines: string[], original: string[], trimmed?: Array<{ scene: number; removed: string }>): string {
  const trimLine = trimmed && trimmed.length
    ? ` To fit, I cut the end of ${trimmed.map((t) => `scene ${t.scene} at a comma: \u201c${t.removed}\u201d`).join(', ')}.`
    : '';
  return `Your copy was longer than ${durationSeconds} seconds, so I shortened it to fit. ` +
    `It still opens with your hook, still makes your offer, and ends with your closing line exactly as you wrote it. ` +
    `Nothing was added that you did not say.${trimLine}\n\n` +
    `What your video will say:\n${lines.map((l, i) => `Scene ${i + 1}: \u201c${l}\u201d`).join('\n')}\n\n` +
    `Your original wording:\n${original.map((s) => `\u201c${s}\u201d`).join('\n')}`;
}
