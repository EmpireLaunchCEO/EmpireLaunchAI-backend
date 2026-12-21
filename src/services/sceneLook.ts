/**
 * THE LOOK THE VIDEO RENDERS (owner decision, Dec 21: BUILD the graphic look).
 *
 * What she saw: the chat offered "clean tech UI + abstract gradient" for the background,
 * she replied "You pick - it's for a creation platform", and the video came out as a
 * photoreal creator desk scene. The chat's promise was free text in a conversation turn
 * and never reached the planner — the planner was forced into a photoreal cast
 * (`buildPlannerCastSection()`), so the look she was offered was never the look that
 * rendered.
 *
 * So the look is resolved HERE, once, before the planner runs:
 *   1. `input.style` when the client set one (her own words win);
 *   2. else the look the assistant OFFERED in the chat that she DELEGATED back to us
 *      ("You pick…", `DELEGATION_ANSWER_RE`) — the nearest assistant turn before it;
 *   3. else the default GRAPHIC look (the owner's decision: Faceless renders the clean
 *      tech UI + abstract gradient look, not a photoreal cast).
 *
 * Pure: no DB, no provider, no clock. Every branch names its source — never a silent
 * default.
 */

import { DELEGATION_ANSWER_RE } from './clientCopySentences.js';

export type LookFamily = 'graphic' | 'photoreal';

export interface PlannedLook {
  /** 'graphic' = clean tech UI / abstract gradient / flat illustration, no person, no room. */
  family: LookFamily;
  /** The look in words — hers, the offered one, or the default. */
  text: string;
  /** Where it came from — never a silent default. */
  source: 'request' | 'delegated' | 'default';
}

/** The look Faceless renders when nobody named one (owner, Dec 21). */
export const DEFAULT_GRAPHIC_LOOK = 'clean tech UI + abstract gradient';

/** Words that name a look we can DRAW (no photograph, no person, no room). */
const GRAPHIC_LOOK_WORDS =
  /\b(?:graphic|graphics|abstract|gradient|gradients|ui|interface|infographic|flat[- ]?art|flat[- ]?design|vector|illustrat\w*|cartoon|anime|icon|icons|diagram|motion graphics?|clean tech)\b/i;

/** Words that name a PHOTOGRAPHED look (the cast still applies). */
const PHOTOREAL_LOOK_WORDS =
  /\b(?:photoreal\w*|photo[- ]?real\w*|photograph\w*|realistic|live[- ]action|cinematic|creator desk|real people|real rooms?)\b/i;

/** Which look a text names, or null when it names none. An explicit photographic
 *  request wins over a graphic word so a photoreal brief keeps its cast. */
export function lookFamilyOf(text: unknown): LookFamily | null {
  const t = String(text ?? '');
  if (!t.trim()) return null;
  const graphic = GRAPHIC_LOOK_WORDS.test(t);
  const photoreal = PHOTOREAL_LOOK_WORDS.test(t);
  if (photoreal) return 'photoreal';
  if (graphic) return 'graphic';
  return null;
}

const MAX_LOOK_WORDS = 14;

/** The dash that separates a framing clause from the look itself (em dash, en dash, or
 *  a spaced hyphen — never the hyphen inside "meme-style"). */
const DASH_RE = /\s*(?:\u2014|\u2013|\s--\s|\s-\s)\s*/;

