/**
 * THE WORDS BEFORE THE MONEY (owner decision, Dec 11 — SCRIPT-BEFORE-RENDER.md).
 *
 * Twenty-eight renders have been judged bad, and every one of them was discovered
 * AFTER it was paid for. The cheapest defect filter we own is two lines of text shown
 * before anything is bought. So the Faceless launch is split in two:
 *
 *   PHASE 1 — plan (cheap): the plan, the scene durations, the client-copy fit, the
 *             dropped list and the end-flash spec are built and stored on a DRAFT
 *             project. No image, voice or Veo call. No quota.
 *   PHASE 2 — render: the stored plan is rendered UNCHANGED. If the script the worker
 *             would read is not the script that was approved, the render STOPS instead
 *             of shipping a different video.
 *
 * Everything here is pure (zero LLM, zero paid calls, zero DB) so the two rules that
 * matter are unit-testable:
 *
 *   1. the preview shows the LITERAL strings the video will speak, read off the same
 *      scene rows the worker will read — never a summary, never a paraphrase;
 *   2. the approval is a FINGERPRINT of those rows, so "renders the approved plan" is
 *      a comparison and not a promise.
 */
import { createHash } from 'crypto';
import { typoFixesNotice, type TypoFix } from './clientTypoPass.js';

/** One spoken line of the video: the scene that says it, how long that scene is, and
 *  the exact string it speaks (empty string = the scene says nothing). */
export interface PlannedLine {
  scene: number;
  duration: number;
  line: string;
}

export interface EndFlashSpec {
  text: string;
  position?: string;
  durationSec?: number;
}

/** What the client is shown before a render is paid for. */
export interface ScriptPreview {
  projectId: string;
  status: 'awaiting-approval';
  /** The length the client selected. */
  durationSeconds: number;
  /** The exact spoken lines, in order, one per scene — as they will be spoken. */
  spokenLines: PlannedLine[];
  /** Every sentence of the client's copy, whole, in her order. */
  lines: string[];
  /** The sentences of hers that did not fit — NAMED, never silently lost. */
  droppedLines: string[];
  /** Scenes that will say nothing (no sentence of hers fitted there). */
  silentScenes: number[];
  /** The end card, exactly as it will flash. */
  endFlash: EndFlashSpec | null;
  /** Set when her copy was longer than the length she chose and the script was
   *  SHORTENED to fit (owner, Dec 18): the shortened lines, and her original wording
   *  beside them so she can compare. Absent when nothing was shortened. */
  condensed?: { lines: string[]; original: string[]; trimmed?: Array<{ scene: number; removed: string }> } | null;
  /** A plan costs the client nothing: no image, voice or Veo call, no quota. */
  costUsd: 0;
  quotaConsumed: false;
  /** The fingerprint the render is held to. */
  planHash: string;
  /** The same words as one chat turn, ready to print (never re-worded). */
  chatMessage: string;
}

/** Read the spoken script off the rows the WORKER will read (videoScenes), so the
 *  preview can never describe a different script from the one that renders. */
export function scriptLinesFromScenes(
  scenes: Array<{ sceneNumber: number; duration?: number | null; narration?: string | null }>,
): PlannedLine[] {
  return scenes
    .slice()
    .sort((a, b) => Number(a.sceneNumber) - Number(b.sceneNumber))
    .map((s) => ({
      scene: Number(s.sceneNumber),
      duration: Number(s.duration ?? 0),
      line: String(s.narration ?? '').trim(),
    }));
}

/** The look the video will ACTUALLY render, read off the plan's own scenes (the
 *  visualPrompts the worker will read) — never the chat's promise (owner, Dec 21: the
 *  chat said "clean tech UI + abstract gradient" while the plan was a photoreal creator
 *  desk scene). The establishing scene's prompt, shortened to one readable line. */
export function plannedLookFromScenes(
  scenes: Array<{ sceneNumber?: number | null; visualPrompt?: string | null }>,
  maxChars = 200,
): string | null {
  const ordered = scenes
    .slice()
    .sort((a, b) => Number(a?.sceneNumber ?? 0) - Number(b?.sceneNumber ?? 0));
  for (const s of ordered) {
    const v = String(s?.visualPrompt ?? '').replace(/\s+/g, ' ').trim();
    if (!v) continue;
    if (v.length <= maxChars) return v;
    const cut = v.slice(0, maxChars);
    const at = cut.lastIndexOf(' ');
    return `${(at > 40 ? cut.slice(0, at) : cut).replace(/[\s,;:.\u2014\u2013-]+$/, '')}\u2026`;
  }
  return null;
}

/** The fingerprint of a script: every scene's number, length and exact words. A plan
 *  that differs in any of them is a different video. */
