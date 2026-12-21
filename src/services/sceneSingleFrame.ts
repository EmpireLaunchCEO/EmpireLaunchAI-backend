/**
 * A SCENE IS ONE FRAME — NOT A STORYBOARD (owner, Nov 30 2026).
 *
 * What she saw on her real 15s Faceless render (project a8f11132):
 *   - scene 2 came back as a FOUR-PANEL COLLAGE (couch / three phones / fist-pump),
 *   - scene 3 as a THREE-PANEL COLLAGE (couch / checkmark / phone playing),
 *   - the Veo take as a TWO-PANEL SPLIT SCREEN with gibberish green lettering burned in.
 *
 * Why: the planner writes multi-BEAT prompts for a single still. Her real scene 2 read
 * "…the character taps a bright 'generate' button, then a fast animated progress ring
 * spins. Quick montage within the phone: thumbnail tiles rapidly populate into a grid."
 * A still cannot show a sequence, so the image model draws a storyboard instead.
 *
 * Four things live here, all deterministic and free:
 *
 *   1. `singleFrameClause()` — the instruction EVERY still and EVERY Veo call carries:
 *      one frame, one moment, no collage/panels/split screen/lettering.
 *   2. `collapseToSingleMoment()` — the enforcement. A planner-shaped multi-beat prompt
 *      is reduced to the ONE moment it is really about, and what was dropped is
 *      returned so the project metadata can say what happened.
 *   3. `extractVisualMedium()` / `mediumClause()` — the plan's declared medium ("Stylized
 *      2D illustration animation") reached ONLY scene 1's prompt; scenes 2 and 3 were
 *      asked for nothing at all and came back photoreal. The medium is now declared on
 *      every scene, so it is honoured on every call — or measured and refused.
 *   4. `inspectStillFrame()` — the check that can fail. A delivered still whose frame
 *      contains an internal panel gutter (a near-uniform, grid-aligned line spanning the
 *      frame with picture on both sides) is NOT one picture, and is rejected with the
 *      reason. Calibrated on her three real assets: every one of them is rejected here.
 */
import { readGrayImage } from './photoInFrames.js';

/* ───────────────────────── 1. THE CLAUSE EVERY CALL CARRIES ───────────────────── */

/** Appended to every still prompt. The picture is ONE instant, and it carries no words. */
export const SINGLE_FRAME_CLAUSE =
  'ONE FRAME, ONE MOMENT (mandatory): this is a SINGLE picture of ONE instant — one subject, one action, one camera angle. '
  + 'It is NOT a collage, NOT a storyboard, NOT a contact sheet, NOT a comic, NOT a split screen, NOT a before-and-after pair, '
  + 'NOT a grid, NOT a sequence of pictures. Draw NO panels, NO borders or gutters between pictures, and no second view of the same subject. '
  + 'The frame contains NO text of any kind: no words, no letters, no captions, no signs, no logos, no UI labels, no gibberish lettering.';

/** Appended to every Veo prompt: one continuous shot, never a split screen, never lettering. */
export const SINGLE_SHOT_CLAUSE =
  'ONE CONTINUOUS SHOT of ONE moment: a single camera, one subject, one action. '
  + 'No split screen, no side-by-side comparison, no panels, no collage, no before-and-after, no cuts. '
  + 'No text, lettering, captions or signs appear anywhere in the frame.';

export function singleFrameClause(): string {
  return SINGLE_FRAME_CLAUSE;
}

/* ─────────────────── 2. ONE MOMENT OUT OF A MULTI-BEAT PROMPT ─────────────────── */

export interface SingleMomentResult {
  /** The prompt a single frame can actually be drawn from. */
  prompt: string;
  /** True when this function changed the prompt (so the log can say so). */
  changed: boolean;
  /** The beat that was kept — the moment the scene is now about. */
  keptBeat?: string;
  /** The beats that were dropped, verbatim, so nothing is lost silently. */
  droppedBeats: string[];
  /** Plain-words reasons, in the order they applied. */
  reasons: string[];
}

