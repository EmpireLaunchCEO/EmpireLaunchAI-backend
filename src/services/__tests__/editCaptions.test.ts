import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import {
  applyCaptionsToCut,
  buildAssDocument,
  buildCaptionCues,
  burnCaptions,
  sanitiseCaptionStyle,
  CAPTION_FONTS,
  CAPTION_COLOURS,
} from '../editCaptionsService.js';
import { runEditCut, type EditRecord, type PriorEdit } from '../editCutService.js';
import { speechCleanupService } from '../speechCleanupService.js';
import { transcriptionService } from '../transcriptionService.js';
import { audioAnalyzer } from '../audioAnalyzer.js';

/**
 * EDIT — CAPTIONS, their own step after the cut (owner, Dec 1).
 *
 * "add the captions… They should be able to select font style, color, and size.
 *  I don't want them to edit it themselves… Do captions as its own step after
 *  the pauses, and word blurbs are trimmed."
 *
 * Everything here runs the REAL graph: a real encoded clip with real colour
 * tags, the real ASS builder, the real libass burn, real ffprobe measurements of
 * the delivered file, and real OCR (tesseract) of decoded frames. The only
 * stubs are the paid pieces — Whisper (a fixture supplies word timings) and R2
 * (an in-memory store) — plus, in the end-to-end test, the words Whisper would
 * have returned, derived from the cut file's OWN audio so they cannot be a
 * timeline somebody invented.
 *
 * The point of the negative controls: the same measurement, run on the file
 * WITHOUT captions, must come back empty. A check that cannot fail proves
 * nothing.
 */

const WORK = path.join(process.cwd(), 'temp', 'edit-captions-tests');

// ─── Helpers ────────────────────────────────────────────────────────────────

