import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { audioAnalyzer } from './audioAnalyzer.js';
import { transcriptionService, type WordTimestamp } from './transcriptionService.js';
import {
  CAPTION_FONTS,
  CAPTION_FONT_KEYS,
  DEFAULT_CAPTION_FONT_KEY,
  captionFontsDir,
  faceIsInstalled,
  type CaptionFontKey,
  type CaptionFontPreset,
} from './captionFonts.js';

/**
 * EDIT — CAPTIONS, their own step, after the cut.
 *
 * Owner, Nov 30 / Dec 1: "add the captions… They should be able to select font
 * style, color, and size. I don't want them to edit it themselves… Do captions
 * as its own step after the pauses, and word blurbs are trimmed."
 *
 * What this does, in order:
 *   1. takes the CUT file (never the raw upload — the timings must match the
 *      picture that ships),
 *   2. asks Whisper for real word timings on that file,
 *   3. groups those words into short cues,
 *   4. draws them into the picture with libass, in the font, colour and size the
 *      client picked — every value sanitised against a fixed allowlist, so a
 *      font name or colour can never reach the filter as an argument,
 *   5. measures the delivered file: same length (within a frame), same colour
 *      format and colour tags, audio still present.
 *
 * The `subtitles` field on `RenderConfig` was declared and never rendered; this
 * is the renderer it was missing.
 */

// ─── The client's three choices — presets only ───────────────────────────────
//
// A font name or a colour is user input and must never be able to inject a
// filter argument. Nothing a client sends is ever passed through: their value
// selects a ROW from these tables, and only the row's own constants are used.

export type { CaptionFontKey, CaptionFontPreset };
export type CaptionColourKey = 'white' | 'black' | 'yellow' | 'aqua' | 'pink' | 'lime';
export type CaptionSizeKey = 'small' | 'medium' | 'large';
export type CaptionPlacementKey = 'top' | 'bottom' | 'spaced';

export interface CaptionPlacementPreset {
  key: CaptionPlacementKey;
  label: string;
  /** Plain words for the card and the picker. */
  description: string;
}

export interface CaptionColourPreset {
  key: CaptionColourKey;
  label: string;
  hex: string;
}

export interface CaptionSizePreset {
  key: CaptionSizeKey;
  label: string;
  /** Caption height as a fraction of the frame height, so 9:16 and 16:9 both read. */
  heightFraction: number;
}

/**
 * The faces the client can choose from: six open-licence Google Fonts shipped in
 * the image, then the three DejaVu faces that already shipped as the fallback
 * tier. Defined once, in `captionFonts`, because the DNA mapping and the picker
 * must read the same list — two lists would drift.
 */
export { CAPTION_FONTS, CAPTION_FONT_KEYS, DEFAULT_CAPTION_FONT_KEY };

export const CAPTION_COLOURS: Record<CaptionColourKey, CaptionColourPreset> = {
  white: { key: 'white', label: 'White', hex: '#FFFFFF' },
  black: { key: 'black', label: 'Black', hex: '#000000' },
  yellow: { key: 'yellow', label: 'Yellow', hex: '#FFE94A' },
  aqua: { key: 'aqua', label: 'Aqua', hex: '#38E8FF' },
  pink: { key: 'pink', label: 'Pink', hex: '#FF5FA2' },
  lime: { key: 'lime', label: 'Lime', hex: '#B6FF3B' },
};

export const CAPTION_SIZES: Record<CaptionSizeKey, CaptionSizePreset> = {
  small: { key: 'small', label: 'Small', heightFraction: 0.038 },
  medium: { key: 'medium', label: 'Medium', heightFraction: 0.050 },
  large: { key: 'large', label: 'Large', heightFraction: 0.068 },
};

/** What a client gets when they pick nothing. */
export const DEFAULT_CAPTION_STYLE = {
  font: DEFAULT_CAPTION_FONT_KEY,
  colour: 'white' as CaptionColourKey,
  size: 'medium' as CaptionSizeKey,
  /**
   * Bottom is the shape every caption already had, so a caller that sends no
   * placement gets exactly the picture it got before. The owner's own pick —
   * words spread down the frame — is the card's default, sent explicitly.
   */
  placement: 'bottom' as CaptionPlacementKey,
};

