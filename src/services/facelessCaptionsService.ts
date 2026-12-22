/**
 * FACELESS CAPTIONS — her words, at the placement she picked in her chat.
 *
 * Owner, Dec 21: in her chat (project 15fc1e8c, render d1faaf09) the AI asked
 * "Where should the on-screen captions live for the whole clip: TOP, BOTTOM, or
 * SPREAD DOWN the frame?", she answered "Bottom", the assistant said "Locked: …
 * captions at the bottom" — and the render came out with NO captions at all.
 * Rule 16: a choice the UI offers must reach the output. Rule 29: a label
 * promising what the code doesn't do is a lie.
 *
 * So, deterministically (no LLM):
 *   1. read her placement off the conversation (never invent one — no answer ⇒ no captions);
 *   2. the plan stores it (`metadata.captions = { placement, source: 'chat' }`) and the
 *      preview says it beside Platform and Background/look;
 *   3. at render, after the overlays and the duration fit, her APPROVED lines are burned
 *      into the delivered file through the SAME ASS + libass path EDIT captions use
 *      (buildAssDocument / burnCaptionCues), timed inside each delivered scene window,
 *      with cues suppressed inside the end-flash window so the two never stack.
 *
 * The words are the scene's approved narration line — the REAL spelling, never the TTS
 * spoken form ("Empire Launch AI, dot com").
 */
import {
  CAPTION_COLOURS,
  CAPTION_FONTS,
  CAPTION_PLACEMENTS,
  CAPTION_SIZES,
  burnCaptionCues,
  type CaptionBurnResult,
  type CaptionCue,
  type CaptionPlacementKey,
  type CaptionStyle,
} from './editCaptionsService.js';
import { FLASH_MAX_SECONDS } from './plannerFidelity.js';

/** What the plan stores on the row: where the captions sit, and where that came from. */
export interface FacelessCaptionsRecord {
  placement: CaptionPlacementKey;
  source: 'chat';
}

/** The plain words the preview prints for a placement. */
export function captionsPlacementLabel(placement: CaptionPlacementKey): string {
  if (placement === 'top') return 'top';
  if (placement === 'spaced') return 'spread down';
  return 'bottom';
}

/** True when the string is one of the three keys the renderer knows. */
export function isCaptionPlacement(value: unknown): value is CaptionPlacementKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CAPTION_PLACEMENTS, value);
}

/** Read the stored record off project metadata. Anything malformed ⇒ null (no captions). */
export function normalizeCaptionsRecord(raw: unknown): FacelessCaptionsRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isCaptionPlacement(r.placement)) return null;
  return { placement: r.placement, source: 'chat' };
}

// ─── Her answer, read off her own turns ─────────────────────────────────────

