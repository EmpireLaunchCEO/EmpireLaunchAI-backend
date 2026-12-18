/**
 * HER TYPOS, FIXED ONCE, AND SHOWN (owner decision, Dec 11 — roadmap 108).
 *
 * Her brief ends "Joint today- go to EmpireLaunchAI.com" (for "Join today"). Until now the
 * preview showed the typo and the voice said it exactly as written — a video that
 * pronounces "joint today" is a video that reads as careless, and she judged the whole
 * render on it.
 *
 * The owner's decision: obvious typos are CORRECTED, and the preview shows the correction.
 * So this pass runs on her brief BEFORE the planner, which means the corrected words are
 * the words that are previewed, spoken and captioned — one text, not a preview that
 * disagrees with the file.
 *
 * What it is, and what it is not:
 *   • an EXPLICIT, tiny dictionary — not a spell-checker, not a model, not a rewrite. If a
 *     word is not on the list it is untouched, so her voice survives the pass;
 *   • PHRASE-AWARE ("joint today" is two words and one mistake) and CASE-PRESERVING
 *     ("Teh" -> "The", "TEH" -> "THE", "teh" -> "the");
 *   • it NEVER touches her site, her email, a path or her brand name — anything joined to
 *     a dot, slash or @ is hers to spell, and so is "EmpireLaunch…";
 *   • every fix is returned, so the row records it and the plan's chat turn says it out
 *     loud. A silent correction is a change she did not agree to.
 *
 * Pure: zero LLM, zero paid calls, zero DB.
 */

export interface TypoFix {
  /** The words as she wrote them. */
  from: string;
  /** The words that will be previewed, spoken and captioned. */
  to: string;
  /** How the notice says it, when the fix is not a word swap ("Joint today" -> "Join today").
   *  The stray "I" welded to her first word is stated this way instead. */
  message?: string;
}

export interface TypoPassResult {
  text: string;
  fixes: TypoFix[];
}

/** The whole dictionary. Two phrases, five words — deliberately small. */
const PHRASES: Array<{ from: string; to: string }> = [
  { from: 'joint today', to: 'Join today' },
  { from: 'joint now', to: 'Join now' },
];

const WORDS: Array<{ from: string; to: string }> = [
  { from: 'teh', to: 'the' },
  { from: 'adn', to: 'and' },
  { from: 'recieve', to: 'receive' },
  { from: 'seperate', to: 'separate' },
];

/** Keep the casing she typed: "Teh" stays a capital, "TEH" stays shouting. */
function matchCase(source: string, replacement: string): string {
  if (!source) return replacement;
  const isUpper = source === source.toUpperCase() && source !== source.toLowerCase();
  if (isUpper) return replacement.toUpperCase();
  const firstUpper = source[0] === source[0]!.toUpperCase() && source[0] !== source[0]!.toLowerCase();
  const restLower = source.slice(1) === source.slice(1).toLowerCase();
  if (firstUpper && restLower) return replacement[0]!.toUpperCase() + replacement.slice(1);
  if (source === source.toLowerCase()) return replacement.toLowerCase();
  return replacement;
}

/** Her site, her email, her paths and her brand name are hers to spell. A word that is
 *  welded to a dot, a slash or an @ (EmpireLaunchAI.com, hello@brand.co, /shop) is
 *  protected, and so is anything that starts with the brand. */
function isProtectedWord(word: string, before: string, after: string): boolean {
  if (/^empirelaunch/i.test(word)) return true;
  if (/[.\/@]/.test(before) || /[.\/@]/.test(after)) return true;
  return false;
}

interface Token { text: string; start: number; end: number; protected: boolean }

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  const re = /[A-Za-z']+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const before = start > 0 ? text[start - 1]! : '';
    const after = end < text.length ? text[end]! : '';
    out.push({ text: m[0], start, end, protected: isProtectedWord(m[0], before, after) });
  }
  return out;
}

/** THE STRAY "I" WELDED TO HER FIRST WORD (owner, Dec 11 — run 2fc964d9).
 *  Her brief was pasted as `"IAre you sick and tired of paying…"` — a capital `I` glued to a
 *  following capital letter. There is no English word "IAre", and "I are you sick" must
 *  never be spoken. It used to be stripped silently in the copy pass; it is STATED here,
 *  the same way a corrected typo is, so the row records it and the plan's chat turn says
 *  it out loud. Same guardrails as the dictionary: never her site, her email, her path or
 *  her brand name — "IEmpireLaunchAI.com" and "IAmazon.com" are hers to spell. Pure. */
