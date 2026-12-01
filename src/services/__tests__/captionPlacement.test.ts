import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';

import {
  applyCaptionsToCut,
  burnCaptions,
  CAPTIONS_OFF_REASON,
  CAPTION_PLACEMENTS,
  sanitiseCaptionStyle,
  SPACED_SAFE_BOTTOM_FRACTION,
  SPACED_SAFE_TOP_FRACTION,
} from '../editCaptionsService.js';
import { runEditCut, type EditRecord, type PriorEdit } from '../editCutService.js';
import { speechCleanupService } from '../speechCleanupService.js';
import { transcriptionService } from '../transcriptionService.js';
import { audioAnalyzer } from '../audioAnalyzer.js';

/**
 * EDIT — WHERE THE CAPTIONS SIT, AND TURNING THEM OFF (owner, Dec 1).
 *
 * Asked which of three placements she wanted, she answered "b": the words
 * SPREAD DOWN THE FRAME. She also said captions are opt-in — "adding captions
 * if wanted".
 *
 * Everything here is measured on DECODED FRAMES, never on the .ass string: a
 * subtitle file that says `\an8` proves nothing about where the ink landed. The
 * burn is the real libass burn, the clip is a real encoded video, and the
 * negative controls are the same measurement on the placements that must fail
 * it — a check that cannot fail proves nothing.
 */

const WORK = path.join(process.cwd(), 'temp', 'caption-placement-tests');

// ─── Helpers ────────────────────────────────────────────────────────────────

function run(cmd: string, args: string[]) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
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

interface Frame {
  width: number;
  height: number;
  data: Buffer;
}

/**
 * The rows of the picture that carry caption ink. The clip is near-black, so a
 * bright pixel is a caption pixel — the white fill or its antialiasing. No OCR,
 * no assumptions about the words: just where the light is.
 */
function inkByRow(frame: Frame, threshold = 200): Array<{ row: number; count: number }> {
  const rows: Array<{ row: number; count: number }> = [];
  for (let y = 0; y < frame.height; y++) {
    let count = 0;
    for (let x = 0; x < frame.width; x++) {
      const i = (y * frame.width + x) * 3;
      if (frame.data[i] >= threshold && frame.data[i + 1] >= threshold && frame.data[i + 2] >= threshold) {
        count++;
      }
    }
    if (count > 0) rows.push({ row: y, count });
  }
  return rows;
}

function inkPixels(frame: Frame, threshold = 200): number {
  return inkByRow(frame, threshold).reduce((n, r) => n + r.count, 0);
}

/** Where the ink sits vertically, as a fraction of the frame height (0 = top). */
function inkCentroid(frame: Frame, threshold = 200): number {
  const rows = inkByRow(frame, threshold);
  const total = rows.reduce((n, r) => n + r.count, 0);
  if (total === 0) return -1;
  const weighted = rows.reduce((n, r) => n + r.row * r.count, 0);
  return weighted / total / frame.height;
}

/** Bands of ink separated by real blank space — one per word when spread. */
function inkClusters(frame: Frame, gapFraction = 0.02, threshold = 200): Array<{ top: number; bottom: number; centre: number }> {
  const rows = inkByRow(frame, threshold).map((r) => r.row);
  if (rows.length === 0) return [];
  const gap = Math.max(2, Math.round(frame.height * gapFraction));
  const clusters: Array<{ top: number; bottom: number; centre: number }> = [];
  let start = rows[0];
  let prev = rows[0];
  for (const row of rows.slice(1)) {
    if (row - prev > gap) {
      clusters.push({ top: start / frame.height, bottom: prev / frame.height, centre: (start + prev) / 2 / frame.height });
      start = row;
    }
    prev = row;
  }
  clusters.push({ top: start / frame.height, bottom: prev / frame.height, centre: (start + prev) / 2 / frame.height });
  return clusters;
}

/**
 * A real encoded clip: near-black background (so caption ink is unambiguous),
 * speech-like bursts, the colour tags a phone clip carries.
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

/** Four spoken words, one short cue — the same shape a real take produces. */
const WORDS = [
  { text: 'the', start: 0.40, end: 0.65 },
  { text: 'couch', start: 0.70, end: 1.15 },
  { text: 'is', start: 1.20, end: 1.35 },
  { text: 'great', start: 1.40, end: 1.80 },
].map((w) => ({ ...w, confidence: 0.95 }));