/** A prompt asks for a storyboard outright. These phrases never survive. */
const STORYBOARD_REQUESTS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(?:quick|fast|rapid|short|snappy)\s+montage\b/gi, label: 'a montage' },
  { re: /\bmontage\b/gi, label: 'a montage' },
  { re: /\bsplit[-\s]?screen\b/gi, label: 'a split screen' },
  { re: /\bcollage\b/gi, label: 'a collage' },
  { re: /\bstoryboard\b/gi, label: 'a storyboard' },
  { re: /\bcontact sheet\b/gi, label: 'a contact sheet' },
  { re: /\bcomic[-\s]?(?:strip|panel)s?\b/gi, label: 'a comic strip' },
  { re: /\b(?:multiple|several|two|three|four|six)\s+(?:frames|panels|pictures|images|views|shots)\b/gi, label: 'several frames in one picture' },
  { re: /\bpanels?\b/gi, label: 'panels' },
  { re: /\bbefore[-\s]?and[-\s]?after\b/gi, label: 'a before-and-after pair' },
  { re: /\bbefore\s*\/\s*after\b/gi, label: 'a before-and-after pair' },
  { re: /\bcut(?:s)?\s+to\b/gi, label: 'a cut to another shot' },
];

/** Sequencing connectors: everything after the first one is a SECOND moment. */
const BEAT_CONNECTORS = /(?:,?\s*\b(?:and then|then|after that|afterwards|before that|followed by|immediately|as soon as|next|finally|meanwhile)\b)/i;

/** The overlay/imagery directive other passes append — never scene content. */
const DIRECTIVE_SPLIT = /\s+—\s+(?=Background behind the subject:)/i;

function stripStoryboardRequests(text: string, reasons: string[]): string {
  let out = text;
  for (const { re, label } of STORYBOARD_REQUESTS) {
    if (re.test(out)) {
      out = out.replace(re, ' ');
      reasons.push(`removed ${label}`);
    }
    re.lastIndex = 0;
  }
  return out.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').trim();
}

/** Cut a single sentence at its first sequencing connector: only the first moment stands. */
function firstMomentOf(sentence: string): { head: string; tail: string } {
  const m = sentence.match(BEAT_CONNECTORS);
  if (!m || m.index === undefined) return { head: sentence, tail: '' };
  const head = sentence.slice(0, m.index).replace(/[,;\s]+$/, '').trim();
  const tail = sentence.slice(m.index).trim();
  // A connector at the very start ("Then she smiles") is the beat itself, not a second one.
  if (!head) return { head: sentence, tail: '' };
  return { head, tail };
}

/** Split into beats: sentences first, then any sentence that chains moments. */
function splitBeats(text: string): string[] {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const beats: string[] = [];
  for (const sentence of sentences) {
    const { head, tail } = firstMomentOf(sentence);
    beats.push(head);
    if (tail) beats.push(...splitBeats(tail));
  }
  return beats.filter((b) => b.replace(/[^a-z0-9]/gi, '').length > 0);
}

/** A short opening sentence that DECLARES the medium ("Stylized 2D illustration animation,
 *  vertical 9:16.") is not a beat — it is the style, and it must survive the collapse. */
function isMediumDeclaration(sentence: string): boolean {
  const s = sentence.trim();
  if (!s || s.split(/\s+/).length > 12) return false;
  return /illustrat|cartoon|anime|comic|painterly|watercolou?r|vector|line[- ]?art|claymation|stop[-\s]?motion|pixel art|\b2d\b|\b3d\b|photoreal|photo[-\s]?real|realistic|live[-\s]?action|cinematic|\bgraphics?\b|abstract|gradient|\bui\b|interface|infographic|clean tech/i.test(s);
}