function run(cmd: string, args: string[], input?: Buffer) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, input });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function probe(file: string): any {
  const res = run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  assert.equal(res.status, 0, `ffprobe must read ${file}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function duration(file: string): number {
  return Number(probe(file).format?.duration || 0);
}

function videoStream(file: string): any {
  return probe(file).streams.find((s: any) => s.codec_type === 'video');
}

function audioStream(file: string): any {
  return probe(file).streams.find((s: any) => s.codec_type === 'audio');
}

/** A decoded frame, as raw RGB — what a viewer's eye gets. */
function frameRgb(file: string, at: number): { width: number; height: number; data: Buffer } {
  const stream = videoStream(file);
  const res = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(res.status, 0, `a frame must decode from ${file} at ${at}s`);
  const data = res.stdout as Buffer;
  assert.equal(data.length, stream.width * stream.height * 3, `frame at ${at}s must be a full frame`);
  return { width: stream.width, height: stream.height, data };
}

/** What the words on the picture actually say. */
function ocrFrame(file: string, at: number): string {
  const png = path.join(WORK, `ocr-${uuidv4().slice(0, 8)}.png`);
  const shot = run('ffmpeg', ['-y', '-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', png]);
  assert.equal(shot.status, 0, `a frame must be captured from ${file}: ${shot.stderr}`);
  const text = run('tesseract', [png, '-']);
  fs.rmSync(png, { force: true });
  return text.stdout.toLowerCase().replace(/\s+/g, ' ').trim();
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function hexToRgb(hex: string): Rgb {
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}

/** Pixels in the bottom third that are (close to) the caption colour. */
function captionPixels(frame: { width: number; height: number; data: Buffer }, hex: string, tol = 46): number {
  const target = hexToRgb(hex);
  const top = Math.floor(frame.height * 0.66);
  let count = 0;
  for (let y = top; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      const i = (y * frame.width + x) * 3;
      if (
        Math.abs(frame.data[i] - target.r) <= tol &&
        Math.abs(frame.data[i + 1] - target.g) <= tol &&
        Math.abs(frame.data[i + 2] - target.b) <= tol
      ) {
        count++;
      }
    }
  }
  return count;
}

/** How many pixel rows of the bottom third carry caption-coloured pixels. */
function captionBandRows(frame: { width: number; height: number; data: Buffer }, hex: string, tol = 46): number {
  const target = hexToRgb(hex);
  const top = Math.floor(frame.height * 0.66);
  let rows = 0;
  for (let y = top; y < frame.height; y++) {
    let hit = false;
    for (let x = 0; x < frame.width && !hit; x++) {
      const i = (y * frame.width + x) * 3;
      if (
        Math.abs(frame.data[i] - target.r) <= tol &&
        Math.abs(frame.data[i + 1] - target.g) <= tol &&
        Math.abs(frame.data[i + 2] - target.b) <= tol
      ) {
        hit = true;
      }
    }
    if (hit) rows++;
  }
  return rows;
}

/** Regions where somebody is actually speaking, measured on a real audio file. */
function speechRegions(file: string): Array<{ start: number; end: number }> {
  const res = run('ffmpeg', [
    '-hide_banner', '-nostats', '-i', file,
    '-af', 'silencedetect=noise=-30dB:d=0.15',
    '-f', 'null', '-',
  ]);
  const starts = [...res.stderr.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number.parseFloat(m[1]));
  const ends = [...res.stderr.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number.parseFloat(m[1]));
  const total = duration(file);
  const silences = starts.map((start, i) => ({ start, end: ends[i] ?? total }));
  const regions: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start - cursor > 0.12) regions.push({ start: cursor, end: s.start });
    cursor = Math.max(cursor, s.end);
  }
  if (total - cursor > 0.12) regions.push({ start: cursor, end: total });
  return regions;
}

/**
 * A real, encoded clip: dark background, speech-like bursts at known times, and
 * the colour tags a phone clip carries — so "the tags did not change" is a
 * measurement, not a hope.
 */
function buildFixture(speech: Array<[number, number]>, seconds = 5, size = '540x960'): string {
  fs.mkdirSync(WORK, { recursive: true });
  const file = path.join(WORK, `raw-${uuidv4().slice(0, 8)}.mp4`);
  const loud = speech.map(([a, b]) => `between(t,${a},${b})`).join('+');
  const audio = `aevalsrc='if(${loud},0.35*sin(2*PI*300*t),0)':s=44100:d=${seconds}`;
  const res = run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=0x101010:s=${size}:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', audio,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest', file,
  ]);
  assert.equal(res.status, 0, `fixture clip must build: ${res.stderr}`);
  return file;
}

const WORDS = [
  { text: 'the', start: 0.40, end: 0.65 },
  { text: 'couch', start: 0.70, end: 1.15 },
  { text: 'is', start: 1.20, end: 1.35 },
  { text: 'great', start: 1.40, end: 1.80 },
].map((w) => ({ ...w, confidence: 0.95 }));

function speechForWords(words: typeof WORDS): Array<[number, number]> {
  return words.map((w) => [w.start, w.end] as [number, number]);
}

// ─── 1. The words are in the delivered frames ───────────────────────────────

test('the spoken words are in the delivered frames — and the same check on the uncaptioned file is empty', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(speechForWords(WORDS));
  const out = path.join(WORK, `captioned-${uuidv4().slice(0, 6)}.mp4`);

  const burn = await burnCaptions(raw, WORDS, { font: 'clean', colour: 'white', size: 'medium' }, out);
  assert.equal(burn.success, true, `the caption burn must succeed: ${burn.error || ''}`);
  assert.equal(burn.cues.length, 1, `the four words are one short cue: ${JSON.stringify(burn.cues)}`);
  assert.ok(burn.cues[0].start <= 0.45 && burn.cues[0].end >= 1.7, 'the cue covers the words that were spoken');

  // What a viewer reads off the picture, during the words.
  const during = ocrFrame(out, 1.0);
  assert.match(during, /couch/, `the delivered frame must read the spoken words, OCR said: "${during}"`);
  assert.match(during, /great/, `the whole cue must be on the picture, OCR said: "${during}"`);

  // Negative control: the same measurement on the file without captions.
  const control = ocrFrame(raw, 1.0);
  assert.doesNotMatch(control, /couch|great|the couch/, `the uncaptioned file must read nothing — the check has to be able to fail, OCR said: "${control}"`);

  // No caption is left hanging where nothing is said.
  const after = ocrFrame(out, 3.2);
  assert.equal(after, '', `no caption may sit on silence, OCR said: "${after}"`);

  // And it is really ink on the picture, not a sidecar.
  const frame = frameRgb(out, 1.0);
  assert.ok(captionPixels(frame, '#FFFFFF') > 200, 'the caption band must carry the caption colour');
  assert.equal(captionPixels(frameRgb(raw, 1.0), '#FFFFFF'), 0, 'the uncaptioned frame carries none of it');
});

// ─── 2. Length, colour format and colour tags are unchanged ─────────────────

test('the captioned file keeps the length, the colour format and the colour tags of the cut', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(speechForWords(WORDS));
  const out = path.join(WORK, `kept-${uuidv4().slice(0, 6)}.mp4`);

  const before = probe(raw);
  const burn = await burnCaptions(raw, WORDS, { font: 'clean', colour: 'white', size: 'medium' }, out);
  assert.equal(burn.success, true, burn.error || '');
  const after = probe(out);

  const frame = 1 / 30;
  assert.ok(
    Math.abs(Number(after.format.duration) - Number(before.format.duration)) <= frame,
    `the length must not move: ${before.format.duration}s → ${after.format.duration}s`,
  );
  assert.ok(
    Math.abs((burn.facts?.durationDriftSeconds ?? 1)) <= frame,
    `the burn must report its own drift, got ${burn.facts?.durationDriftSeconds}`,
  );

  const vBefore = videoStream(raw);
  const vAfter = videoStream(out);
  assert.equal(vAfter.pix_fmt, vBefore.pix_fmt, 'the colour format must be identical');
  assert.equal(vAfter.color_space, vBefore.color_space, 'colour_space must be identical');
  assert.equal(vAfter.color_primaries, vBefore.color_primaries, 'colour_primaries must be identical');
  assert.equal(vAfter.color_transfer, vBefore.color_transfer, 'colour_transfer must be identical');
  assert.equal(vAfter.color_range, vBefore.color_range, 'colour_range must be identical');
  assert.equal(vAfter.width, vBefore.width);
  assert.equal(vAfter.height, vBefore.height);

  // The picture must not have been colour-shifted to draw the text.
  const meanLuma = (f: { width: number; height: number; data: Buffer }) => {
    let sum = 0;
    for (let i = 0; i < f.data.length; i += 3) sum += f.data[i] + f.data[i + 1] + f.data[i + 2];
    return sum / (f.data.length / 3);
  };
  const lumaBefore = meanLuma(frameRgb(raw, 3.0));
  const lumaAfter = meanLuma(frameRgb(out, 3.0));
  assert.ok(Math.abs(lumaAfter - lumaBefore) < 6, `a frame with no caption must not shift: ${lumaBefore} → ${lumaAfter}`);

  // The audio is still there and is the same stream.
  assert.ok(after.streams.some((s: any) => s.codec_type === 'audio'), 'the sound must survive the caption step');
  assert.equal(audioStream(out).codec_name, audioStream(raw).codec_name, 'the audio codec must be untouched');
});

// ─── 3. Each of the three picks changes the picture ────────────────────────

test('font style, colour and size each change what is rendered', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(speechForWords(WORDS));
  const tag = uuidv4().slice(0, 6);
  const burnTo = async (picks: Record<string, unknown>, name: string) => {
    const out = path.join(WORK, `${name}-${tag}.mp4`);
    const res = await burnCaptions(raw, WORDS, picks, out);
    assert.equal(res.success, true, `${name}: ${res.error || ''}`);
    return out;
  };

  const whiteMedium = await burnTo({ font: 'clean', colour: 'white', size: 'medium' }, 'white-medium');
  const yellowMedium = await burnTo({ font: 'clean', colour: 'yellow', size: 'medium' }, 'yellow-medium');
  const whiteSmall = await burnTo({ font: 'clean', colour: 'white', size: 'small' }, 'white-small');
  const whiteLarge = await burnTo({ font: 'clean', colour: 'white', size: 'large' }, 'white-large');
  const monoMedium = await burnTo({ font: 'typewriter', colour: 'white', size: 'medium' }, 'mono-medium');

  // Colour: the picked colour is the ink.
  const yellowInk = captionPixels(frameRgb(yellowMedium, 1.0), CAPTION_COLOURS.yellow.hex);
  const yellowInWhite = captionPixels(frameRgb(whiteMedium, 1.0), CAPTION_COLOURS.yellow.hex);
  assert.ok(yellowInk > 200, `yellow must actually be drawn, got ${yellowInk} px`);
  assert.ok(yellowInWhite < yellowInk / 4, `white text must not be yellow, got ${yellowInWhite} px`);

  // Size: a bigger pick is a taller band of ink.
  const smallRows = captionBandRows(frameRgb(whiteSmall, 1.0), '#FFFFFF');
  const largeRows = captionBandRows(frameRgb(whiteLarge, 1.0), '#FFFFFF');
  assert.ok(smallRows > 3, `small text must still be legible, got ${smallRows} rows`);
  assert.ok(
    largeRows > smallRows * 1.2,
    `large must be measurably bigger than small: ${smallRows} rows → ${largeRows} rows`,
  );

  // Font style: a different face is a different picture.
  const cleanInk = captionPixels(frameRgb(whiteMedium, 1.0), '#FFFFFF');
  const monoInk = captionPixels(frameRgb(monoMedium, 1.0), '#FFFFFF');
  assert.ok(
    Math.abs(monoInk - cleanInk) / Math.max(cleanInk, 1) > 0.05,
    `the font pick must change the ink on the picture: ${cleanInk} px → ${monoInk} px`,
  );
  assert.notEqual(ocrFrame(whiteMedium, 1.0), '', 'the default face must still be readable');
  assert.match(ocrFrame(monoMedium, 1.0), /couch/, 'the typewriter face must still be readable');
});

// ─── 4. The allowlist cannot be talked around ──────────────────────────────

test('a font name or colour can never become a filter argument, and the defaults are used instead', async () => {
  fs.mkdirSync(WORK, { recursive: true });

  const hostile = {
    font: "DejaVu Sans'); rm -rf /; ass=(",
    colour: '#FF0000:box=1',
    size: 'huge',
  };
  const resolved = sanitiseCaptionStyle(hostile);
  assert.equal(resolved.style.font.key, 'clean', 'an unknown font falls back to the default');
  assert.equal(resolved.style.colour.key, 'white', 'an unknown colour falls back to the default');
  assert.equal(resolved.style.size.key, 'medium', 'an unknown size falls back to the default');
  assert.equal(resolved.rejected.length, 3, `every rejected value must be logged: ${JSON.stringify(resolved.rejected)}`);

  // Nothing from the client can reach the style line: only allowlist constants.
  const ass = buildAssDocument([{ start: 0, end: 1, text: 'hello there' }], resolved.style, 540, 960);
  const styleLine = ass.split('\n').find((l) => l.startsWith('Style: Caption')) || '';
  assert.ok(styleLine.includes(CAPTION_FONTS.clean.family), 'the style line uses the allowlist family');
  assert.ok(!/rm -rf|box=1|huge/i.test(ass), 'no client text reaches the subtitle document');
  assert.ok(!/[;]/.test(styleLine), 'the style line cannot carry a filter separator');

  // And a hostile pick still produces a real, readable captioned file.
  const raw = buildFixture(speechForWords(WORDS));
  const out = path.join(WORK, `hostile-${uuidv4().slice(0, 6)}.mp4`);
  const burn = await burnCaptions(raw, WORDS, hostile, out);
  assert.equal(burn.success, true, `a hostile pick must not break the burn: ${burn.error || ''}`);
  assert.equal(burn.style.font.key, 'clean');
  assert.match(ocrFrame(out, 1.0), /couch/, 'the default style must still be drawn');
});

// ─── 5. End to end: captions on the CUT file, in the Edit box ───────────────

test('the edit burns captions onto the CUT file, and the record says what was used', async (t) => {
  fs.mkdirSync(WORK, { recursive: true });

  // 6s clip: a filler, a 2.0s frozen gap, then the real take.
  const raw = buildFixture(
    [[0.30, 0.55], [0.80, 1.40], [3.40, 3.90], [3.95, 4.40]],
    6,
  );
  const originalDuration = duration(raw);

  const cutWords = [
    { text: 'um', start: 0.30, end: 0.55 },
    { text: 'today', start: 0.80, end: 1.40 },
    { text: 'couch', start: 3.40, end: 3.90 },
    { text: 'great', start: 3.95, end: 4.40 },
  ].map((w) => ({ ...w, confidence: 0.95 }));

  const objects = new Map<string, Buffer>();
  const records: EditRecord[] = [];
  let cutPath: string | undefined;
  const captionAudioInputs: string[] = [];

  const storage = {
    isAvailable: true,
    async uploadLocalFile(localPath: string, userId: string, prefix: string) {
      const key = `${prefix}/${userId}/${uuidv4()}.mp4`;
      objects.set(key, fs.readFileSync(localPath));
      return { url: `https://r2.example/${key}`, r2Key: key };
    },
    async downloadBuffer(key: string) {
      return objects.get(key) ?? null;
    },
  };

  // The words Whisper would return for the CUT file, derived from the cut's OWN
  // audio: every spoken region becomes one word, in the order it is spoken. The
  // timings are therefore measured, never invented.
  const LABELS = ['table', 'chair', 'lamp', 'rug'];
  const captionStep = async (file: string, picks: unknown) =>
    applyCaptionsToCut(file, picks, {
      async transcribe(audioPath: string) {
        captionAudioInputs.push(audioPath);
        const regions = speechRegions(audioPath);
        return {
          words: regions.slice(0, LABELS.length).map((r, i) => ({
            text: LABELS[i],
            start: r.start,
            end: r.end,
            confidence: 1,
          })),
        };
      },
    });

  const deps = {
    storage,
    async findPriorEdit(): Promise<PriorEdit | null> {
      return null;
    },
    async recordEdit(record: EditRecord) {
      records.push(record);
      return { creationId: record.creationId, approvalId: record.approvalId };
    },
    cleanup: {
      async processVideo(videoPath: string, _userId?: string, options?: { pauseThresholdSeconds?: number }) {
        const res = await speechCleanupService.processVideo(videoPath, undefined, options);
        cutPath = res.outputPath;
        return res;
      },
    },
    duration: (file: string) => audioAnalyzer.getDuration(file),
    captions: captionStep,
  };

  const transcribe = transcriptionService.transcribe;
  const noise = audioAnalyzer.detectNoiseSpikes;
  (transcriptionService as any).transcribe = async () => ({ fullText: 'um today couch great', words: cutWords, duration: 6 });
  (audioAnalyzer as any).detectNoiseSpikes = async () => [];
  t.after(() => {
    (transcriptionService as any).transcribe = transcribe;
    (audioAnalyzer as any).detectNoiseSpikes = noise;
  });

  const outcome = await runEditCut(
    {
      userId: 'user-1',
      videoPath: raw,
      captionStyle: { font: 'typewriter', colour: 'yellow', size: 'large' },
    },
    deps,
  );
  assert.equal(outcome.status, 'completed', `the edit must complete: ${outcome.error || ''}`);

  // ── The caption step ran on the CUT, not the upload ──────────────────────
  assert.ok(cutPath && fs.existsSync(cutPath), 'the cut file must exist');
  assert.equal(captionAudioInputs.length, 1, 'the caption step runs exactly once, on the cut');
  const cutDuration = duration(cutPath!);
  assert.ok(
    cutDuration < originalDuration - 1,
    `the cut must be shorter than the upload: ${originalDuration.toFixed(2)}s → ${cutDuration.toFixed(2)}s`,
  );

  // ── The delivered file, measured ─────────────────────────────────────────
  const deliveredUrl = outcome.videoUrl;
  const deliveredFile = path.join(WORK, `delivered-${outcome.editId}.mp4`);
  fs.writeFileSync(deliveredFile, objects.get(deliveredUrl.replace('https://r2.example/', ''))!);
  const deliveredDuration = duration(deliveredFile);
  assert.ok(
    Math.abs(deliveredDuration - cutDuration) <= 1 / 30,
    `captions must not change the cut's length: ${cutDuration.toFixed(2)}s → ${deliveredDuration.toFixed(2)}s`,
  );

  // The words are on the picture, over the speech, in the picked style.
  const regions = speechRegions(deliveredFile);
  assert.ok(regions.length >= 2, `the cut still has two spoken moments, got ${regions.length}`);
  for (const region of regions) {
    const at = (region.start + region.end) / 2;
    const read = ocrFrame(deliveredFile, at);
    assert.ok(
      LABELS.some((label) => read.includes(label)),
      `the spoken moment at ${at.toFixed(2)}s must carry its caption, OCR said: "${read}"`,
    );
  }
  const ink = captionPixels(frameRgb(deliveredFile, (regions[0].start + regions[0].end) / 2), CAPTION_COLOURS.yellow.hex);
  assert.ok(ink > 150, `the picked colour must be on the delivered picture, got ${ink} px`);

  // Negative control: the cut WITHOUT the caption step reads nothing.
  const cutControl = ocrFrame(cutPath!, (regions[0].start + regions[0].end) / 2);
  assert.equal(cutControl, '', `the uncaptioned cut must read nothing, OCR said: "${cutControl}"`);

  // ── The record says what was used ────────────────────────────────────────
  assert.equal(records.length, 1);
  const filed = records[0];
  assert.equal(filed.captions.applied, true, 'the record must say the captions are on the video');
  assert.equal(filed.captions.font, 'typewriter');
  assert.equal(filed.captions.fontLabel, CAPTION_FONTS.typewriter.label);
  assert.equal(filed.captions.colour, 'yellow');
  assert.equal(filed.captions.colourLabel, CAPTION_COLOURS.yellow.label);
  assert.equal(filed.captions.colourHex, CAPTION_COLOURS.yellow.hex);
  assert.equal(filed.captions.size, 'large');
  assert.ok(filed.captions.cues >= 1, 'the record counts the cues');
  assert.ok(filed.captions.words >= 2, 'the record counts the words');
  assert.match(filed.title, /captions/, 'the card may now say captions — because there are some');
  assert.equal(outcome.captions.applied, true);
  assert.equal(outcome.captions.font, 'typewriter');

  // The published object is the captioned file, not the uncaptioned cut.
  assert.ok(filed.outputR2Key, 'the captioned file must be the one published');
  assert.equal(
    createHash('sha256').update(objects.get(filed.outputR2Key!)!).digest('hex'),
    createHash('sha256').update(fs.readFileSync(deliveredFile)).digest('hex'),
    'the stored object is the file that was measured',
  );

  // ── And the cut still did its job ────────────────────────────────────────
  assert.ok(outcome.cutsApplied >= 1, 'the filler and the frozen gap are still cut');
  assert.match(outcome.cuts.map((c) => c.reason).join(' | '), /Filler: "um"/);
});

