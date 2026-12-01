import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';

import {
  CAPTION_FONTS,
  CAPTION_FONT_KEYS,
  captionFontChoices,
  captionFontsDir,
  faceIsInstalled,
  resolveDnaCaptionFont,
} from '../captionFonts.js';
import {
  buildAssDocument,
  burnCaptions,
  sanitiseCaptionStyle,
  type CaptionStyle,
} from '../editCaptionsService.js';
import { runEditCut, type EditRecord, type PriorEdit } from '../editCutService.js';

/**
 * CAPTION FONTS — the Google faces, and the DNA name that chooses the default.
 *
 * Owner, Dec 1: "ok, lets use the Google fonts then" · "the font selection would
 * come from our DNA HARVEST of Fonts".
 *
 * Every assertion here is on the DELIVERED FRAMES, not on the font string: a
 * face that is named in the .ass but not installed renders in libass's fallback,
 * which is exactly the silent failure this file exists to catch. The negative
 * control is built in — `clean` is DejaVu Sans, so any face whose band equals
 * the `clean` band did not load.
 */

const WORK = path.join(process.cwd(), 'temp', 'caption-fonts-tests');

// ─── Helpers ────────────────────────────────────────────────────────────────

function run(cmd: string, args: string[]) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/** A real, encoded clip: flat dark picture, a tone, 2.5s, phone-ish tags. */
function buildClip(width = 360, height = 640, seconds = 2.5): string {
  fs.mkdirSync(WORK, { recursive: true });
  const file = path.join(WORK, `clip-${uuidv4().slice(0, 8)}.mp4`);
  const res = run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=0x101010:s=${width}x${height}:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `aevalsrc='0.2*sin(2*PI*300*t)':s=44100:d=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '96k',
    '-shortest', file,
  ]);
  assert.equal(res.status, 0, `fixture clip must build: ${res.stderr}`);
  return file;
}

const WORDS = [
  { text: 'the', start: 0.40, end: 0.65, confidence: 0.95 },
  { text: 'couch', start: 0.70, end: 1.15, confidence: 0.95 },
  { text: 'is', start: 1.20, end: 1.35, confidence: 0.95 },
  { text: 'great', start: 1.40, end: 1.80, confidence: 0.95 },
];

/**
 * The bottom band of a decoded frame, as greyscale — where captions are drawn.
 * Comparing this between two faces answers "did the renderer really use a
 * different face?" without trusting any string in the file.
 */
function captionBand(file: string, width = 360, height = 640, at = 1.0): Buffer {
  const res = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(res.status, 0, `a frame must decode from ${file}`);
  const full = res.stdout as Buffer;
  assert.equal(full.length, width * height, `the frame must be a full ${width}x${height} frame`);
  return full.subarray(width * Math.floor(height * 0.75), width * height);
}

function inkPixels(band: Buffer): number {
  let n = 0;
  for (const value of band) if (value > 160) n++;
  return n;
}

function differingPixels(a: Buffer, b: Buffer): number {
  assert.equal(a.length, b.length, 'bands must be the same size to be compared');
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 8) n++;
  return n;
}

/** Burn one face onto the clip and hand back the delivered caption band. */
async function bandForFace(clip: string, fontKey: string): Promise<Buffer> {
  const out = path.join(WORK, `face-${fontKey}-${uuidv4().slice(0, 6)}.mp4`);
  const result = await burnCaptions(clip, WORDS as any, { font: fontKey, colour: 'white', size: 'large' }, out);
  assert.ok(result.success, `${fontKey} must burn onto the clip: ${result.error || ''}`);
  return captionBand(out);
}

// ─── 1. The installed set ───────────────────────────────────────────────────

test('every face in the allowlist is really on disk — the image ships all of them', () => {
  const dir = captionFontsDir();
  assert.ok(fs.existsSync(dir), `the shipped font directory must exist: ${dir}`);

  const missing = CAPTION_FONT_KEYS.filter((key) => !faceIsInstalled(CAPTION_FONTS[key]));
  assert.deepEqual(missing, [], `these faces are in the allowlist but not installed: ${missing.join(', ')}`);

  // The six Google faces are the OFL ones we ship ourselves; the three DejaVu
  // faces stay as the fallback tier so nothing already working breaks.
  const google = CAPTION_FONT_KEYS.filter((k) => CAPTION_FONTS[k].tier === 'google');
  const fallback = CAPTION_FONT_KEYS.filter((k) => CAPTION_FONTS[k].tier === 'fallback');
  assert.equal(google.length, 6, 'six curated Google faces');
  assert.deepEqual(fallback.sort(), ['classic', 'clean', 'typewriter'], 'the three DejaVu fallbacks stay');

  // The picker renders the same list the renderer accepts — one allowlist, not two.
  const choices = captionFontChoices();
  assert.deepEqual(choices.map((c) => c.key), CAPTION_FONT_KEYS);
  assert.ok(choices.every((c) => c.installed), 'every offered face must be installed');
});

// ─── 2. Each face really renders differently ────────────────────────────────

test('each allowlisted face draws a measurably different caption band in the delivered frames', async () => {
  const clip = buildClip();
  const bands = new Map<string, Buffer>();

  for (const key of CAPTION_FONT_KEYS) {
    bands.set(key, await bandForFace(clip, key));
  }

  // Every face draws SOMETHING (a face that failed to load would still draw the
  // fallback, so this alone is not enough — the pairwise check below is the
  // real one).
  for (const [key, band] of bands) {
    assert.ok(inkPixels(band) > 200, `${key} must actually draw caption text, got ${inkPixels(band)} px`);
  }

  // Every pair differs. A face that silently fell back to libass's default would
  // render pixel-identical to `clean` (DejaVu Sans), which is the defect this
  // catches — it is exactly what happened before the bold flag was fixed.
  const keys = [...bands.keys()];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const diff = differingPixels(bands.get(keys[i])!, bands.get(keys[j])!);
      assert.ok(
        diff > 200,
        `${keys[i]} (${CAPTION_FONTS[keys[i] as keyof typeof CAPTION_FONTS].family}) and ${keys[j]} ` +
          `(${CAPTION_FONTS[keys[j] as keyof typeof CAPTION_FONTS].family}) must not render the same band — ` +
          `${diff} differing pixels`,
      );
    }
  }
});

// ─── 3. A font value can never be a free-text name ──────────────────────────

test('a font value that is not on the allowlist falls back to the default face — in the frames, and it says so', async () => {
  const clip = buildClip();
  const cleanBand = await bandForFace(clip, 'clean');

  // Size is held at `large` so the ONLY thing that can move the band is the face.
  const attempts = [
    { font: 'Comic Sans MS', size: 'large' },
    { font: '../../etc/passwd', size: 'large' },
    { font: 'Anton:fontsdir=/tmp', size: 'large' },
    { fontFamily: 'Helvetica Neue', size: 'large' },
  ];

  for (const attempt of attempts) {
    const { style, rejected } = sanitiseCaptionStyle(attempt);
    assert.equal(style.font.key, 'clean', `${JSON.stringify(attempt)} must fall back to the default face`);
    assert.equal(rejected.length, 1, `${JSON.stringify(attempt)} must be reported, not swallowed`);
    assert.match(rejected[0], /^font:/, 'the log must say which value was refused');

    // The client's string is nowhere in the subtitle document the renderer reads.
    const doc = buildAssDocument(
      [{ start: 0, end: 2, text: 'the couch' }],
      style as CaptionStyle,
      360,
      640,
    );
    const styleLine = doc.split('\n').find((l) => l.startsWith('Style: Caption')) || '';
    assert.ok(!styleLine.includes(String(attempt.font ?? attempt.fontFamily)), 'no client string may reach the style');
    assert.match(styleLine, /DejaVu Sans/, 'the fallback face is the one drawn');

    // And the picture proves it: the same band as `clean`.
    const out = path.join(WORK, `refused-${uuidv4().slice(0, 6)}.mp4`);
    const result = await burnCaptions(clip, WORDS as any, attempt, out);
    assert.ok(result.success, result.error || '');
    assert.equal(
      differingPixels(cleanBand, captionBand(out)),
      0,
      `${JSON.stringify(attempt)} must render exactly the default face`,
    );
  }
});

// ─── 4. The DNA name chooses the default ────────────────────────────────────

test('a DNA font name that IS an installed face is used as the default face', async () => {
  // Names the harvest actually reads carry a weight word; the weight is not
  // part of the identity.
  for (const [name, key] of [
    ['Poppins ExtraBold', 'geometric'],
    ['Poppins', 'geometric'],
    ['Lato Bold', 'humanist'],
    ['Anton', 'display'],
    ['PT Serif', 'editorial'],
    ['Varela Round', 'rounded'],
    ['Space Mono', 'code'],
  ] as Array<[string, string]>) {
    const resolved = resolveDnaCaptionFont(name);
    assert.ok(resolved, `${name} must resolve`);
    assert.equal(resolved!.exact, true, `${name} is installed, so it is an exact match`);
    assert.equal(resolved!.key, key, `${name} must choose ${key}`);
    assert.equal(resolved!.note, undefined, 'nothing was substituted, so there is nothing to report');
  }

  // Frame proof: the DNA name really draws the face it names.
  const clip = buildClip();
  const resolved = resolveDnaCaptionFont('Poppins ExtraBold')!;
  const fromDna = path.join(WORK, `dna-${uuidv4().slice(0, 6)}.mp4`);
  const burn = await burnCaptions(clip, WORDS as any, { font: resolved.key, colour: 'white', size: 'large' }, fromDna);
  assert.ok(burn.success, burn.error || '');
  assert.equal(burn.style.font.family, 'Poppins');

  const dnaBand = captionBand(fromDna);
  assert.equal(
    differingPixels(dnaBand, await bandForFace(clip, 'geometric')),
    0,
    'the DNA-chosen face must render identically to picking that face by hand',
  );
  assert.ok(
    differingPixels(dnaBand, await bandForFace(clip, 'clean')) > 200,
    'and it must NOT be the fallback face',
  );
});

test('a DNA font name that is not installed is substituted, and the reason is recorded in plain words', async () => {
  const cases: Array<[string, string]> = [
    ['Playfair Display', 'editorial'], // a serif
    ['Montserrat Bold', 'geometric'], // a geometric sans
    ['Roboto Condensed', 'humanist'], // a plain sans
    ['Impact', 'display'], // the punch look
    ['Courier New', 'code'], // a mono
    ['Nunito', 'rounded'], // a rounded face
  ];

  for (const [name, key] of cases) {
    const resolved = resolveDnaCaptionFont(name);
    assert.ok(resolved, `${name} must resolve to a face, never to nothing`);
    assert.equal(resolved!.exact, false, `${name} is not installed, so it must be a substitution`);
    assert.equal(resolved!.key, key, `${name} must fall to ${key}`);
    assert.ok(resolved!.note, `${name} must carry a plain-words reason`);
    assert.ok(resolved!.note!.includes(name), `the reason must name the brand font: "${resolved!.note}"`);
    assert.ok(
      resolved!.note!.includes(resolved!.family),
      `the reason must name the face actually used: "${resolved!.note}"`,
    );
    assert.ok(
      /closest we have/i.test(resolved!.note!),
      `the reason must say it is the closest we have: "${resolved!.note}"`,
    );
  }

  // Frame proof of the substitution: it really renders as the closest face.
  const clip = buildClip();
  const resolved = resolveDnaCaptionFont('Playfair Display')!;
  const out = path.join(WORK, `sub-${uuidv4().slice(0, 6)}.mp4`);
  const burn = await burnCaptions(clip, WORDS as any, { font: resolved.key, colour: 'white', size: 'large' }, out);
  assert.ok(burn.success, burn.error || '');
  assert.equal(burn.style.font.family, 'PT Serif');
  assert.equal(
    differingPixels(captionBand(out), await bandForFace(clip, 'editorial')),
    0,
    'the substituted face must be the one actually drawn',
  );

  // Nothing at all is not an error: no name means the caller keeps its default.
  for (const nothing of [undefined, null, '', '   ', 42, {}, []]) {
    assert.equal(resolveDnaCaptionFont(nothing), null, `${JSON.stringify(nothing)} must resolve to null`);
  }
});

// ─── 5. The card, through the real edit ─────────────────────────────────────

function stubDeps(seen: Array<unknown>, records: EditRecord[]) {
  return {
    storage: { isAvailable: false, async uploadLocalFile() { return { url: '' }; }, async downloadBuffer() { return null; } },
    async findPriorEdit(): Promise<PriorEdit | null> {
      return null;
    },
    async recordEdit(record: EditRecord) {
      records.push(record);
      return { creationId: record.creationId, approvalId: record.approvalId };
    },
    cleanup: {
      async processVideo(videoPath: string) {
        return { success: true, outputPath: videoPath, editsApplied: 0, cuts: [] };
      },
    },
    duration: async () => 2.5,
    // The caption step's real decision logic, without Whisper or a re-encode.
    async captions(_cutPath: string, picks: any) {
      seen.push(picks);
      const { style } = sanitiseCaptionStyle(picks);
      return { applied: true, filePath: _cutPath, cues: [{ start: 0, end: 1, text: 'the couch' }], wordCount: 2, style, rejected: [] };
    },
  };
}

test('the DNA name sets the caption default, the client can override it, and the card records the substitution', async () => {
  const clip = buildClip();
  fs.mkdirSync(WORK, { recursive: true });
  const source = path.join(WORK, `upload-${uuidv4().slice(0, 6)}.mp4`);
  fs.copyFileSync(clip, source);

  // (a) DNA holds an installed face and the client picks nothing → that face.
  {
    const seen: any[] = [];
    const records: EditRecord[] = [];
    const outcome = await runEditCut(
      { userId: 'user-1', videoPath: source, dnaFontName: 'Poppins ExtraBold' },
      stubDeps(seen, records) as any,
    );
    assert.equal(outcome.status, 'completed', outcome.error || '');
    assert.equal(seen[0].font, 'geometric', 'the DNA default must reach the caption step as a KEY');
    assert.equal(outcome.captions.font, 'geometric');
    assert.equal(outcome.captions.fontLabel, CAPTION_FONTS.geometric.label);
    assert.equal(outcome.captions.dnaFont, 'Poppins ExtraBold', 'the card says where the default came from');
    assert.equal(outcome.captions.fontNote, undefined, 'an exact match is not a substitution');
  }

  // (b) DNA holds a face we cannot burn in → closest face, and the card says so.
  {
    const seen: any[] = [];
    const records: EditRecord[] = [];
    const outcome = await runEditCut(
      { userId: 'user-1', videoPath: source, dnaFontName: 'Playfair Display' },
      stubDeps(seen, records) as any,
    );
    assert.equal(outcome.status, 'completed', outcome.error || '');
    assert.equal(seen[0].font, 'editorial');
    assert.equal(outcome.captions.font, 'editorial');
    assert.equal(outcome.captions.dnaFont, 'Playfair Display');
    assert.match(outcome.captions.fontNote || '', /Playfair Display/, 'the card must name the brand font');
    assert.match(outcome.captions.fontNote || '', /PT Serif/, 'the card must name the face actually used');
    // The card is the approval payload — the note has to be on it, not only in the log.
    assert.equal(records.length, 1);
    assert.match(records[0].captions.fontNote || '', /closest we have/i);
  }

  // (c) The client's own pick outranks the DNA, and no DNA note is claimed.
  {
    const seen: any[] = [];
    const records: EditRecord[] = [];
    const outcome = await runEditCut(
      {
        userId: 'user-1',
        videoPath: source,
        dnaFontName: 'Playfair Display',
        captionStyle: { font: 'code', colour: 'yellow', size: 'large' },
      },
      stubDeps(seen, records) as any,
    );
    assert.equal(outcome.status, 'completed', outcome.error || '');
    assert.equal(seen[0].font, 'code', 'the client picked a face — the DNA must not overwrite it');
    assert.equal(outcome.captions.font, 'code');
    assert.equal(outcome.captions.dnaFont, undefined, 'the DNA did not choose this face');
    assert.equal(outcome.captions.fontNote, undefined, 'nothing was substituted, so nothing may be claimed');
  }

  // (d) No DNA name at all → the plain default, no note, no failure.
  {
    const seen: any[] = [];
    const records: EditRecord[] = [];
    const outcome = await runEditCut(
      { userId: 'user-1', videoPath: source },
      stubDeps(seen, records) as any,
    );
    assert.equal(outcome.status, 'completed', outcome.error || '');
    assert.equal(outcome.captions.font, 'clean');
    assert.equal(outcome.captions.dnaFont, undefined);
    assert.equal(outcome.captions.fontNote, undefined);
  }
});