/**
 * THE ENFORCEMENT (brief item 1 + 2): a planner-shaped multi-beat prompt becomes the ONE
 * moment it is really about.
 *
 * Conservative by design — it only touches a prompt that genuinely describes a SEQUENCE:
 * three or more beats, or two beats chained by a connector ("…, then …"). A prompt that
 * describes one moment with a couple of descriptive sentences is left exactly as written.
 * The beat kept is the LONGEST one, because that is the beat the planner described in
 * detail — the moment it was actually picturing — and the choice is returned so the log
 * can say which beat was kept and why (a choice made by position is a choice nobody made).
 */
export function collapseToSingleMoment(raw: string): SingleMomentResult {
  const original = String(raw ?? '');
  if (!original.trim()) return { prompt: original, changed: false, droppedBeats: [], reasons: [] };

  // The imagery/overlay directive is another pass's contract — collapse the scene only.
  const cut = original.search(DIRECTIVE_SPLIT);
  const body = cut >= 0 ? original.slice(0, cut) : original;
  const suffix = cut >= 0 ? original.slice(cut) : '';

  const reasons: string[] = [];
  const cleaned = stripStoryboardRequests(body, reasons);

  const sentences = cleaned.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const prefix: string[] = [];
  while (sentences.length > 1 && isMediumDeclaration(sentences[0])) prefix.push(sentences.shift() as string);

  const beats = splitBeats(sentences.join(' '));
  const chained = beats.length === 2 && BEAT_CONNECTORS.test(sentences.join(' '));
  if (beats.length < 3 && !chained) {
    const prompt = [prefix.join(' '), cleaned.trim()].filter(Boolean).join(' ').trim() + suffix;
    const changed = prompt !== original;
    return {
      prompt,
      changed,
      ...(changed ? { keptBeat: cleaned.trim() } : {}),
      droppedBeats: [],
      reasons: changed ? reasons : [],
    };
  }

  let kept = beats[0];
  for (const b of beats) if (b.length > kept.length) kept = b;
  const droppedBeats = beats.filter((b) => b !== kept);
  reasons.push(`kept the longest of ${beats.length} beats (${kept.length} chars) — a still can show one moment`);

  const prompt = [prefix.join(' '), kept].filter(Boolean).join(' ').trim() + suffix;
  return { prompt, changed: prompt !== original, keptBeat: kept, droppedBeats, reasons };
}

/* ─────────────────────────── 3. THE MEDIUM: HONOURED OR REFUSED ───────────────── */

export type VisualMediumFamily = 'illustration' | 'photoreal' | 'unclear';

export interface VisualMedium {
  /** The client's own medium words, e.g. "Stylized 2D illustration animation". */
  text: string;
  family: VisualMediumFamily;
  /** Where it came from — never a silent default. */
  source: 'plan' | 'request';
}

const ILLUSTRATION_WORDS = /illustrat|cartoon|anime|comic|painterly|paint(?:ed|ing)|watercolou?r|vector|line[-\s]?art|claymation|stop[-\s]?motion|pixel art|cel[-\s]?shad|\b2d\b|flat art|\bgraphics?\b|abstract|gradient|\bui\b|interface|infographic|\bicons?\b|diagram|flat[- ]?design|clean tech/i;
const PHOTOREAL_WORDS = /photoreal|photo[-\s]?real|realistic|live[-\s]?action|photograph|dslr|\b8k\b/i;

function mediumFamily(text: string): VisualMediumFamily {
  if (ILLUSTRATION_WORDS.test(text)) return 'illustration';
  if (PHOTOREAL_WORDS.test(text)) return 'photoreal';
  return 'unclear';
}