/** Strip the chat's framing ("For the background I will use …") and keep the look itself. */
function cleanLookPhrase(raw: string): string {
  return raw
    .replace(/^(?:a|an|the|some)\s+/i, '')
    .replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '')
    .replace(/[\s.,;:!?\u2014\u2013-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * THE LOOK THE ASSISTANT OFFERED IN ONE CHAT TURN, read off its own words — never
 * invented. Returns '' when the turn names no look we can render.
 * "For the background I will use a clean tech UI + abstract gradient." →
 * "clean tech UI + abstract gradient".
 */
export function extractOfferedLook(assistantText: unknown): string {
  const text = String(assistantText ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  for (const raw of text.split(/(?<=[.!?])\s+/)) {
    const sentence = raw.trim();
    if (!sentence || !lookFamilyOf(sentence)) continue;
    // Every framing marker in the sentence, as a slice end — try the latest first so the
    // look itself is kept ("…I will use a clean tech UI + abstract gradient").
    const marker =
      /\b(?:use|using|go with|going with|apply|applying|pick|picking|choose|choosing|suggest|suggesting|recommend|recommending|try|trying|keep|keeping|background|backdrop|look|style|vibe)\b\s*(?:will be|is|:|\u2014|-)?\s*/gi;
    const slices: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = marker.exec(sentence))) slices.push(sentence.slice(m.index + m[0].length));
    // The look itself first (latest framing marker → earliest), the whole sentence last.
    const candidates = slices.reverse().concat(sentence);
    for (const candidate of candidates) {
      // A sentence often frames the look after an em dash ("…it will be for the whole
      // clip\u2014clean tech UI/abstract gradients, or bold meme-style patterns"): the
      // framing clause before the dash is not part of the look. Try the look side first.
      const pieces = candidate.split(DASH_RE);
      let tries: string[] = [candidate];
      if (pieces.length > 1) {
        const head = cleanLookPhrase(pieces[0] ?? '');
        const tail = cleanLookPhrase(pieces.slice(1).join(' '));
        const headIsLook = !!lookFamilyOf(head);
        const tailIsLook = !!lookFamilyOf(tail);
        if (headIsLook && tailIsLook) tries = [candidate, head, tail];
        else if (headIsLook) tries = [head, candidate, tail];
        else tries = [tail, candidate, head];
      }
      for (const t of tries) {
        const phrase = cleanLookPhrase(t);
        if (!phrase || !lookFamilyOf(phrase)) continue;
        if (phrase.split(/\s+/).length > MAX_LOOK_WORDS) continue;
        return phrase;
      }
    }
  }
  return '';
}

/**
 * THE LOOK FOR THIS VIDEO: her style, else the look she delegated to us in the chat,
 * else the default graphic look. Pure.
 */
export function resolvePlannedLook(input: {
  style?: string | null;
  conversation?: Array<{ role?: string; content?: unknown }> | null;
}): PlannedLook {
  const style = String(input.style ?? '').trim();
  if (style) {
    return { family: lookFamilyOf(style) ?? 'graphic', text: style, source: 'request' };
  }
  const turns = (input.conversation ?? []).filter(
    (t) => t && typeof t.content === 'string' && (t.role === 'user' || t.role === 'assistant'),
  );
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.role !== 'user') continue;
    if (!DELEGATION_ANSWER_RE.test(String(turn.content).trim())) continue;
    let k = i - 1;
    while (k >= 0 && turns[k]!.role !== 'assistant') k--;
    if (k < 0) continue;
    const offered = extractOfferedLook(turns[k]!.content);
    if (!offered) continue;
    return { family: lookFamilyOf(offered) ?? 'graphic', text: offered, source: 'delegated' };
  }
  return { family: 'graphic', text: DEFAULT_GRAPHIC_LOOK, source: 'default' };
}

/** THE STYLE SECTION the planner receives (slot `styleSection` of buildPlannerRequest). */
export function buildPlannerLookSection(look: PlannedLook): string {
  if (look.family === 'graphic') {
    return (
      `\n\nTHE LOOK (mandatory — this video's look): ${look.text}. It is a GRAPHIC look: clean tech UI panels, abstract gradient shapes, flat vector graphics and icons — never a photograph.` +
      ` There is NO person, NO room and NO cast in this video: never write a person, a character, a face, hands, an avatar, a customer or a room into any visualPrompt.` +
      ` Every scene's visualPrompt states this same look in these same words, and each scene shows a different graphic moment of the story (a UI panel, a progress bar, a chart, a card, a split comparison, a button) — describe the SHAPE of the screen, never readable text.`
    );
  }
  return (
    `\n\nTHE LOOK (mandatory — this video's look): ${look.text}. Every scene is rendered in this look and every scene's visualPrompt states it in the same words.`
  );
}