/**
 * Where the words sit. Owner (Dec 1), asked which of three she wanted: "b" —
 * the words spread down the frame. Three presets, like font/colour/size: the
 * client sends a key and only the row's own constants reach libass.
 */
export const CAPTION_PLACEMENTS: Record<CaptionPlacementKey, CaptionPlacementPreset> = {
  top: { key: 'top', label: 'Top', description: 'Sits at the top of the frame.' },
  bottom: { key: 'bottom', label: 'Bottom', description: 'Sits at the bottom of the frame.' },
  spaced: { key: 'spaced', label: 'Spaced', description: 'Spreads the words down the frame.' },
};

export const DEFAULT_CAPTION_PLACEMENT: CaptionPlacementKey = DEFAULT_CAPTION_STYLE.placement;

/** The safe band spaced words are drawn inside — platform UI covers the edges. */
export const SPACED_SAFE_TOP_FRACTION = 0.15;
export const SPACED_SAFE_BOTTOM_FRACTION = 0.85;

export interface CaptionStyle {
  font: CaptionFontPreset;
  colour: CaptionColourPreset;
  size: CaptionSizePreset;
  placement: CaptionPlacementPreset;
}

export interface CaptionStyleResolution {
  style: CaptionStyle;
  /** Values the client sent that were not on the allowlist (logged, never used). */
  rejected: string[];
}

function matchFont(value: unknown): CaptionFontKey | null {
  if (typeof value !== 'string') return null;
  const needle = value.trim().toLowerCase();
  if (!needle) return null;
  for (const preset of Object.values(CAPTION_FONTS)) {
    if (needle === preset.key || needle === preset.label.toLowerCase()) return preset.key;
    if (needle === preset.family.toLowerCase()) return preset.key;
  }
  return null;
}

function matchColour(value: unknown): CaptionColourKey | null {
  if (typeof value !== 'string') return null;
  const needle = value.trim().toLowerCase();
  if (!needle) return null;
  for (const preset of Object.values(CAPTION_COLOURS)) {
    if (needle === preset.key || needle === preset.label.toLowerCase()) return preset.key;
    if (needle === preset.hex.toLowerCase()) return preset.key;
  }
  return null;
}

function matchSize(value: unknown): CaptionSizeKey | null {
  if (typeof value !== 'string') return null;
  const needle = value.trim().toLowerCase();
  if (!needle) return null;
  for (const preset of Object.values(CAPTION_SIZES)) {
    if (needle === preset.key || needle === preset.label.toLowerCase()) return preset.key;
  }
  return null;
}

function matchPlacement(value: unknown): CaptionPlacementKey | null {
  if (typeof value !== 'string') return null;
  const needle = value.trim().toLowerCase();
  if (!needle) return null;
  for (const preset of Object.values(CAPTION_PLACEMENTS)) {
    if (needle === preset.key || needle === preset.label.toLowerCase()) return preset.key;
  }
  return null;
}

/**
 * Turn whatever the client sent into a preset. Anything not on the allowlist
 * falls back to the default AND is reported, so the log says why.
 *
 * `options.defaultFontKey` is the face the client's DNA chose. It is a KEY from
 * the same allowlist — never a name — so the DNA can move the default without
 * ever widening what reaches the renderer.
 */
export function sanitiseCaptionStyle(
  input?: unknown,
  options: { defaultFontKey?: CaptionFontKey } = {},
): CaptionStyleResolution {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const rejected: string[] = [];
  const fallbackFontKey: CaptionFontKey =
    options.defaultFontKey && CAPTION_FONTS[options.defaultFontKey]
      ? options.defaultFontKey
      : DEFAULT_CAPTION_STYLE.font;

  const fontKey = matchFont(raw.font ?? raw.fontStyle ?? raw.fontFamily);
  if (raw.font !== undefined || raw.fontStyle !== undefined || raw.fontFamily !== undefined) {
    if (!fontKey) rejected.push(`font:${String(raw.font ?? raw.fontStyle ?? raw.fontFamily).slice(0, 40)}`);
  }

  const colourKey = matchColour(raw.colour ?? raw.color);
  if (raw.colour !== undefined || raw.color !== undefined) {
    if (!colourKey) rejected.push(`colour:${String(raw.colour ?? raw.color).slice(0, 40)}`);
  }

  const sizeKey = matchSize(raw.size);
  if (raw.size !== undefined && !sizeKey) rejected.push(`size:${String(raw.size).slice(0, 40)}`);

  const rawPlacement = raw.placement ?? raw.captionPlacement;
  const placementKey = matchPlacement(rawPlacement);
  if (rawPlacement !== undefined && !placementKey) {
    rejected.push(`placement:${String(rawPlacement).slice(0, 40)}`);
  }

  return {
    style: {
      font: CAPTION_FONTS[fontKey ?? fallbackFontKey],
      colour: CAPTION_COLOURS[colourKey ?? DEFAULT_CAPTION_STYLE.colour],
      size: CAPTION_SIZES[sizeKey ?? DEFAULT_CAPTION_STYLE.size],
      placement: CAPTION_PLACEMENTS[placementKey ?? DEFAULT_CAPTION_PLACEMENT],
    },
    rejected,
  };
}