/** A leading, style-shaped clause that names a medium. Never a whole scene description. */
function mediumFromPrompt(prompt: string): string {
  // A prompt that already CARRIES the clause (applySingleFramePlan wrote it) states the
  // medium at the END, so read it there before looking at the opening words.
  const written = String(prompt || '').match(/MEDIUM \(the same in every scene\): render this exactly as ([^.]{3,80})\./i);
  if (written) return written[1].trim();
  const first = String(prompt || '').split(/(?<=[.!?])\s+/)[0] || '';
  const clause = first.split(/[,:]/)[0].trim();
  if (!clause || clause.split(/\s+/).length > 12) return '';
  if (!ILLUSTRATION_WORDS.test(clause) && !PHOTOREAL_WORDS.test(clause)) return '';
  // A clause that also describes action/setting is scene content, not a medium.
  if (/\b(sits?|sitting|holds?|holding|walks?|taps?|looking|couch|room|street|desk)\b/i.test(clause)) return '';
  return clause;
}

/**
 * THE MEDIUM THE PLAN ASKED FOR. Her plan declared "Stylized 2D illustration animation,
 * vertical 9:16" inside SCENE 1's visual prompt and nowhere else, so scenes 2 and 3 were
 * asked for no medium at all and came back photoreal. Read it once, declare it everywhere.
 * Returns null when nothing names a medium — a medium nobody stated is never invented.
 */
export function extractVisualMedium(
  prompts: Array<string | undefined | null>,
  requestedStyle?: string | null,
): VisualMedium | null {
  for (const p of prompts || []) {
    const text = mediumFromPrompt(String(p || ''));
    if (text) return { text, family: mediumFamily(text), source: 'plan' };
  }
  const stated = String(requestedStyle || '').trim();
  if (stated && stated.split(/\s+/).length <= 12 && (ILLUSTRATION_WORDS.test(stated) || PHOTOREAL_WORDS.test(stated))) {
    return { text: stated, family: mediumFamily(stated), source: 'request' };
  }
  return null;
}

/** The instruction that keeps every scene in the same medium as the one the plan named. */
export function mediumClause(medium: VisualMedium | null | undefined): string {
  if (!medium) return '';
  const guard = medium.family === 'illustration'
    ? ' This brief is a DRAWING: a photoreal frame is a failure, not a variant.'
    : medium.family === 'photoreal'
      ? ' This brief is photographic: an illustrated or cartoon frame is a failure, not a variant.'
      : '';
  return ` — MEDIUM (the same in every scene): render this exactly as ${medium.text}.${guard}`;
}

/* ───────────────────────── 4. THE CHECK THAT CAN FAIL ────────────────────────── */

export interface PanelSeam {
  axis: 'row' | 'column';
  /** Position as a fraction of the frame (0–1). */
  at: number;
  /** How far the seam stands above the frame's typical edge energy. */
  ratio: number;
  /** Standard deviation along the seam line, relative to the whole frame (a gutter is flat). */
  lineUniformity: number;
  /** Brightness step across the seam (0–255). */
  step: number;
}

export interface StillFrameReport {
  /** True only when the frame is ONE picture. */
  ok: boolean;
  width: number;
  height: number;
  /** Internal panel gutters found. Any seam means this is not a single frame. */
  seams: PanelSeam[];
  /** Share of pixels sitting in a flat 3×3 neighbourhood — how drawn vs photographic it looks. */
  flatRatio: number;
  /** Plain-words reason when `ok` is false. */
  reason?: string;
}

/** A storyboard gutter sits ON the panel grid: halves, thirds or quarters of the frame. */
const PANEL_GRID = [1 / 4, 1 / 3, 1 / 2, 2 / 3, 3 / 4];
const GRID_TOLERANCE = 0.05;
/** Edge energy a seam must clear, both absolutely and against the frame's own median. */
const SEAM_ABS_FLOOR = 12;
const SEAM_RATIO = 8;
/** A drawn gutter is a FLAT line: its brightness barely changes along its length. */
const SEAM_LINE_UNIFORMITY_MAX = 0.32;
/** …and it separates two pictures, so there is a real brightness step across it. */
const SEAM_STEP_MIN = 20;
/** A panel gutter runs EDGE TO EDGE: the outer 4% of the frame on each side of the seam
 *  still carries the line. A contour inside one illustration — a phone's screen edge, a
 *  horizon, a table top — stops where its object ends and leaves the margins continuous. */
