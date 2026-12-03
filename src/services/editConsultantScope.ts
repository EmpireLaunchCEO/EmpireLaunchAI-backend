/**
 * THE EDITOR CONSULTANT MAY ONLY ASK ABOUT THINGS WE CAN RENDER (owner, Dec 2).
 *
 * What went wrong: the Edit chat asked *"top only for the entire clip, or only
 * for specific sections?"*. The renderer places captions ONCE for the whole
 * clip — there is no per-section, per-scene, per-timestamp placement — so that
 * question was a promise the pipeline cannot keep. A client who answers it gets
 * nothing different from a client who does not, and the chat has lied to them.
 *
 * Two halves, because a prompt alone is not a guarantee:
 *
 *   1. `editorConsultInstructions()` — the block the router reads when the
 *      request comes from the Edit box. It lists the ONLY questions allowed
 *      (each maps to a pick the card already offers) and states that the
 *      placement is one place for the whole clip.
 *
 *   2. `restrictEditorReply()` — a deterministic check on the model's answer.
 *      Any sentence that asks about a part of the clip is removed and replaced
 *      with the plain statement of what we will do instead. A model that
 *      ignores the prompt still cannot put a per-section question in her chat.
 *
 * Money never enters this file: nothing here mentions price, quota or credits.
 */

import {
  CAPTION_COLOURS,
  CAPTION_FONTS,
  CAPTION_SIZES,
} from './editCaptionsService.js';
import { AIR_KEPT_PAUSE_THRESHOLDS } from './editCutService.js';

// ─── What we can actually do, in the words the consultant must use ───────────

/** Every pick a question is allowed to be about — the card's own controls. */
export const EDITOR_RENDERABLE_PICKS: Array<{ field: string; choices: string[] }> = [
  { field: 'captions', choices: ['on', 'off'] },
  { field: 'placement', choices: ['top', 'bottom', 'spread down the frame'] },
  { field: 'font', choices: Object.values(CAPTION_FONTS).map((f) => f.label) },
  { field: 'colour', choices: Object.values(CAPTION_COLOURS).map((c) => c.label) },
  { field: 'size', choices: Object.values(CAPTION_SIZES).map((s) => s.label) },
  {
    field: 'air',
    choices: [
      `keep pauses up to ${AIR_KEPT_PAUSE_THRESHOLDS.keep}s`,
      `trim anything over ${AIR_KEPT_PAUSE_THRESHOLDS.default}s`,
      `trim anything over ${AIR_KEPT_PAUSE_THRESHOLDS.tighter}s`,
    ],
  },
];

/**
 * The plain sentence she gets instead of a per-section question. It says what
 * we WILL do, not what we cannot: the words sit in one place, and here are the
 * three places.
 */
export const WHOLE_CLIP_STATEMENT =
  'The words sit in one place for the whole clip — top, bottom, or spread down the frame. Tell me which one and I’ll cut the clip and burn them in.';

/** What we say instead of asking, when the request is something we cannot do. */
export const CANNOT_DO_STATEMENTS: Array<{ match: RegExp; says: string }> = [
  {
    match: /music|soundtrack|song|background track|beat\b|sfx|sound effect/i,
    says: 'I can’t add music — you pick that in the app you post from.',
  },
  {
    match: /stock|b-?roll|footage library|other clips/i,
    says: 'I can’t drop in stock clips — this cuts and captions the clip you upload.',
  },
  {
    match: /by hand|manually|timeline|frame by frame|scrub|trim it myself/i,
    says: 'I can’t hand-edit it frame by frame — the cut is automatic.',
  },
  {
    match: /change what (i|you) said|dub|re-?record|voice ?over|replace the words/i,
    says: 'I can’t change what you said — the words stay as you spoke them.',
  },
  {
    match: /filter|colou?r grade|lut\b|cinematic look|vignette/i,
    says: 'I can’t colour-grade the picture — it stays as you shot it.',
  },
  {
    match: /transition|zoom effect|animation|sticker|emoji|logo|watermark/i,
    says: 'I can’t add effects, stickers or logos to it.',
  },
];

// ─── The prompt block the router reads for the Edit box ─────────────────────

/**
 * Appended to the consult instructions when the request comes from the Edit
 * box. Pure and exported so a $0 test can assert the exact text the model gets.
 */