const SPEECH = WORDS.map((w) => [w.start, w.end] as [number, number]);
const DURING = 1.0; // inside the one cue

/**
 * Burn with a placement and hand back the file. `expectedKey` is the placement
 * the burn must REPORT having used — an unknown value resolves to `bottom`, so
 * the caller states what it expects rather than assuming its own input.
 */
async function burnTo(raw: string, placement: string, name: string, expectedKey = placement): Promise<string> {
  const out = path.join(WORK, `${name}-${uuidv4().slice(0, 6)}.mp4`);
  const res = await burnCaptions(raw, WORDS, { font: 'clean', colour: 'white', size: 'medium', placement }, out);
  assert.equal(res.success, true, `${name}: ${res.error || ''}`);
  assert.equal(res.style.placement.key, expectedKey, `${name}: the burn must use the placement it resolved to`);
  return out;
}

// ─── 1. Each placement puts the ink where it says ──────────────────────────

test('top, bottom and spaced each put the caption ink where they say — measured on decoded frames', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);

  const bottom = await burnTo(raw, 'bottom', 'bottom');
  const top = await burnTo(raw, 'top', 'top');
  const spaced = await burnTo(raw, 'spaced', 'spaced');

  // Nothing on the uncaptioned clip: the measurement has to be able to fail.
  assert.equal(inkPixels(frameRgb(raw, DURING)), 0, 'the uncaptioned clip carries no caption ink at all');

  // BOTTOM — ink in the lower part of the frame, one block.
  const bottomFrame = frameRgb(bottom, DURING);
  const bottomCentroid = inkCentroid(bottomFrame);
  assert.ok(inkPixels(bottomFrame) > 200, `bottom: the caption must really be drawn, got ${inkPixels(bottomFrame)} px`);
  assert.ok(bottomCentroid > 0.85, `bottom: ink must sit in the lower ~15% of the frame, centroid was ${bottomCentroid.toFixed(3)}`);
  assert.equal(inkClusters(bottomFrame).length, 1, 'bottom: the words are one block, not spread');

  // TOP — ink in the upper part of the frame.
  const topFrame = frameRgb(top, DURING);
  const topCentroid = inkCentroid(topFrame);
  assert.ok(inkPixels(topFrame) > 200, `top: the caption must really be drawn, got ${inkPixels(topFrame)} px`);
  assert.ok(topCentroid < 0.15, `top: ink must sit in the upper ~15% of the frame, centroid was ${topCentroid.toFixed(3)}`);

  // SPACED (her pick) — the words are separate bands down the frame.
  const spacedFrame = frameRgb(spaced, DURING);
  const clusters = inkClusters(spacedFrame);
  assert.ok(inkPixels(spacedFrame) > 200, `spaced: the caption must really be drawn, got ${inkPixels(spacedFrame)} px`);
  assert.ok(
    clusters.length >= 2,
    `spaced: the words must be separate bands, found ${clusters.length} cluster(s) at ${JSON.stringify(clusters)}`,
  );
  const first = clusters[0];
  const last = clusters[clusters.length - 1];
  assert.ok(
    last.centre - first.centre > 0.4,
    `spaced: the words must span most of the frame height, ${first.centre.toFixed(2)} → ${last.centre.toFixed(2)}`,
  );
  // Every word inside the safe band: platform UI covers the edges, not the words.
  assert.ok(
    first.top >= SPACED_SAFE_TOP_FRACTION - 0.03,
    `spaced: nothing may be drawn within 8% of the top edge, first ink row was ${first.top.toFixed(3)}`,
  );
  assert.ok(
    last.bottom <= SPACED_SAFE_BOTTOM_FRACTION + 0.03,
    `spaced: nothing may be drawn within 8% of the bottom edge, last ink row was ${last.bottom.toFixed(3)}`,
  );

  // The negative control the brief demands: the BOTTOM file must FAIL the
  // spaced measurement, so "spread down the frame" cannot pass by accident.
  assert.ok(
    !(inkClusters(bottomFrame).length >= 2 && last.centre - first.centre > 0.4),
    'the bottom placement must not pass the spaced check',
  );
});