const SEAM_EDGE_REACH_BAND = 0.04;
const SEAM_EDGE_REACH_FLOOR = 6;
/** Below this share of flat pixels the frame is decisively photographic. */
export const PHOTOREAL_FLAT_RATIO = 0.1;

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function std(values: number[]): number {
  if (!values.length) return 0;
  const m = values.reduce((a, v) => a + v, 0) / values.length;
  return Math.sqrt(values.reduce((a, v) => a + (v - m) ** 2, 0) / values.length);
}

/**
 * THE MEASUREMENT. One decode to greyscale, then two independent readings:
 *
 *   • panel seams — for every row and column, the mean absolute difference to its
 *     neighbour (the same edge measurement the QC gate uses). A seam is a single line
 *     that (a) stands ≥8× above the frame's typical edge energy, (b) sits within 5% of a
 *     panel-grid fraction (1/4, 1/3, 1/2, 2/3, 3/4 — where a storyboard puts its gutters),
 *     (c) is nearly UNIFORM along its length (a drawn gutter is flat; a real photo edge is
 *     not), and (d) separates two sides by a real brightness step. A photograph of a room
 *     does not have a flat line at exactly one third of the frame; her collages do.
 *
 *   • flat ratio — the share of pixels whose 3×3 neighbourhood is uniform. Drawn art is
 *     full of flat fills; a photoreal frame has almost none.
 */