const CAPTIONS_OFF_RE = /\b(no|without|none|zero|skip|disable|disabled|off|don'?t|do not)\b/;
const CAPTIONS_WORD_RE = /\b(captions?|text|words|subtitles?)\b/;
const CAPTIONS_QUESTION_RE = /\b(captions?|on-screen text|words)\b/;

/** The assistant turn that ASKS where the captions sit (TOP / BOTTOM / SPREAD DOWN). */
function isCaptionsQuestion(text: string): boolean {
  const t = String(text ?? '');
  if (!CAPTIONS_QUESTION_RE.test(t)) return false;
  return /\btop\b/i.test(t) && /\bbottom\b/i.test(t) && /\bspread\b/i.test(t);
}

/** Her short answer → a placement key, 'off' when she said no captions, or null
 *  when the turn is not an answer at all (a brief, a request, a comment). */
export function parseCaptionsAnswer(text: string): CaptionPlacementKey | 'off' | null {
  const raw = String(text ?? '')
    .replace(/\u2019/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return null;
  // "No captions, except for at the end showing EmpireLaunchAi.com at the bottom"
  // mentions "bottom" — it is a NO, never a bottom placement.
  if (CAPTIONS_OFF_RE.test(raw) && CAPTIONS_WORD_RE.test(raw)) return 'off';
  if (/^(no|none|nope|nah|off|nothing)\b/.test(raw)) return 'off';
  // Only a short answer can be a placement — a brief or a sentence that happens to
  // contain "bottom" is not her answering this question.
  const words = raw.split(' ').filter(Boolean);
  if (words.length > 6) return null;
  if (/\bspread\b/.test(raw)) return 'spaced';
  if (/\bbottom\b/.test(raw)) return 'bottom';
  if (/\btop\b/.test(raw)) return 'top';
  return null;
}

/**
 * Where she said the captions sit, read off her conversation — deterministic.
 *
 *   • after an assistant turn that asks the captions question, her next turn is
 *     the answer;
 *   • when the transcript carries only her answers (no question turns), a short
 *     placement answer in one of her own turns is her answer.
 * No answer, or an explicit "no captions" ⇒ null (never invent a placement).
 */
export function captionsPlacementFromConversation(
  conversation?: Array<{ role?: string; content?: unknown }> | null,
): FacelessCaptionsRecord | null {
  const turns = (conversation ?? []).filter(
    (m): m is { role?: string; content: string } => !!m && typeof m.content === 'string',
  );
  let outcome: CaptionPlacementKey | 'off' | null = null;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.role !== 'user') continue;
    const prev = turns[i - 1];
    const answersQuestion = !!prev && prev.role === 'assistant' && isCaptionsQuestion(prev.content);
    if (!answersQuestion) {
      // A question-less transcript still carries her answer as its own turn.
      const standalone = parseCaptionsAnswer(t.content);
      if (standalone) outcome = standalone;
      continue;
    }
    const answer = parseCaptionsAnswer(t.content);
    if (answer) outcome = answer;
  }
  if (!outcome || outcome === 'off') return null;
  return { placement: outcome, source: 'chat' };
}

// ─── Her lines → timed cues ─────────────────────────────────────────────────

export interface FacelessCaptionLine {
  sceneNumber: number;
  /** The scene's APPROVED narration line — the real spelling. */
  text: string;
  startSec: number;
  endSec: number;
}

export interface FacelessCaptionCue extends CaptionCue {
  sceneNumber: number;
}