// ─── 2. Placement moves the words, and nothing else ─────────────────────────

test('placement moves the words and changes nothing else — same length, same audio, all four words still on the picture', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);
  const rawDuration = duration(raw);
  const rawAudio = audioStream(raw);

  for (const placement of ['top', 'bottom', 'spaced'] as const) {
    const out = await burnTo(raw, placement, `keep-${placement}`);
    const outDuration = duration(out);
    assert.ok(
      Math.abs(outDuration - rawDuration) <= 1 / 30,
      `${placement}: the length must not move: ${rawDuration.toFixed(2)}s → ${outDuration.toFixed(2)}s`,
    );
    const audio = audioStream(out);
    assert.ok(audio, `${placement}: the sound must survive the caption step`);
    assert.equal(audio.codec_name, rawAudio.codec_name, `${placement}: the audio codec must be untouched`);
    assert.equal(videoStream(out).height, videoStream(raw).height, `${placement}: the frame size must not change`);

    // Every one of the cue's words is on the frame, whichever way it is laid out.
    const frame = frameRgb(out, DURING);
    const ink = inkPixels(frame);
    assert.ok(ink > 200, `${placement}: all the words must be drawn, got ${ink} px`);
  }
});

// ─── 3. Captions off: the step does not run at all ──────────────────────────

test('captions off — no caption step runs, the cut ships untouched, and the words are the ones she was promised', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);

  let transcribed = 0;
  let burned = 0;
  const result = await applyCaptionsToCut(
    raw,
    { font: 'clean', colour: 'white', size: 'medium', placement: 'spaced' },
    {
      transcribe: async () => {
        transcribed++;
        return { words: WORDS };
      },
      burn: (async () => {
        burned++;
        return { success: false, cues: [], wordCount: 0, style: sanitiseCaptionStyle({}).style, rejected: [] } as any;
      }) as any,
    },
    { captionsEnabled: false },
  );

  assert.equal(result.applied, false, 'with captions off nothing may be drawn');
  assert.equal(result.enabled, false, 'the result must say the client turned captions off');
  assert.equal(result.filePath, raw, 'the file that ships is the cut itself, untouched');
  assert.equal(result.reason, CAPTIONS_OFF_REASON);
  assert.match(result.reason!, /turned them off/, 'the client is told in plain words');
  assert.equal(transcribed, 0, 'captions off means no transcription at all');
  assert.equal(burned, 0, 'captions off means no burn at all');

  // And the delivered file really has no ink on it.
  assert.equal(inkPixels(frameRgb(raw, DURING)), 0, 'a clip she asked to have no captions must have none');
});

// ─── 4. The switch and the placement reach the filed record ────────────────

async function editWith(
  raw: string,
  request: { captionPlacement?: string; captionsEnabled?: boolean; captionStyle?: Record<string, string> },
  words: Array<{ text: string; start: number; end: number }>,
) {
  const objects = new Map<string, Buffer>();
  const records: EditRecord[] = [];
  let transcribed = 0;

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
    // The real caption step; only Whisper is replaced, and its calls are counted.
    captions: (file: string, picks: any, options?: any) =>
      applyCaptionsToCut(
        file,
        picks,
        {
          transcribe: async () => {
            transcribed++;
            return { words: words as any };
          },
        },
        options,
      ),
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
  try {
    const outcome = await runEditCut({ userId: 'user-1', videoPath: raw, ...request }, deps);
    return { outcome, records, objects, transcribed: () => transcribed };
  } finally {
    (transcriptionService as any).transcribe = transcribe;
    (audioAnalyzer as any).detectNoiseSpikes = noise;
  }
}