export async function inspectStillFrame(filePath: string): Promise<StillFrameReport> {
  const img = readGrayImage(filePath);
  const { width: W, height: H, data } = img;
  const g = (x: number, y: number) => data[y * W + x];
  const all: number[] = [];
  for (let i = 0; i < data.length; i++) all.push(data[i]);
  const imgStd = std(all);

  const rowEdge = new Array(H - 1).fill(0);
  const colEdge = new Array(W - 1).fill(0);
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) colEdge[x] += Math.abs(g(x, y) - g(x + 1, y));
  for (let x = 0; x < W; x++) for (let y = 0; y < H - 1; y++) rowEdge[y] += Math.abs(g(x, y) - g(x, y + 1));
  for (let i = 0; i < colEdge.length; i++) colEdge[i] /= H;
  for (let i = 0; i < rowEdge.length; i++) rowEdge[i] /= W;

  const onGrid = (fraction: number) => PANEL_GRID.some((g2) => Math.abs(fraction - g2) <= GRID_TOLERANCE);

  function findSeams(edge: number[], len: number, axis: 'row' | 'column'): PanelSeam[] {
    const lo = Math.round(len * 0.06);
    const hi = Math.round(len * 0.94);
    const med = median(edge.slice(lo, hi));
    const seams: PanelSeam[] = [];
    for (let i = lo; i < hi; i++) {
      const value = edge[i];
      if (value < SEAM_ABS_FLOOR || value < med * SEAM_RATIO) continue;
      if (!onGrid(i / len)) continue;
      // EDGE TO EDGE: a gutter crosses the whole frame. Measure the line's own edge at each
      // step along it (allowing ±2 px so a slightly bowed line still counts) and require it
      // to be present in BOTH outer margins. A line that belongs to one object inside the
      // picture (the phone's screen edge) stops short of the frame's edges.
      const lineLen = axis === 'row' ? W : H;
      const perpLen = axis === 'row' ? H : W;
      const edgeAt = (k: number): number => {
        let best = 0;
        for (let d = -2; d <= 2; d++) {
          const j = Math.min(perpLen - 2, Math.max(0, i + d));
          const e = axis === 'row' ? Math.abs(g(k, j) - g(k, j + 1)) : Math.abs(g(j, k) - g(j + 1, k));
          if (e > best) best = e;
        }
        return best;
      };
      const band = Math.max(2, Math.round(lineLen * SEAM_EDGE_REACH_BAND));
      const marginEdge = (from: number, to: number): number => {
        const vals: number[] = [];
        for (let k = from; k < to; k++) vals.push(edgeAt(k));
        return median(vals);
      };
      if (marginEdge(0, band) < SEAM_EDGE_REACH_FLOOR) continue;
      if (marginEdge(lineLen - band, lineLen) < SEAM_EDGE_REACH_FLOOR) continue;
      // The line itself: values ALONG the seam (a gutter is one flat colour).
      const line: number[] = [];
      for (let k = 0; k < (axis === 'row' ? W : H); k++) line.push(axis === 'row' ? g(k, i) : g(i, k));
      const uniformity = imgStd > 0 ? std(line) / imgStd : 0;
      if (uniformity > SEAM_LINE_UNIFORMITY_MAX) continue;
      const before: number[] = [];
      const after: number[] = [];
      for (let k = 0; k < (axis === 'row' ? W : H); k++) {
        before.push(axis === 'row' ? g(k, Math.max(0, i - 4)) : g(Math.max(0, i - 4), k));
        after.push(axis === 'row' ? g(k, Math.min((axis === 'row' ? H : W) - 1, i + 5)) : g(Math.min(W - 1, i + 5), k));
      }
      const step = Math.abs(before.reduce((a, v) => a + v, 0) / before.length - after.reduce((a, v) => a + v, 0) / after.length);
      if (step < SEAM_STEP_MIN) continue;
      // Two gutters of one collage are one seam — keep the strongest of a neighbouring pair.
      if (seams.some((s) => Math.abs(s.at * len - i) <= 2)) continue;
      seams.push({ axis, at: i / len, ratio: Number((value / (med || 1)).toFixed(2)), lineUniformity: Number(uniformity.toFixed(2)), step: Number(step.toFixed(1)) });
    }
    return seams;
  }

  const seams = [...findSeams(rowEdge, H, 'row'), ...findSeams(colEdge, W, 'column')];

  let flat = 0;
  let total = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      let lo = 255;
      let hi = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const v = g(x + dx, y + dy);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo <= 4) flat++;
      total++;
    }
  }
  const flatRatio = total ? flat / total : 0;

  const reason = seams.length
    ? `this still is not one picture — it contains ${seams.length} internal panel gutter${seams.length === 1 ? '' : 's'} `
      + `(${seams.map((s) => `${s.axis} at ${(s.at * 100).toFixed(0)}% of the frame, ${s.ratio}× the frame's edge energy`).join('; ')})`
    : undefined;

  return { ok: seams.length === 0, width: W, height: H, seams, flatRatio: Number(flatRatio.toFixed(3)), ...(reason ? { reason } : {}) };
}

export interface StyleVerdict {
  ok: boolean;
  /** 'not-applicable' when no medium was declared — never a guess. */
  verdict: 'honoured' | 'refused' | 'not-applicable';
  reason?: string;
}

/**
 * THE MEDIUM IS HONOURED OR REFUSED (brief item 4). Refusal is deliberately one-sided and
 * conservative: it fires only when the plan EXPLICITLY asked for a drawing and the still is
 * decisively photographic. A gate that refuses a video for obeying the brief is worse than
 * no gate, so an unclear reading passes and is recorded instead.
 */
export function styleVerdict(medium: VisualMedium | null | undefined, report: Pick<StillFrameReport, 'flatRatio'>): StyleVerdict {
  if (!medium || medium.family !== 'illustration') return { ok: true, verdict: 'not-applicable' };
  if (report.flatRatio < PHOTOREAL_FLAT_RATIO) {
    return {
      ok: false,
      verdict: 'refused',
      reason: `the plan asked for "${medium.text}" and the still came back photographic (flat-pixel share ${report.flatRatio} < ${PHOTOREAL_FLAT_RATIO})`,
    };
  }
  return { ok: true, verdict: 'honoured' };
}

