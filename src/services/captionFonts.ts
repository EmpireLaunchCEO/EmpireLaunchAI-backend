import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * CAPTION FONTS — a small, named, open-licence set, and the rule that lets the
 * client's brand DNA pick the default.
 *
 * Owner, Dec 1: *"ok, lets use the Google fonts then"* — and before that:
 * *"the font selection would come from our DNA HARVEST of Fonts"*.
 *
 * Why open-licence faces and not the client's real brand font: a font burnt into
 * a video is *embedded* in the file, and most brand fonts (Helvetica, Gotham,
 * Canva's catalogue, anything from a font shop) do not license embedding. The
 * faces below are OFL/Apache Google Fonts, which do — that is the constraint
 * that decided the list, and it is why a brand font that is not on the list is
 * SUBSTITUTED and the substitution is said out loud on the card, never hidden.
 *
 * Three rules this module exists to keep:
 *   1. A font value is user input. It selects a ROW from `CAPTION_FONTS` and
 *      nothing else; the row's own `family` string is the only thing that ever
 *      reaches libass. A name can never become a filter argument or a path.
 *   2. The three DejaVu faces that already worked stay in the allowlist as the
 *      fallback tier, so nothing a client already chose stops rendering.
 *   3. A DNA name that is not installed is not silently swapped: the run
 *      continues, and `note` says in plain words which face was used instead.
 */

export type CaptionFontKey =
  | 'clean'
  | 'classic'
  | 'typewriter'
  | 'display'
  | 'geometric'
  | 'humanist'
  | 'editorial'
  | 'rounded'
  | 'code';

/** `google` = shipped by us, OFL, embeddable. `fallback` = the OS's DejaVu core. */
export type CaptionFontTier = 'google' | 'fallback';

/** The shape a face has, which is what a brand-font name is matched on. */
export type CaptionFontShape = 'sans' | 'geometric' | 'display' | 'serif' | 'rounded' | 'mono';

export interface CaptionFontPreset {
  key: CaptionFontKey;
  /** Client-facing name — never a font file name. */
  label: string;
  /** The libass family name. The ONLY string that reaches the renderer. */
  family: string;
  bold: boolean;
  tier: CaptionFontTier;
  shape: CaptionFontShape;
  /** The Google Fonts family name, when this face is one of ours. */
  googleName?: string;
  /**
   * Where this face lives. Google faces are shipped in the repo and handed to
   * libass by directory; DejaVu faces come from the image's font package.
   */
  files: string[];
}

/**
 * The curated set. Six Google faces — a clean sans, a geometric, a heavy
 * display for the punch look, a serif, a rounded and a mono — plus the three
 * DejaVu faces that were already shipping.
 *
 * Every face costs image size, so the list stays short and named. Adding a face
 * means adding its .ttf and its OFL licence to public/assets/fonts and a row
 * here; nothing else.
 */
export const CAPTION_FONTS: Record<CaptionFontKey, CaptionFontPreset> = {
  // ── Google Fonts (OFL) — embeddable in video ──────────────────────────────
  display: {
    key: 'display',
    label: 'Bold impact',
    family: 'Anton',
    bold: false,
    tier: 'google',
    shape: 'display',
    googleName: 'Anton',
    files: ['public/assets/fonts/Anton-Regular.ttf'],
  },
  geometric: {
    key: 'geometric',
    label: 'Geometric',
    family: 'Poppins',
    bold: false,
    tier: 'google',
    shape: 'geometric',
    googleName: 'Poppins',
    files: ['public/assets/fonts/Poppins-ExtraBold.ttf'],
  },
  humanist: {
    key: 'humanist',
    label: 'Humanist',
    family: 'Lato',
    bold: false,
    tier: 'google',
    shape: 'sans',
    googleName: 'Lato',
    files: ['public/assets/fonts/Lato-Bold.ttf'],
  },
  editorial: {
    key: 'editorial',
    label: 'Editorial',
    family: 'PT Serif',
    bold: false,
    tier: 'google',
    shape: 'serif',
    googleName: 'PT Serif',
    files: ['public/assets/fonts/PT_Serif-Web-Bold.ttf'],
  },
  rounded: {
    key: 'rounded',
    label: 'Rounded',
    family: 'Varela Round',
    bold: false,
    tier: 'google',
    shape: 'rounded',
    googleName: 'Varela Round',
    files: ['public/assets/fonts/VarelaRound-Regular.ttf'],
  },
  code: {
    key: 'code',
    label: 'Code',
    family: 'Space Mono',
    bold: false,
    tier: 'google',
    shape: 'mono',
    googleName: 'Space Mono',
    files: ['public/assets/fonts/SpaceMono-Bold.ttf'],
  },

  // ── Fallback tier — the three faces that already shipped ──────────────────
  clean: {
    key: 'clean',
    label: 'Clean',
    family: 'DejaVu Sans',
    bold: true,
    tier: 'fallback',
    shape: 'sans',
    files: [
      '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    ],
  },
  classic: {
    key: 'classic',
    label: 'Classic',
    family: 'DejaVu Serif',
    bold: true,
    tier: 'fallback',
    shape: 'serif',
    files: [
      '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
    ],
  },
  typewriter: {
    key: 'typewriter',
    label: 'Typewriter',
    family: 'DejaVu Sans Mono',
    bold: true,
    tier: 'fallback',
    shape: 'mono',
    files: [
      '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
    ],
  },
};

export const CAPTION_FONT_KEYS = Object.keys(CAPTION_FONTS) as CaptionFontKey[];

/** What a client gets when they pick nothing and their DNA says nothing. */
export const DEFAULT_CAPTION_FONT_KEY: CaptionFontKey = 'clean';

/**
 * The directory libass is pointed at so the shipped faces resolve without
 * depending on the image's fontconfig cache. Resolved from this module so it is
 * right in `src/` (tsx) and in `dist/` (production) alike.
 */
export function captionFontsDir(): string {
  const fromModule = path.resolve(fileURLToPath(new URL('../../public/assets/fonts', import.meta.url)));
  const fromCwd = path.resolve(process.cwd(), 'public/assets/fonts');
  for (const candidate of [fromCwd, fromModule]) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return fromModule;
}

/** True when at least one of the face's files is on disk. */
export function faceIsInstalled(preset: CaptionFontPreset): boolean {
  if (preset.tier === 'google') {
    const dir = captionFontsDir();
    return preset.files.some((f) => {
      const abs = path.isAbsolute(f) ? f : path.join(dir, path.basename(f));
      try {
        return fs.existsSync(abs);
      } catch {
        return false;
      }
    });
  }
  return preset.files.some((f) => {
    try {
      return fs.existsSync(f);
    } catch {
      return false;
    }
  });
}

/** The list the picker renders. Installed faces first, then the fallbacks. */
export function captionFontChoices(): Array<{
  key: CaptionFontKey;
  label: string;
  family: string;
  tier: CaptionFontTier;
  shape: CaptionFontShape;
  installed: boolean;
}> {
  return CAPTION_FONT_KEYS.map((key) => {
    const preset = CAPTION_FONTS[key];
    return {
      key: preset.key,
      label: preset.label,
      family: preset.family,
      tier: preset.tier,
      shape: preset.shape,
      installed: faceIsInstalled(preset),
    };
  });
}

// ─── DNA → default face ─────────────────────────────────────────────────────

export interface DnaCaptionFont {
  /** The allowlist row that will actually be rendered. */
  key: CaptionFontKey;
  label: string;
  family: string;
  /** The font name the client's DNA holds, as it was read. */
  requested: string;
  /** True only when the requested name IS an installed face. */
  exact: boolean;
  /** Plain words for the card — present only when the face was substituted. */
  note?: string;
}

/** Weight and style words carry no identity: they are dropped before matching. */
const STYLE_WORDS = [
  'extra bold',
  'extrabold',
  'semi bold',
  'semibold',
  'demi bold',
  'demibold',
  'ultra bold',
  'ultrabold',
  'extra black',
  'ultra black',
  'black',
  'heavy',
  'bold',
  'medium',
  'regular',
  'normal',
  'book',
  'light',
  'thin',
  'hairline',
  'italic',
  'oblique',
  'condensed',
  'narrow',
  'extended',
  'expanded',
  'wide',
];

/** Words that carry the "punch caption" intent rather than a family. */
const HEAVY_WORDS = ['black', 'heavy', 'extra bold', 'extrabold', 'ultra bold', 'impact', 'display'];

function normalise(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function baseName(value: string): string {
  let out = ` ${normalise(value)} `;
  for (const word of STYLE_WORDS) out = out.split(` ${word} `).join(' ');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * What kind of face a brand-font name asks for. Deliberately a keyword table and
 * not a similarity score: the answer has to be explainable in one sentence to
 * the client, and reproducible in a test.
 */
const SHAPE_KEYWORDS: Array<[CaptionFontShape, string[]]> = [
  ['serif', [
    'serif', 'playfair', 'merriweather', 'georgia', 'times', 'garamond', 'lora', 'baskerville',
    'cormorant', 'didot', 'caslon', 'bodoni', 'crimson', 'canela', 'freight', 'minion', 'spectral',
    'cardo', 'libre', 'tiempos', 'publico', 'chronicle', 'sabon', 'garalde', 'antiqua', 'roman',
  ]],
  ['mono', [
    'mono', 'courier', 'code', 'consolas', 'typewriter', 'menlo', 'hack', 'jetbrains', 'inconsolata',
    'firacode', 'typeface mono', 'terminal',
  ]],
  ['rounded', [
    'rounded', 'round', 'nunito', 'quicksand', 'comfortaa', 'baloo', 'fredoka', 'varela', 'sofia',
    'pacifico', 'comic', 'bubble', 'chubby', 'museo sans rounded',
  ]],
  ['display', [
    'impact', 'anton', 'bebas', 'oswald', 'archivo black', 'poster', 'headline', 'title', 'tiktok',
    'banner', 'fatface', 'slab display', 'clarendon',
  ]],
  ['geometric', [
    'geometric', 'montserrat', 'futura', 'gotham', 'proxima', 'circular', 'avenir', 'century gothic',
    'avant', 'josefin', 'raleway', 'dm sans', 'poppins', 'nunito sans', 'ginto', 'graphik',
  ]],
];

/** The installed face that best answers each shape. */
const SHAPE_FACE: Record<CaptionFontShape, CaptionFontKey> = {
  sans: 'humanist',
  geometric: 'geometric',
  display: 'display',
  serif: 'editorial',
  rounded: 'rounded',
  mono: 'code',
};

function shapeOf(name: string): CaptionFontShape {
  const padded = ` ${name} `;
  for (const [shape, keywords] of SHAPE_KEYWORDS) {
    if (keywords.some((k) => padded.includes(` ${k} `) || padded.includes(` ${k}s `))) return shape;
  }
  return 'sans';
}

/** Is this name one of the faces we installed, ignoring weight words? */
function exactFace(name: string): CaptionFontKey | null {
  const wanted = baseName(name);
  if (!wanted) return null;
  for (const key of CAPTION_FONT_KEYS) {
    const preset = CAPTION_FONTS[key];
    if (baseName(preset.family) === wanted) return key;
    if (preset.googleName && baseName(preset.googleName) === wanted) return key;
  }
  return null;
}

/**
 * Turn the font name a client's DNA holds into a caption face.
 *
 * - `null` when the DNA says nothing usable — the caller keeps its own default.
 * - `exact: true` when the name IS an installed face; nothing to report.
 * - otherwise the closest installed face, with `note` in plain words saying the
 *   brand font was not used and which face was used instead. Never silent, and
 *   never a claim that the brand font was used when it was not.
 */
export function resolveDnaCaptionFont(value: unknown): DnaCaptionFont | null {
  if (typeof value !== 'string') return null;
  const requested = value.trim().replace(/\s+/g, ' ');
  if (!requested || requested.length > 60) return null;

  const exactKey = exactFace(requested);
  if (exactKey) {
    const preset = CAPTION_FONTS[exactKey];
    return { key: exactKey, label: preset.label, family: preset.family, requested, exact: true };
  }

  const name = normalise(requested);
  const shape = shapeOf(name);
  const heavy = HEAVY_WORDS.some((w) => name.includes(w));

  // A heavy sans or geometric asks for the punch look, which is the display face.
  let key: CaptionFontKey;
  if (heavy && (shape === 'sans' || shape === 'geometric')) key = 'display';
  else key = SHAPE_FACE[shape];

  const preset = CAPTION_FONTS[key];
  return {
    key,
    label: preset.label,
    family: preset.family,
    requested,
    exact: false,
    note: `Your brand font, "${requested}", is not one we can burn into a video, so these captions are in ${preset.family} — the closest we have.`,
  };
}