// ─── 6. Nothing heard → no captions, said in words ─────────────────────────

test('when nothing can be heard, the cut still ships and the record says in words that there are no captions', async (t) => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture([[0.30, 0.55], [0.80, 1.40], [3.40, 3.90], [3.95, 4.40]], 6);

  const objects = new Map<string, Buffer>();
  const records: EditRecord[] = [];
  const storage = {
    isAvailable: true,
    async uploadLocalFile(localPath: string, userId: string, prefix: string) {
      const key = `${prefix}/${userId}/${uuidv4()}.mp4`;
      objects.set(key, fs.readFileSync(localPath));
      return { url: `https://r2.example/${key}`, r2Key: key };
    },
    async downloadBuffer(key: string) {
      return objects.get(key) ?? null;
    },
  };

  const deps = {
    storage,
    async findPriorEdit(): Promise<PriorEdit | null> {
      return null;
    },
    async recordEdit(record: EditRecord) {
      records.push(record);
      return { creationId: record.creationId, approvalId: record.approvalId };
    },
    cleanup: {
      async processVideo(videoPath: string, _userId?: string, options?: { pauseThresholdSeconds?: number }) {
        return speechCleanupService.processVideo(videoPath, undefined, options);
      },
    },
    duration: (file: string) => audioAnalyzer.getDuration(file),
    // Whisper heard nothing intelligible.
    captions: (file: string, picks: unknown) =>
      applyCaptionsToCut(file, picks, { transcribe: async () => null }),
  };

  const transcribe = transcriptionService.transcribe;
  const noise = audioAnalyzer.detectNoiseSpikes;
  (transcriptionService as any).transcribe = async () => ({
    fullText: 'um today couch great',
    words: [
      { text: 'um', start: 0.30, end: 0.55, confidence: 0.9 },
      { text: 'today', start: 0.80, end: 1.40, confidence: 0.9 },
      { text: 'couch', start: 3.40, end: 3.90, confidence: 0.9 },
      { text: 'great', start: 3.95, end: 4.40, confidence: 0.9 },
    ],
    duration: 6,
  });
  (audioAnalyzer as any).detectNoiseSpikes = async () => [];
  t.after(() => {
    (transcriptionService as any).transcribe = transcribe;
    (audioAnalyzer as any).detectNoiseSpikes = noise;
  });

  const outcome = await runEditCut({ userId: 'user-1', videoPath: raw }, deps);
  assert.equal(outcome.status, 'completed', outcome.error || '');

  assert.equal(outcome.captions.applied, false, 'no captions were drawn, so the record must not claim any');
  assert.match(outcome.captions.note || '', /could not make out any words/i, 'the client is told in plain words');
  assert.ok(!/captions/.test(records[0].title), `the card must not promise captions it does not have: "${records[0].title}"`);

  // The cut is still delivered, and it really has no captions on it.
  const delivered = path.join(WORK, `uncaptioned-${outcome.editId}.mp4`);
  fs.writeFileSync(delivered, objects.get(outcome.videoUrl.replace('https://r2.example/', ''))!);
  const regions = speechRegions(delivered);
  assert.ok(regions.length >= 1, 'the cut still has speech');
  assert.equal(
    ocrFrame(delivered, (regions[0].start + regions[0].end) / 2),
    '',
    'a video the record says has no captions must have none',
  );

  // The default style is still recorded, so the row explains what was chosen.
  assert.equal(outcome.captions.font, 'clean');
  assert.equal(outcome.captions.colour, 'white');
  assert.equal(outcome.captions.size, 'medium');
});