/** The one sentence a client is shown when a still is refused. Never mentions money. */
export function singleFrameClientMessage(sceneNumber: number): string {
  return `I drew scene ${sceneNumber} and it came back as a set of small panels instead of one picture, so I did not use it. I'm drawing it again as a single shot.`;
}

/* ─────────────────────── THE INSTRUCTION THE PLANNER MUST FOLLOW ─────────────── */

/** Appended to the planner request. A scene is a FRAME, not a sequence. */
export function buildPlannerSingleFrameSection(): string {
  return `

ONE SCENE = ONE MOMENT (mandatory — a still cannot show a sequence): every scene's "visualPrompt" describes ONE single frozen instant — ONE subject, ONE action, ONE camera angle, ONE shot. A scene is NEVER a sequence of events.
Forbidden inside a visualPrompt (each of these makes the image model draw a storyboard of small pictures instead of one shot):
  • chains of beats: "then", "and then", "next", "after that", "followed by", "immediately", "as soon as", "finally";
  • montage / storyboard language: "montage", "quick cuts", "cut to", "sequence of", "storyboard", "collage", "contact sheet", "panels", "grid of pictures", "split screen", "side by side", "before and after", "multiple frames";
  • on-screen text of any kind: no captions, no titles, no signs, no UI labels, no words on a screen — say "no readable text" and describe the SHAPE of a screen instead.
The change across the video is carried by the SEQUENCE OF SCENES — one moment each — never by several moments inside one scene. If the story needs the "before" and the "after", they are TWO scenes, not one picture with two halves.
Also: state the visual MEDIUM once, in the SAME words, inside EVERY scene's visualPrompt (for example "stylized 2D illustration animation" or "photoreal cinematic photograph"). The image step is told the medium per scene, so a medium named only in scene 1 is not carried to the others.`;
}

/* ───────────── THE PLAN ITSELF: ONE MOMENT PER SCENE, ONE MEDIUM EVERYWHERE ──── */

/** Marks a prompt the medium clause has already been written into (idempotent). */
const MEDIUM_MARKER = ' — MEDIUM (the same in every scene):';

export interface SceneSingleFrameMeta {
  sceneNumber: number;
  collapsed: boolean;
  keptBeat?: string;
  droppedBeats: string[];
  reasons: string[];
}

export interface SingleFramePlanMeta {
  medium: VisualMedium | null;
  scenes: SceneSingleFrameMeta[];
}

/**
 * Runs on the FINAL plan, after every other visual pass (imagery, components, cast) and
 * before the plan is persisted or a single still is bought:
 *   1. each scene's prompt is reduced to ONE moment (what was dropped is returned);
 *   2. the medium the plan declared is written into EVERY scene, so scene 2 and 3 are no
 *      longer asked for nothing and left to drift photoreal.
 * Mutates the scene objects in place (the plan array is what is persisted AND rendered).
 */
export function applySingleFramePlan<T extends { sceneNumber?: number; visualPrompt?: string | null }>(
  scenes: T[],
  requestedStyle?: string | null,
): SingleFramePlanMeta {
  const prompts = (scenes || []).map((s) => String(s?.visualPrompt || ''));
  const medium = extractVisualMedium(prompts, requestedStyle);
  const out: SceneSingleFrameMeta[] = [];
  (scenes || []).forEach((scene, i) => {
    const raw = prompts[i];
    if (!raw.trim()) return;
    if (raw.includes(MEDIUM_MARKER)) return; // already framed — never rewrite twice
    const single = collapseToSingleMoment(raw);
    const withMedium = medium ? `${single.prompt}${mediumClause(medium)}` : single.prompt;
    scene.visualPrompt = withMedium;
    out.push({
      sceneNumber: Number(scene.sceneNumber) || i + 1,
      collapsed: single.changed,
      ...(single.keptBeat ? { keptBeat: single.keptBeat } : {}),
      droppedBeats: single.droppedBeats,
      reasons: single.reasons,
    });
  });
  return { medium, scenes: out };
}