export interface FacelessCueOptions {
  /** Max words on screen at once (default 4). */
  maxWords?: number;
  /** Max characters on screen at once (default 30). */
  maxChars?: number;
  /** The end-flash window in DELIVERED seconds — cues inside it are suppressed. */
  flashWindow?: { startSec: number; endSec: number } | null;
  /** Shortest cue worth showing; shorter than this after clipping ⇒ dropped. */
  minCueSeconds?: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Split each approved line into short cues (max ~4 words / ~30 chars), one cue at
 * a time, in order, every word shown exactly once. Timed across that scene's
 * delivered window proportional to word length, and kept inside the window.
 * Cues inside the end-flash window are suppressed so the two never stack.
 */
export function buildFacelessCaptionCues(input: {
  lines: FacelessCaptionLine[];
  flashWindow?: { startSec: number; endSec: number } | null;
  maxWords?: number;
  maxChars?: number;
  minCueSeconds?: number;
}): FacelessCaptionCue[] {
  const maxWords = Math.max(1, Math.floor(Number(input.maxWords ?? 4)));
  const maxChars = Math.max(6, Math.floor(Number(input.maxChars ?? 30)));
  const minCue = Number.isFinite(Number(input.minCueSeconds)) ? Number(input.minCueSeconds) : 0.2;
  const flash =
    input.flashWindow && input.flashWindow.endSec > input.flashWindow.startSec
      ? { startSec: Math.max(0, input.flashWindow.startSec), endSec: input.flashWindow.endSec }
      : null;

  const out: FacelessCaptionCue[] = [];
  for (const line of input.lines ?? []) {
    const start = Math.max(0, Number(line.startSec) || 0);
    const end = Number(line.endSec) || 0;
    const words = String(line.text ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter(Boolean);
    if (!words.length || !(end > start)) continue;

    const groups: string[][] = [];
    let current: string[] = [];
    for (const w of words) {
      if (current.length > 0) {
        const chars = current.join(' ').length + 1 + w.length;
        if (current.length >= maxWords || chars > maxChars) {
          groups.push(current);
          current = [];
        }
      }
      current.push(w);
    }
    if (current.length) groups.push(current);

    // Proportional to word length (+1 for the space), so a longer word stays up longer.
    const weight = (g: string[]) => g.reduce((n, w) => n + w.length + 1, 0);
    const totalWeight = groups.reduce((n, g) => n + weight(g), 0) || 1;
    const span = end - start;
    let cursor = start;
    for (const g of groups) {
      const cueStart = cursor;
      const cueEnd = cursor + (span * weight(g)) / totalWeight;
      cursor = cueEnd;
      let s = cueStart;
      let e = cueEnd;
      if (flash) {
        if (s >= flash.startSec) continue; // inside the end flash ⇒ suppressed
        if (e > flash.startSec) e = flash.startSec; // clipped: the two never stack
      }
      if (e - s < minCue) continue;
      out.push({
        sceneNumber: Number(line.sceneNumber),
        start: round3(s),
        end: round3(e),
        text: g.join(' '),
      });
    }
  }
  return out;
}

/**
 * The end-flash window in DELIVERED seconds. The flash was drawn on the pre-fit
 * file over its last `dur` seconds; the length fit retimes the whole file by
 * `timeScale`, so in the delivered file the flash occupies the last `dur × scale`.
 */
export function deliveredFlashWindow(input: {
  flash?: { durationSec?: number } | null;
  deliveredEndSec: number;
  timeScale?: number;
}): { startSec: number; endSec: number } | null {
  if (!input.flash) return null;
  const dur = Math.min(FLASH_MAX_SECONDS, Math.max(0.2, Number(input.flash.durationSec ?? 1.2)));
  const scale = Number.isFinite(Number(input.timeScale)) && Number(input.timeScale) > 0 ? Number(input.timeScale) : 1;
  const endSec = Number(input.deliveredEndSec) || 0;
  if (!(endSec > 0)) return null;
  const startSec = Math.max(0, endSec - dur * scale);
  return { startSec: round3(startSec), endSec: round3(endSec) };
}

// ─── The burn ───────────────────────────────────────────────────────────────

/** How far a BOTTOM Faceless caption sits above the bottom edge: 16% of the
 *  frame — above TikTok's UI (the brief's 15–18% band). */
export const FACELESS_CAPTION_BOTTOM_MARGIN_FRACTION = 0.16;

/** Bold white text, black outline, large enough for mobile. */
export function facelessCaptionStyle(placement: CaptionPlacementKey): CaptionStyle {
  return {
    font: CAPTION_FONTS.geometric,
    colour: CAPTION_COLOURS.white,
    size: CAPTION_SIZES.large,
    placement: CAPTION_PLACEMENTS[placement],
  };
}

/** Burn the cues into the delivered file through the same ASS + libass path EDIT uses. */
export async function burnFacelessCaptions(
  videoPath: string,
  cues: CaptionCue[],
  placement: CaptionPlacementKey,
  outputPath?: string,
): Promise<CaptionBurnResult> {
  const style = facelessCaptionStyle(placement);
  return burnCaptionCues(
    videoPath,
    cues,
    { font: style.font.key, colour: style.colour.key, size: style.size.key, placement: style.placement.key },
    outputPath,
    { bottomMarginFraction: FACELESS_CAPTION_BOTTOM_MARGIN_FRACTION },
  );
}

export const facelessCaptionsService = {
  captionsPlacementFromConversation,
  parseCaptionsAnswer,
  normalizeCaptionsRecord,
  captionsPlacementLabel,
  buildFacelessCaptionCues,
  deliveredFlashWindow,
  facelessCaptionStyle,
  burnFacelessCaptions,
};