// ─── 7. The cue builder itself ─────────────────────────────────────────────

test('cues are short, never overlap, and cannot carry override blocks into the subtitle file', () => {
  const words = [
    { text: 'hello', start: 0.0, end: 0.3 },
    { text: 'there', start: 0.32, end: 0.6 },
    { text: 'this', start: 0.62, end: 0.9 },
    { text: 'is', start: 0.92, end: 1.0 },
    { text: 'longer', start: 1.02, end: 1.5 },
    { text: '{\\an8}IGNORE', start: 2.6, end: 3.0 },
    { text: 'after', start: 3.02, end: 3.4 },
  ].map((w) => ({ ...w, confidence: 1 }));

  const cues = buildCaptionCues(words);
  assert.ok(cues.length >= 2, `a 1.5s pause must start a new cue: ${JSON.stringify(cues)}`);
  for (const cue of cues) {
    assert.ok(cue.text.split(' ').length <= 4, `no cue may exceed four words: "${cue.text}"`);
    assert.ok(cue.end > cue.start, 'a cue must be on screen for a moment');
    assert.ok(!/[\\{}]/.test(cue.text), `override syntax must never reach the file: "${cue.text}"`);
  }
  for (let i = 0; i < cues.length - 1; i++) {
    assert.ok(cues[i].end <= cues[i + 1].start + 0.001, 'two cues must never be on screen at once');
  }

  const ass = buildAssDocument(cues, sanitiseCaptionStyle({}).style, 1080, 1920);
  assert.ok(!/\\an8/.test(ass), 'a word cannot smuggle an ASS override into the picture');
  assert.match(ass, /PlayResX: 1080/, 'the script is drawn at the video’s own size');
  assert.equal(
    (ass.match(/^Dialogue:/gm) || []).length,
    cues.length,
    'one dialogue line per cue',
  );
});