function detectStrayWeld(text: string): { rest: string; fix: TypoFix } | null {
  if (!/^I(?=[A-Z])/.test(text)) return null;
  const tokenMatch = /^[A-Za-z']+/.exec(text);
  if (!tokenMatch) return null;
  const welded = tokenMatch[0];
  const after = text[welded.length] ?? '';
  if (/[.\/@]/.test(after)) return null; // part of a site, email or path
  if (/^i?empirelaunch/i.test(welded)) return null; // her brand name
  const fixedWord = welded.slice(1);
  const rest = text.slice(1);
  const words = rest.match(/[A-Za-z0-9']+/g) ?? [];
  const shown = words.slice(0, 3).join(' ');
  const more = words.length > 3;
  const fix: TypoFix = {
    from: welded,
    to: fixedWord,
    message: `I removed a stray I at the start of \u201c${shown}${more ? '\u2026' : ''}\u201d`,
  };
  return { rest, fix };
}

/** Correct the obvious typos in one piece of the client's own copy.
 *
 *  Replacements are collected and applied right-to-left so an earlier fix can never move
 *  a later one's offsets. Nothing outside the dictionary is ever changed. */
export function correctClientTypos(text: string): TypoPassResult {
  if (!text || typeof text !== 'string') return { text: text ?? '', fixes: [] };
  // The stray welded "I" is handled FIRST, on the text itself, so the dictionary passes
  // below see the same words she meant ("IAre you sick" -> "Are you sick").
  const weld = detectStrayWeld(text);
  const source = weld ? weld.rest : text;
  const tokens = tokenize(source);
  const fixes: TypoFix[] = weld ? [weld.fix] : [];
  const edits: Array<{ start: number; end: number; value: string; fix: TypoFix }> = [];
  const consumed = new Set<number>();

  // PHRASES FIRST: "joint today" is one mistake across two words, and the word pass must
  // not see the halves afterwards.
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i]!;
    const b = tokens[i + 1]!;
    if (a.protected || b.protected) continue;
    const gap = source.slice(a.end, b.start);
    if (!/^\s+$/.test(gap)) continue; // a hyphen or punctuation means it is not the phrase
    const phrase = `${a.text.toLowerCase()} ${b.text.toLowerCase()}`;
    const hit = PHRASES.find((p) => p.from === phrase);
    if (!hit) continue;
    const from = source.slice(a.start, b.end);
    // Each word keeps ITS OWN casing: "Joint Today" -> "Join Today", not "Join today".
    const to = hit.to
      .split(' ')
      .map((w, idx) => matchCase(idx === 0 ? a.text : b.text, w))
      .join(' ');
    edits.push({ start: a.start, end: b.end, value: to, fix: { from, to } });
    fixes.push({ from, to });
    consumed.add(i);
    consumed.add(i + 1);
  }

  // THEN THE WORDS.
  for (let i = 0; i < tokens.length; i++) {
    if (consumed.has(i)) continue;
    const t = tokens[i]!;
    if (t.protected) continue;
    const hit = WORDS.find((w) => w.from === t.text.toLowerCase());
    if (!hit) continue;
    const to = matchCase(t.text, hit.to);
    if (to === t.text) continue;
    edits.push({ start: t.start, end: t.end, value: to, fix: { from: t.text, to } });
    fixes.push({ from: t.text, to });
  }

  if (!edits.length) return { text: source, fixes: weld ? [weld.fix] : [] };
  let out = source;
  for (const e of edits.sort((x, y) => y.start - x.start)) {
    out = out.slice(0, e.start) + e.value + out.slice(e.end);
  }
  return { text: out, fixes };
}

/** The same pass over her chat turns. OUR turns are never touched: they are our words,
 *  not hers, and the client's copy is the only copy this pass may correct. */
export function correctClientTyposInTurns<T extends { role: string; content: string }>(
  turns: T[] | null | undefined,
): { turns: T[]; fixes: TypoFix[] } {
  if (!Array.isArray(turns) || !turns.length) return { turns: Array.isArray(turns) ? turns : [], fixes: [] };
  const fixes: TypoFix[] = [];
  const out = turns.map((t) => {
    if (!t || t.role !== 'user' || typeof t.content !== 'string') return t;
    const pass = correctClientTypos(t.content);
    if (!pass.fixes.length) return t;
    fixes.push(...pass.fixes);
    return { ...t, content: pass.text };
  });
  return { turns: out, fixes };
}

/** One fix per from/to pair, in the order they first appeared. */
export function dedupeTypoFixes(fixes: TypoFix[]): TypoFix[] {
  const seen = new Set<string>();
  const out: TypoFix[] = [];
  for (const f of fixes || []) {
    const key = `${f.from}\u0000${f.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

/** What the client is told. A correction she is not told about is a change she did not
 *  agree to, so this sentence goes into the plan's chat turn and onto the row. */
export function typoFixesNotice(fixes: TypoFix[]): string {
  const list = dedupeTypoFixes(fixes);
  if (!list.length) return '';
  const said = list
    .map((f) => f.message || `\u201c${f.from}\u201d is now \u201c${f.to}\u201d`)
    .join(', ');
  return list.length === 1
    ? `I also fixed one small typo in your copy before showing it to you: ${said}. Your site and brand name are untouched.`
    : `I also fixed ${list.length} small typos in your copy before showing it to you: ${said}. Your site and brand name are untouched.`;
}