test('the Edit request carries the switch and the placement all the way to the filed record', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture([[0.30, 0.55], [0.80, 1.40], [3.40, 3.90], [3.95, 4.40]], 6);
  const cutWords = [
    { text: 'today', start: 0.40, end: 1.00 },
    { text: 'couch', start: 1.05, end: 1.60 },
  ];

  // Captions OFF: no transcription, no captions, and the card says so in words.
  const off = await editWith(raw, { captionsEnabled: false, captionPlacement: 'spaced' }, cutWords);
  assert.equal(off.outcome.status, 'completed', off.outcome.error || '');
  assert.equal(off.outcome.captions.applied, false);
  assert.equal(off.outcome.captions.enabled, false, 'the record must say the client turned captions off');
  assert.equal(off.outcome.captions.note, CAPTIONS_OFF_REASON);
  assert.equal(off.transcribed(), 0, 'captions off must not spend a transcription');
  assert.ok(!/captions/i.test(off.records[0].title), `the card must not promise captions: "${off.records[0].title}"`);

  const offFile = path.join(WORK, `off-${off.outcome.editId}.mp4`);
  fs.writeFileSync(offFile, off.objects.get(off.outcome.videoUrl.replace('https://r2.example/', ''))!);
  assert.equal(inkPixels(frameRgb(offFile, 1.0)), 0, 'the delivered file must carry no caption ink');

  // Captions ON, spaced: the record says spaced, and the picture is spaced.
  const on = await editWith(raw, { captionsEnabled: true, captionPlacement: 'spaced' }, cutWords);
  assert.equal(on.outcome.status, 'completed', on.outcome.error || '');
  assert.equal(on.outcome.captions.applied, true, 'the captions must be drawn');
  assert.equal(on.outcome.captions.enabled, true);
  assert.equal(on.outcome.captions.placement, 'spaced', 'the placement she picked must be the one filed');
  assert.equal(on.outcome.captions.placementLabel, CAPTION_PLACEMENTS.spaced.label);
  assert.equal(on.records[0].captions.placement, 'spaced', 'the row the card renders must say spaced');

  const onFile = path.join(WORK, `on-${on.outcome.editId}.mp4`);
  fs.writeFileSync(onFile, on.objects.get(on.outcome.videoUrl.replace('https://r2.example/', ''))!);
  assert.ok(inkClusters(frameRgb(onFile, 0.8)).length >= 2, 'the delivered frames must really be spaced');
});

// ─── 5. A placement that is not one of the three is not a placement ────────

test('an unknown placement falls back to the bottom, renders like the bottom, and the record names the value it received', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);

  const resolved = sanitiseCaptionStyle({ placement: 'middle' });
  assert.equal(resolved.style.placement.key, 'bottom', 'an unknown placement is not a placement');
  assert.ok(
    resolved.rejected.includes('placement:middle'),
    `the value received must be logged: ${JSON.stringify(resolved.rejected)}`,
  );

  const unknown = await burnTo(raw, 'middle', 'unknown', 'bottom');
  const bottom = await burnTo(raw, 'bottom', 'reference-bottom');
  const unknownFrame = frameRgb(unknown, DURING);
  const bottomFrame = frameRgb(bottom, DURING);

  assert.ok(
    Math.abs(inkCentroid(unknownFrame) - inkCentroid(bottomFrame)) < 0.02,
    `an unknown placement must render where the bottom does: ${inkCentroid(unknownFrame).toFixed(3)} vs ${inkCentroid(bottomFrame).toFixed(3)}`,
  );
  assert.ok(
    Math.abs(inkPixels(unknownFrame) - inkPixels(bottomFrame)) / Math.max(inkPixels(bottomFrame), 1) < 0.1,
    'an unknown placement must draw the same words as the bottom',
  );

  // And the card says which value it received, rather than a silent default.
  const raw6 = buildFixture([[0.30, 0.55], [0.80, 1.40], [3.40, 3.90], [3.95, 4.40]], 6);
  const edit = await editWith(
    raw6,
    { captionPlacement: 'middle' },
    [
      { text: 'today', start: 0.40, end: 1.00 },
      { text: 'couch', start: 1.05, end: 1.60 },
    ],
  );
  assert.equal(edit.outcome.status, 'completed', edit.outcome.error || '');
  assert.equal(edit.outcome.captions.placement, 'bottom');
  assert.match(
    edit.outcome.captions.placementNote || '',
    /middle/,
    `the record must name the placement it received: "${edit.outcome.captions.placementNote}"`,
  );
});