export function editorConsultInstructions(): string {
  const picks = EDITOR_RENDERABLE_PICKS
    .map((p) => `  • ${p.field}: ${p.choices.join(' / ')}`)
    .join('\n');
  const cannot = CANNOT_DO_STATEMENTS.map((c) => `  • ${c.says}`).join('\n');
  return [
    'EDITOR MODE — the client uploaded their own clip and this chat only sets how it is cut and captioned.',
    'A question is a promise. Ask ONLY about these picks, and offer these exact choices when you do:',
    picks,
    'EVERY ONE OF THOSE APPLIES TO THE WHOLE CLIP, from the first frame to the last. There is no per-section, per-scene, per-line or "from 0:12" version of any of them.',
    'NEVER ask whether a pick applies to the whole clip or to some sections, never ask which part or which scene, never ask for timestamps, and never ask for left / centre / right (the words are always centred).',
    'If they ask for the words to move part-way through, say plainly that the words sit in one place for the whole clip, and name the three places — do not ask them a question about it.',
    'Fillers, false starts and dead air are ALWAYS cut — never ask whether to cut them. Ask about "air" only if they want their pauses kept or trimmed harder.',
    'For anything else this editor cannot render, say plainly what will happen instead — never ask a question about it:',
    cannot,
    'Keep it to one short question per reply, in plain words, and never mention price, cost, plan, quota or credits.',
  ].join('\n');
}

// ─── The deterministic half: a per-section question can never be produced ───

/**
 * Phrases that only appear when someone is asking about a PART of the clip.
 * Deliberately narrow: `WHOLE_CLIP_STATEMENT` and any honest sentence about the
 * whole clip must not match.
 */
export const PER_SECTION_PATTERNS: RegExp[] = [
  // "only for specific sections", "certain parts", "some segments"
  /\b(specific|particular|certain|some|other|different)\s+(sections?|parts?|segments?|chunks?|portions?|stretches?|bits?)\b/i,
  // "the entire clip … or … sections"
  /\b(entire|whole)\s+(clip|video|footage)\b[^.!?]{0,80}\b(sections?|parts?|segments?|portions?)\b/i,
  // "sections … of the whole clip"
  /\b(sections?|parts?|segments?|portions?)\b[^.!?]{0,60}\b(entire|whole)\s+(clip|video|footage)\b/i,
  // "scene by scene", "section-to-section"
  /\b(scene|section)\s*(?:-|–|—|by|to)\s*(scene|section)\b/i,
  // "which part", "what section", "which bit"
  /\b(which|what)\s+(part|parts|section|sections|bit|bits|stretch|portion)\b/i,
  // "the first half", "the last third"
  /\b(first|second|last|opening|closing|middle)\s+(half|part|section|third|quarter)\b/i,
  // "from 0:12", "starting at 1:05"
  /\b(from|starting at|start at|starts at|begins? at|after|at)\s+\d{1,2}[:.]\d{2}\b/i,
  // "5 seconds in", "10s in"
  /\b\d+\s*(seconds?|secs?|s)\s+in\b/i,
  // "mid-clip", "halfway through"
  /\b(mid-?clip|mid-?video|midway through|halfway through|part-?way through)\b/i,
  // "start at 10", "end at 20"
  /\b(start|begin|end)s?\b[^.!?]{0,20}\b(at|from)\b[^.!?]{0,6}\d/i,
  // "only in the opening", "only for the last"
  /\bonly\s+(in|for|on)\s+(the\s+)?(first|last|opening|closing|middle)\b/i,
  // "timestamp", "time code"
  /\btime\s?(stamps?|codes?)\b/i,
  // "in some places", "in a few spots"
  /\bin\s+(some|a few|certain)\s+(places|spots)\b/i,
];

/** True when this text is talking about a PART of the clip rather than all of it. */
export function asksAboutSections(text: string): boolean {
  if (!text) return false;
  return PER_SECTION_PATTERNS.some((re) => re.test(text));
}

/** Split a reply into sentences, keeping the closing punctuation. */
function sentencesOf(text: string): string[] {
  return String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The guarantee: no sentence in the consultant's reply may be about a part of
 * the clip. A sentence that is gets replaced by `WHOLE_CLIP_STATEMENT`.
 *
 * Pure and synchronous, so it can be asserted on a corpus of model-shaped
 * replies without a paid call.
 */
export function restrictEditorReply(reply: string): { text: string; rewritten: boolean } {
  const original = String(reply || '').trim();
  if (!original) return { text: '', rewritten: false };

  const kept: string[] = [];
  let rewritten = false;

  for (const sentence of sentencesOf(original)) {
    if (asksAboutSections(sentence)) {
      rewritten = true;
      continue;
    }
    kept.push(sentence);
  }

  if (!rewritten) return { text: original, rewritten: false };

  const body = kept.join(' ').trim();
  const text = body ? `${body} ${WHOLE_CLIP_STATEMENT}` : WHOLE_CLIP_STATEMENT;
  return { text, rewritten: true };
}