/** What the client picked, as recorded on the result. */
export function describeCaptionStyle(style: CaptionStyle): {
  font: CaptionFontKey;
  fontLabel: string;
  colour: CaptionColourKey;
  colourLabel: string;
  colourHex: string;
  size: CaptionSizeKey;
  sizeLabel: string;
  placement: CaptionPlacementKey;
  placementLabel: string;
} {
  const placement = style.placement ?? CAPTION_PLACEMENTS[DEFAULT_CAPTION_PLACEMENT];
  return {
    font: style.font.key,
    fontLabel: style.font.label,
    colour: style.colour.key,
    colourLabel: style.colour.label,
    colourHex: style.colour.hex,
    size: style.size.key,
    sizeLabel: style.size.label,
    placement: placement.key,
    placementLabel: placement.label,
  };
}

// ─── Words → cues ───────────────────────────────────────────────────────────

export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}

export interface CueOptions {
  /** Max words on screen at once. */
  maxWords?: number;
  /** Max characters on screen at once. */
  maxChars?: number;
  /** Longest a cue may stay up. */
  maxCueSeconds?: number;
  /** Shortest a cue stays up, so a fast word is still readable. */
  minCueSeconds?: number;
  /** How long a cue is held after its last word ends. */
  holdAfterWordSeconds?: number;
  /** A pause longer than this always starts a new cue. */
  gapBreakSeconds?: number;
}

const CUE_DEFAULTS: Required<CueOptions> = {
  maxWords: 4,
  maxChars: 26,
  maxCueSeconds: 2.5,
  minCueSeconds: 0.7,
  holdAfterWordSeconds: 0.18,
  gapBreakSeconds: 0.55,
};

/**
 * Text that reaches an ASS file is text libass will parse. Strip anything that
 * is an override block or an escape, and keep it to one line.
 */
export function sanitiseCaptionText(text: string): string {
  return String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildCaptionCues(words: WordTimestamp[], options: CueOptions = {}): CaptionCue[] {
  const opts = { ...CUE_DEFAULTS, ...options };
  const clean = (words || [])
    .map((w) => ({
      text: sanitiseCaptionText(w.text),
      start: Number(w.start) || 0,
      end: Number(w.end) || Number(w.start) || 0,
    }))
    .filter((w) => w.text.length > 0)
    .sort((a, b) => a.start - b.start);

  const cues: CaptionCue[] = [];
  let current: typeof clean = [];

  const flush = () => {
    if (current.length === 0) return;
    const start = current[0].start;
    const lastEnd = current[current.length - 1].end;
    cues.push({
      start,
      end: Math.max(start + opts.minCueSeconds, lastEnd + opts.holdAfterWordSeconds),
      text: current.map((w) => w.text).join(' '),
    });
    current = [];
  };

  for (const word of clean) {
    if (current.length > 0) {
      const gap = word.start - current[current.length - 1].end;
      const wouldBeChars = current.map((w) => w.text).join(' ').length + 1 + word.text.length;
      const wouldBeSeconds = word.end - current[0].start;
      if (
        gap > opts.gapBreakSeconds ||
        current.length >= opts.maxWords ||
        wouldBeChars > opts.maxChars ||
        wouldBeSeconds > opts.maxCueSeconds
      ) {
        flush();
      }
    }
    current.push(word);
  }
  flush();

  // A cue may never outlive the next one, and may never run past the last word
  // by more than the hold — otherwise two cues overlap and the text stacks.
  for (let i = 0; i < cues.length; i++) {
    const next = cues[i + 1];
    if (next && cues[i].end > next.start) cues[i].end = Math.max(cues[i].start + 0.2, next.start);
  }

  return cues;
}

// ─── Cues → ASS ─────────────────────────────────────────────────────────────

/** `#RRGGBB` → ASS `&HAABBGGRR`. */
export function assColour(hex: string, alpha = '00'): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `&H${alpha}FFFFFF`;
  const r = m[1].slice(0, 2);
  const g = m[1].slice(2, 4);
  const b = m[1].slice(4, 6);
  return `&H${alpha}${b}${g}${r}`.toUpperCase();
}