export function planHash(lines: PlannedLine[]): string {
  const canonical = lines
    .map((l) => `${Number(l.scene)}|${Number(l.duration).toFixed(3)}|${String(l.line ?? '').trim()}`)
    .join('\n');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Why the script about to be rendered is not the one that was approved, or null when
 *  they are identical. Names the scene and both strings — a refusal must name its cause. */
export function approvedPlanDiffers(approved: PlannedLine[], current: PlannedLine[]): string | null {
  if (!Array.isArray(approved) || !approved.length) return 'no approved script is stored on this video';
  if (approved.length !== current.length) {
    return `the approved script had ${approved.length} scenes and this video now has ${current.length}`;
  }
  for (let i = 0; i < approved.length; i++) {
    const a = approved[i];
    const c = current[i];
    if (Number(a.scene) !== Number(c.scene)) {
      return `scene ${a.scene} in the approved script is scene ${c.scene} now`;
    }
    if (Number(a.duration).toFixed(3) !== Number(c.duration).toFixed(3)) {
      return `scene ${a.scene} was approved at ${a.duration}s and is now ${c.duration}s`;
    }
    if (String(a.line ?? '').trim() !== String(c.line ?? '').trim()) {
      return `scene ${a.scene} was approved to say "${a.line}" and would now say "${c.line}"`;
    }
  }
  return null;
}

/** Her words as one comparable string: trimmed, inner whitespace collapsed, case kept. */
function comparableWords(lines: string[]): string {
  return lines
    .map((l) => String(l ?? '').trim().replace(/\s+/g, ' '))
    .filter((l) => l.length > 0)
    .join(' ');
}

/** Did the condense pass actually change her words? A condense that hands back her
 *  own lines (the live 30s run: 5 spoken lines byte-identical to her 5 originals)
 *  shortened NOTHING — so the preview must not claim it did and must not print a
 *  comparison of her wording against itself. */
export function condensedChangedHerWords(
  condensed?: { lines: string[]; original: string[] } | null,
): boolean {
  if (!condensed || !Array.isArray(condensed.lines) || !condensed.lines.length) return false;
  const original = Array.isArray(condensed.original) && condensed.original.length
    ? condensed.original
    : condensed.lines;
  const spoken = comparableWords(condensed.lines);
  if (!spoken) return false;
  return spoken !== comparableWords(original);
}

/** The chat turn she reads. Built from the SAME lines array as the preview, so the
 *  message and the script cannot drift. */
export function previewChatMessage(input: {
  durationSeconds: number;
  spokenLines: PlannedLine[];
  droppedLines: string[];
  endFlash: EndFlashSpec | null;
  /** Set when her copy was shortened to fit: her original wording, shown beside it. */
  condensed?: { lines: string[]; original: string[]; trimmed?: Array<{ scene: number; removed: string }> } | null;
  /** The obvious typos corrected in her copy before this plan, so the turn says so. */
  typoFixes?: TypoFix[];
  /** Where the video is for, from her chat answer (metadata.platforms). */
  platforms?: string[];
  /** The look the plan really renders, read off the plan's own scenes. */
  look?: string | null;
  /** Where she said the captions sit (metadata.captions.placement), already a label. */
  captions?: string | null;
}): string {
  // ONE LIST, IN SCENE ORDER: a silent scene is named WHERE IT HAPPENS, never appended
  // after the last spoken scene (the listing used to read Scene 1, 2, 3, 5, then 4).
  const ordered = input.spokenLines.slice().sort((a, b) => Number(a.scene) - Number(b.scene));
  // NOTHING SHORTENED, NOTHING SAID ABOUT SHORTENING (Dec 18): both the "I shortened
  // the script to fit" sentence and the comparison block appear ONLY when the spoken
  // lines actually differ from her original wording.
  const condensedOriginal = condensedChangedHerWords(input.condensed)
    ? input.condensed!.original.slice()
    : [];
  const condensed = condensedOriginal.length > 0;
  const parts: string[] = [
    condensed
      ? `Here is exactly what your ${input.durationSeconds} second video will say, scene by scene. Your copy was longer than ${input.durationSeconds} seconds, so I shortened the script to fit: your hook, your offer and your closing line are all still in it, and nothing was added that you did not say. Nothing is made until you press the green \u201cLooks right, make my video\u201d button.`
      : `Here is exactly what your ${input.durationSeconds} second video will say, scene by scene. Nothing is made until you press the green \u201cLooks right, make my video\u201d button.`,
    '',
  ];
  for (const l of ordered) {
    parts.push(l.line ? `Scene ${l.scene}: \u201c${l.line}\u201d` : `Scene ${l.scene}: (no words)`);
  }
  // AFTER THE SCRIPT, WHAT THE VIDEO WILL ACTUALLY USE (owner, Dec 21): the platform
  // from her own chat answer and the look read off the plan's own scenes — never the
  // chat's promise. Nothing is claimed that the plan does not carry.
  const platforms = (input.platforms ?? []).map((p) => String(p ?? '').trim()).filter(Boolean);
  const look = String(input.look ?? '').replace(/\s+/g, ' ').trim();
  const captions = String(input.captions ?? '').replace(/\s+/g, ' ').trim();
  if (platforms.length || look || captions) {
    parts.push('');
    if (platforms.length) parts.push(`Platform: ${platforms.join(', ')}`);
    if (look) parts.push(`Background/look: ${look}`);
    // WHERE HER CAPTIONS SIT (owner, Dec 21): read off the same plan record the
    // render reads, so what the preview says is what the delivered file carries.
    if (captions) parts.push(`Captions: ${captions}`);
  }
  if (condensed) {
    // HER ORIGINAL WORDING, BESIDE THE SHORTENED LINES, SO SHE CAN COMPARE (owner, Dec 18).
    parts.push('');
    parts.push('Your original wording, for comparison:');
    for (const o of condensedOriginal) parts.push(`\u201c${o}\u201d`);
    // A CLAUSE CUT AT A COMMA IS NAMED, NEVER SILENT (Dec 18 — the 10s trim).
    const trimmed = Array.isArray(input.condensed?.trimmed) ? input.condensed!.trimmed! : [];
    if (trimmed.length) {
      parts.push('');
      parts.push(
        `To fit, I cut the end of ${trimmed.map((t) => `scene ${t.scene} at a comma: \u201c${t.removed}\u201d`).join(', ')}.`,
      );
    }
  }
  if (input.droppedLines.length) {
    parts.push('');
    parts.push(
      `${input.droppedLines.length === 1 ? 'This line of yours does' : `These ${input.droppedLines.length} lines of yours do`} not fit in ${input.durationSeconds} seconds, so the video will not say ${input.droppedLines.length === 1 ? 'it' : 'them'}: ` +
        input.droppedLines.map((d) => `\u201c${d}\u201d`).join(', ') + '.',
    );
  }
  if (input.endFlash?.text) {
    parts.push('');
    parts.push(`The video ends with your site on screen: ${input.endFlash.text}`);
  }
  // A CORRECTION SHE IS NOT TOLD ABOUT IS A CHANGE SHE DID NOT AGREE TO (owner, Dec 11):
  // the typo pass names every word it fixed, right above the lines it fixed them in.
  const typoNotice = typoFixesNotice(input.typoFixes ?? []);
  if (typoNotice) {
    parts.push('');
    parts.push(typoNotice);
  }
  parts.push('');
  // THE BUTTON IT NAMES IS THE GREEN ONE: the only control that starts a render.
  parts.push('Press the green \u201cLooks right, make my video\u201d button and I will make exactly this.');
  return parts.join('\n');
}

/** Assemble the preview from the stored plan. */
export function buildScriptPreview(input: {
  projectId: string;
  durationSeconds: number;
  spokenLines: PlannedLine[];
  sentences: string[];
  droppedLines: string[];
  silentScenes?: number[];
  endFlash: EndFlashSpec | null;
  condensed?: { lines: string[]; original: string[]; trimmed?: Array<{ scene: number; removed: string }> } | null;
  typoFixes?: TypoFix[];
  platforms?: string[];
  look?: string | null;
  captions?: string | null;
}): ScriptPreview {
  const spokenLines = input.spokenLines.slice().sort((a, b) => a.scene - b.scene);
  const silentScenes = input.silentScenes ?? spokenLines.filter((l) => !l.line).map((l) => l.scene);
  return {
    projectId: input.projectId,
    status: 'awaiting-approval',
    durationSeconds: input.durationSeconds,
    spokenLines,
    lines: input.sentences.slice(),
    droppedLines: input.droppedLines.slice(),
    silentScenes: silentScenes.slice(),
    endFlash: input.endFlash,
    ...(condensedChangedHerWords(input.condensed)
      ? { condensed: { lines: input.condensed!.lines.slice(), original: input.condensed!.original.slice(), ...(input.condensed!.trimmed?.length ? { trimmed: input.condensed!.trimmed } : {}) } }
      : {}),
    costUsd: 0,
    quotaConsumed: false,
    planHash: planHash(spokenLines),
    chatMessage: previewChatMessage({
      durationSeconds: input.durationSeconds,
      spokenLines,
      droppedLines: input.droppedLines,
      endFlash: input.endFlash,
      condensed: input.condensed ?? null,
      typoFixes: input.typoFixes ?? [],
      platforms: input.platforms ?? [],
      look: input.look ?? null,
      captions: input.captions ?? null,
    }),
  };
}