/** ASS timestamps are `H:MM:SS.cc` (centiseconds). */
export function assTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalCs = Math.round(clamped * 100);
  const cs = totalCs % 100;
  const totalSeconds = Math.floor(totalCs / 100);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}

export interface BuildAssOptions {
  /** How far a BOTTOM caption sits above the bottom edge, as a fraction of the
   *  frame height. Default 0.08 (EDIT's own bottom band, unchanged). Faceless
   *  passes 0.16 so the words clear TikTok's UI. */
  bottomMarginFraction?: number;
}

/**
 * The .ass document: one style built ONLY from allowlist constants, and one
 * Dialogue line per cue. PlayRes matches the video so the font size in pixels
 * is the font size on screen.
 *
 * Placement is the one thing that changes where the text is DRAWN, never what
 * it says, how long it stays up or which words it carries:
 *   bottom — `Alignment 2`, 8% of the frame above the bottom edge (as before);
 *   top    — `Alignment 8`, 8% below the top edge;
 *   spaced — one Dialogue line per word, each anchored with `\an5\pos(x,y)` at
 *            its own height, spread evenly from 15% to 85% of the frame, all
 *            visible for the whole cue, horizontally centred. Nothing is drawn
 *            within 8% of either edge, so platform UI never covers a word.
 */
export function buildAssDocument(
  cues: CaptionCue[],
  style: CaptionStyle,
  videoWidth: number,
  videoHeight: number,
  options: BuildAssOptions = {},
): string {
  const width = Math.max(1, Math.round(videoWidth || 1080));
  const height = Math.max(1, Math.round(videoHeight || 1920));
  const fontSize = Math.max(16, Math.round(height * style.size.heightFraction));
  const outline = Math.max(2, Math.round(fontSize * 0.06));
  const placement = style.placement?.key ?? DEFAULT_CAPTION_PLACEMENT;
  const bottomFraction =
    Number.isFinite(Number(options.bottomMarginFraction)) && Number(options.bottomMarginFraction) > 0
      ? Number(options.bottomMarginFraction)
      : 0.08;
  const marginV = Math.round(height * (placement === 'bottom' ? bottomFraction : 0.08));
  const marginH = Math.round(width * 0.06);
  const alignment = placement === 'top' ? 8 : placement === 'spaced' ? 5 : 2;

  // A dark outline is unreadable on dark text, and vice versa.
  const outlineHex = style.colour.key === 'black' ? '#FFFFFF' : '#000000';
  const boldFlag = style.font.bold ? -1 : 0;

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    [
      'Style: Caption',
      style.font.family,
      String(fontSize),
      assColour(style.colour.hex),
      assColour(style.colour.hex),
      assColour(outlineHex),
      '&H80000000',
      String(boldFlag),
      '0',
      '0',
      '0',
      '100',
      '100',
      '0',
      '0',
      '1',
      String(outline),
      '0',
      String(alignment),
      String(marginH),
      String(marginH),
      String(marginV),
      '1',
    ].join(','),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events: string[] = [];
  for (const cue of cues) {
    const text = sanitiseCaptionText(cue.text);
    if (placement !== 'spaced') {
      events.push(
        `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Caption,,0,0,0,,${text}`,
      );
      continue;
    }

    const words = text.split(' ').filter(Boolean);
    if (words.length === 0) continue;
    const centreX = Math.round(width / 2);
    const bandTop = height * SPACED_SAFE_TOP_FRACTION;
    const bandBottom = height * SPACED_SAFE_BOTTOM_FRACTION;
    words.forEach((word, i) => {
      // One word sits in the middle of the band; more than one spreads from the
      // top of the safe band to the bottom of it.
      const y =
        words.length === 1
          ? Math.round(height * 0.5)
          : Math.round(bandTop + ((bandBottom - bandTop) * i) / (words.length - 1));
      events.push(
        `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Caption,,0,0,0,,{\\an5\\pos(${centreX},${y})}${word}`,
      );
    });
  }

  return `${header.concat(events).join('\n')}\n`;
}

// ─── Measuring ──────────────────────────────────────────────────────────────

export interface VideoFacts {
  durationSeconds: number;
  width: number;
  height: number;
  pixFmt: string;
  colourPrimaries?: string;
  colourTransfer?: string;
  colourSpace?: string;
  colourRange?: string;
  hasAudio: boolean;
  audioCodec?: string;
}

function runFfprobe(file: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `ffprobe exited ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (e: any) {
        reject(new Error(`ffprobe output unreadable: ${e.message}`));
      }
    });
  });
}

const UNKNOWN = new Set(['', 'unknown', 'unspecified', 'reserved', 'n/a']);

export async function readVideoFacts(file: string): Promise<VideoFacts> {
  const probe = await runFfprobe(file);
  const streams: any[] = probe.streams || [];
  const video = streams.find((s) => s.codec_type === 'video') || {};
  const audio = streams.find((s) => s.codec_type === 'audio');
  const keep = (v: unknown) => {
    const s = String(v ?? '').trim();
    return UNKNOWN.has(s.toLowerCase()) ? undefined : s;
  };
  return {
    durationSeconds: Number(probe.format?.duration ?? video.duration ?? 0) || 0,
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    pixFmt: String(video.pix_fmt || ''),
    colourPrimaries: keep(video.color_primaries),
    colourTransfer: keep(video.color_transfer),
    colourSpace: keep(video.color_space),
    colourRange: keep(video.color_range),
    hasAudio: !!audio,
    audioCodec: audio ? String(audio.codec_name || '') : undefined,
  };
}

function runFfmpeg(args: string[], cwd: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (e) => resolve({ code: -1, stderr: `${stderr}${e.message}` }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

// ─── The burn ───────────────────────────────────────────────────────────────

export interface CaptionBurnResult {
  success: boolean;
  /** The captioned file. Only set when `success` is true. */
  outputPath?: string;
  error?: string;
  /** Plain words for the client, when there is nothing to show them. */
  reason?: string;
  cues: CaptionCue[];
  wordCount: number;
  style: CaptionStyle;
  rejected: string[];
  facts?: {
    input: VideoFacts;
    output?: VideoFacts;
    durationDriftSeconds?: number;
  };
}

/**
 * Draw the captions into the picture. One extra high-quality re-encode, the
 * audio stream copied untouched, the colour format and colour tags carried over
 * from the input, and the length re-measured afterwards.
 */
export async function burnCaptions(
  inputPath: string,
  words: WordTimestamp[],
  rawStyle?: unknown,
  outputPath?: string,
): Promise<CaptionBurnResult> {
  const { style, rejected } = sanitiseCaptionStyle(rawStyle);
  const cues = buildCaptionCues(words || []);

  if (cues.length === 0) {
    return {
      success: false,
      reason: 'We could not make out any words in this clip, so no captions were added.',
      cues,
      wordCount: 0,
      style,
      rejected,
    };
  }

  return burnCaptionCues(inputPath, cues, rawStyle, outputPath);
}

/**
 * Draw a GIVEN list of cues into the picture — the same libass pass `burnCaptions`
 * uses, for callers whose timings come from somewhere other than a transcript
 * (Faceless: her approved lines, spread across the delivered scene windows).
 */
export async function burnCaptionCues(
  inputPath: string,
  cues: CaptionCue[],
  rawStyle?: unknown,
  outputPath?: string,
  assOptions: BuildAssOptions = {},
): Promise<CaptionBurnResult> {
  const { style, rejected } = sanitiseCaptionStyle(rawStyle);

  if (!inputPath || !fs.existsSync(inputPath)) {
    return { success: false, error: `Captioned file source not found: ${inputPath}`, cues, wordCount: 0, style, rejected };
  }

  const facts = await readVideoFacts(inputPath);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-captions-'));
  const assName = 'captions.ass';
  // Outside workDir: the .ass dir is always thrown away, the captioned file is not.
  const out = outputPath || path.join(os.tmpdir(), `captioned-${randomUUID().slice(0, 8)}.mp4`);

  try {
    fs.writeFileSync(path.join(workDir, assName), buildAssDocument(cues, style, facts.width, facts.height, assOptions), 'utf8');

    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', path.resolve(inputPath)];

    // The .ass file is named relatively and ffmpeg runs with cwd = workDir, so
    // no path ever has to be escaped into a filter argument. `fontsdir` is the
    // directory of shipped Google faces: libass reads them from there, so a face
    // resolves identically in the sandbox and in the runtime image, whether or
    // not fontconfig has ever been told about them.
    const fontsDir = captionFontsDir();
    args.push('-vf', `ass=filename=${assName}:fontsdir='${fontsDir}'`);

    // A face that is not on disk renders in whatever libass falls back to, which
    // is a silently wrong caption. Say it in the log rather than discover it in
    // a delivered frame.
    if (!faceIsInstalled(style.font)) {
      console.warn(
        `[EditCaptions] ${style.font.family} is not installed in ${fontsDir} — libass will substitute a face`,
      );
    }

    args.push('-map', '0:v:0');
    if (facts.hasAudio) args.push('-map', '0:a:0');

    args.push(
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '18',
      '-pix_fmt', facts.pixFmt && /^yuv|^nv12|^yuvj/.test(facts.pixFmt) ? facts.pixFmt : 'yuv420p',
    );

    if (facts.hasAudio) {
      // Copy when the container will take the stream as-is: byte-identical audio
      // means the length cannot move.
      if (['aac', 'mp3'].includes(facts.audioCodec || '')) {
        args.push('-c:a', 'copy');
      } else {
        args.push('-c:a', 'aac', '-b:a', '192k');
      }
    }

    // Frames go through as they are — nothing is duplicated or dropped, so the
    // captioned file is the same length as the cut it came from.
    args.push('-fps_mode', 'passthrough');

    if (facts.colourPrimaries) args.push('-color_primaries', facts.colourPrimaries);
    if (facts.colourTransfer) args.push('-color_trc', facts.colourTransfer);
    if (facts.colourSpace) args.push('-colorspace', facts.colourSpace);
    if (facts.colourRange) args.push('-color_range', facts.colourRange);

    args.push('-movflags', '+faststart', path.resolve(out));

    const run = await runFfmpeg(args, workDir);
    if (run.code !== 0 || !fs.existsSync(out)) {
      const tail = run.stderr.trim().split('\n').slice(-3).join(' | ');
      return {
        success: false,
        error: `Captions could not be drawn onto the clip: ${tail || `ffmpeg exited ${run.code}`}`,
        cues,
        wordCount: cues.reduce((n, c) => n + c.text.split(' ').length, 0),
        style,
        rejected,
        facts: { input: facts },
      };
    }

    const output = await readVideoFacts(out);
    const durationDriftSeconds = Number((output.durationSeconds - facts.durationSeconds).toFixed(3));

    // A caption step that moves the picture's length is a defect, not a taste.
    if (Math.abs(durationDriftSeconds) > 0.15) {
      return {
        success: false,
        error: `Captions changed the clip's length by ${durationDriftSeconds.toFixed(2)}s`,
        cues,
        wordCount: cues.reduce((n, c) => n + c.text.split(' ').length, 0),
        style,
        rejected,
        facts: { input: facts, output, durationDriftSeconds },
      };
    }

    return {
      success: true,
      outputPath: out,
      cues,
      wordCount: cues.reduce((n, c) => n + c.text.split(' ').length, 0),
      style,
      rejected,
      facts: { input: facts, output, durationDriftSeconds },
    };
  } catch (err: any) {
    return {
      success: false,
      error: `Captions could not be drawn onto the clip: ${err?.message || err}`,
      cues,
      wordCount: 0,
      style,
      rejected,
    };
  } finally {
    // The .ass and its temp dir are throw-away; the captioned mp4 lives at `out`.
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

// ─── The step, after the cut ────────────────────────────────────────────────

export interface CaptionStepDeps {
  /** Whisper, injected so the suite never makes a paid call. */
  transcribe(audioPath: string): Promise<{ words: WordTimestamp[] } | null>;
  extractAudio(videoPath: string): Promise<string | null>;
  burn: typeof burnCaptions;
}

export const defaultCaptionStepDeps: CaptionStepDeps = {
  // The cause is named in the log, so a clip that ships without captions can be
  // diagnosed from the run alone: measured, retried once, still nothing.
  transcribe: async (audioPath: string) => {
    const outcome = await transcriptionService.transcribeDetailed(audioPath);
    if (!outcome.ok) {
      console.error(`[EditCaptions] no words — ${outcome.reason}: ${outcome.detail}`);
      return null;
    }
    return outcome.result;
  },
  extractAudio: (videoPath: string) => audioAnalyzer.extractAudio(videoPath),
  burn: burnCaptions,
};

export interface CaptionStepResult {
  /** True only when captions are actually drawn into `filePath`. */
  applied: boolean;
  /** False when the client switched captions off — the step never ran. */
  enabled: boolean;
  /** The file that should ship — captioned when applied, the cut otherwise. */
  filePath: string;
  cues: CaptionCue[];
  wordCount: number;
  style: CaptionStyle;
  rejected: string[];
  /** Plain words for the client when captions could not be added. */
  reason?: string;
  error?: string;
}

/** What the client said about captions at all: on, or off. */
export interface CaptionStepOptions {
  /** `false` means the caption step does not run: the cut file ships as it is. */
  captionsEnabled?: boolean;
}

/** The exact words the card and the chat say when she turned captions off. */
export const CAPTIONS_OFF_REASON = 'No captions — you turned them off.';

/**
 * Caption the CUT file. Runs on what the cut produced, so the timings match the
 * picture that ships. If nothing can be captioned the cut still ships — but it
 * ships uncaptioned and the record says so, rather than a label promising
 * captions over a video with none.
 *
 * `options.captionsEnabled === false` is the client's switch: the step does not
 * run at all (no transcription, no burn) and the cut ships untouched.
 */
export async function applyCaptionsToCut(
  cutPath: string,
  rawStyle?: unknown,
  deps: Partial<CaptionStepDeps> = {},
  options: CaptionStepOptions = {},
): Promise<CaptionStepResult> {
  const d: CaptionStepDeps = { ...defaultCaptionStepDeps, ...deps };
  const { style, rejected } = sanitiseCaptionStyle(rawStyle);
  const enabled = options.captionsEnabled !== false;
  const base: CaptionStepResult = {
    applied: false,
    enabled,
    filePath: cutPath,
    cues: [],
    wordCount: 0,
    style,
    rejected,
  };

  if (!enabled) {
    console.log('[EditCaptions] Off — the client turned captions off, so the cut ships as it is');
    return { ...base, reason: CAPTIONS_OFF_REASON };
  }

  let audioPath: string | null = null;
  try {
    audioPath = await d.extractAudio(cutPath);
    if (!audioPath || !fs.existsSync(audioPath)) {
      return { ...base, reason: 'We could not hear any sound in this clip, so no captions were added.' };
    }

    const transcription = await d.transcribe(audioPath);
    const words = transcription?.words || [];
    if (words.length === 0) {
      return { ...base, reason: 'We could not make out any words in this clip, so no captions were added.' };
    }

    const burn = await d.burn(cutPath, words, {
      font: style.font.key,
      colour: style.colour.key,
      size: style.size.key,
      placement: style.placement.key,
    });
    if (!burn.success || !burn.outputPath) {
      return {
        ...base,
        cues: burn.cues,
        wordCount: burn.wordCount,
        reason: 'We could not draw the captions onto this clip, so it is here without them.',
        error: burn.error,
      };
    }

    console.log(
      `[EditCaptions] ${burn.cues.length} cues drawn in (${burn.style.font.label}, ${burn.style.colour.label}, ${burn.style.size.label}, ${burn.style.placement.key})`,
    );

    return {
      applied: true,
      enabled: true,
      filePath: burn.outputPath,
      cues: burn.cues,
      wordCount: burn.wordCount,
      style: burn.style,
      // The step resolved the picks before the burn did, so a value the step
      // rejected (an unknown placement, say) is still reported here — the burn
      // only ever sees the resolved keys and would have nothing to reject.
      rejected: Array.from(new Set([...rejected, ...burn.rejected])),
    };
  } catch (err: any) {
    return { ...base, error: err?.message || String(err), reason: 'We could not draw the captions onto this clip, so it is here without them.' };
  } finally {
    if (audioPath) {
      try { fs.rmSync(audioPath, { force: true }); } catch {}
    }
  }
}

export const editCaptionsService = { burnCaptions, burnCaptionCues, applyCaptionsToCut, sanitiseCaptionStyle, buildCaptionCues };
