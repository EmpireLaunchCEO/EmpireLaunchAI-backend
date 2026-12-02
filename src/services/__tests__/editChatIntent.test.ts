import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';

import {
  CARD_DEFAULTS,
  mergeEditPicks,
  normaliseModelAnswer,
  planEditRequest,
  readEditIntent,
  type EditIntent,
} from '../editChatIntentService.js';
import {
  applyCaptionsToCut,
  burnCaptions,
  CAPTIONS_OFF_REASON,
  sanitiseCaptionStyle,
} from '../editCaptionsService.js';
import {
  AIR_KEPT_PAUSE_THRESHOLDS,
  runEditCut,
  type EditRecord,
} from '../editCutService.js';

/**
 * THE EDIT BOX'S WORDS MUST CHANGE THE OUTPUT (owner, Dec 1; plan rule 1).
 *
 * The sentence is sent by the frontend and used to be dropped by the backend, so
 * *"cut the ums and put the words at the top in yellow"* produced the default.
 *
 * Everything here is measured on DECODED FRAMES or on what the renderer actually
 * received — never on the JSON the model returned. The model is mocked (no paid
 * calls), the burn is the real libass burn, and the clip is a real encoded video.
 * A check that cannot fail proves nothing, so the negative control is the same
 * measurement on the default the sentence was supposed to replace.
 */

const WORK = path.join(process.cwd(), 'temp', 'edit-chat-intent-tests');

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

function videoStream(file: string): any {
  return probe(file).streams.find((s: any) => s.codec_type === 'video');
}

interface Frame {
  width: number;
  height: number;
  data: Buffer;
}

function frameRgb(file: string, at: number): Frame {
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

/** Pixels that carry caption ink — the clip is near-black, so light is ink. */
function inkPixels(frame: Frame): number {
  let n = 0;
  for (let i = 0; i < frame.data.length; i += 3) {
    if (frame.data[i] + frame.data[i + 1] + frame.data[i + 2] > 380) n++;
  }
  return n;
}

/** Where the ink sits vertically, 0 = top of the frame. */
function inkCentroid(frame: Frame): number {
  let sum = 0;
  let weight = 0;
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      const i = (y * frame.width + x) * 3;
      if (frame.data[i] + frame.data[i + 1] + frame.data[i + 2] > 380) {
        sum += y;
        weight++;
      }
    }
  }
  return weight === 0 ? -1 : sum / weight / frame.height;
}

/** The mean colour of the ink, so "in yellow" is a measurement and not a claim. */
function inkColour(frame: Frame): { r: number; g: number; b: number } {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i < frame.data.length; i += 3) {
    if (frame.data[i] + frame.data[i + 1] + frame.data[i + 2] > 380) {
      r += frame.data[i];
      g += frame.data[i + 1];
      b += frame.data[i + 2];
      n++;
    }
  }
  return n === 0 ? { r: -1, g: -1, b: -1 } : { r: r / n, g: g / n, b: b / n };
}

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

const SPEECH = WORDS.map((w) => [w.start, w.end] as [number, number]);
const DURING = 1.0;

/** A mocked model answer — the only thing the suite fakes. */
const answerWith = (answer: Record<string, unknown>) => async () => JSON.stringify(answer);

const NOTHING = {
  captions: 'none', placement: 'none', font: 'none', colour: 'none', size: 'none', air: 'none',
  asked: [] as string[], cannotDo: [] as string[],
};

// ─── 1. "put the words at the top in yellow" — measured on delivered frames ──

test('her words reach the renderer: "at the top in yellow" comes out at the top, in yellow, on decoded frames', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);

  const ask = answerWith({
    ...NOTHING,
    placement: 'top',
    colour: 'yellow',
    asked: ['the words at the top', 'yellow'],
  });

  // The body the frontend really sends: the card untouched, so it sits on its own
  // defaults (spaced / clean / white / medium).
  const plan = await planEditRequest({
    userId: 'user-1',
    body: {
      videoPath: raw,
      captionStyle: { font: 'clean', colour: 'white', size: 'medium' },
      captionPlacement: 'spaced',
      captionsEnabled: true,
      idea: 'put the words at the top in yellow',
    },
    ask,
  });

  assert.ok(plan.request, 'a sentence we can act on must produce a request');
  assert.equal(plan.request!.captionPlacement, 'top', 'the placement her words named must reach the renderer');
  assert.equal(plan.request!.captionStyle.colour, 'yellow', 'the colour her words named must reach the renderer');
  assert.equal(plan.chat.length, 0, 'a sentence we acted on asks nothing');
  assert.match(plan.merged!.cardLine!, /top/, 'the card must say what her sentence changed');
  assert.match(plan.merged!.cardLine!, /yellow/i);

  // The real burn, in the picks the request carries.
  const out = path.join(WORK, `top-yellow-${uuidv4().slice(0, 6)}.mp4`);
  const burn = await burnCaptions(
    raw,
    WORDS,
    {
      font: plan.request!.captionStyle.font ?? 'clean',
      colour: plan.request!.captionStyle.colour,
      size: plan.request!.captionStyle.size ?? 'medium',
      placement: plan.request!.captionPlacement!,
    },
    out,
  );
  assert.equal(burn.success, true, `the burn must run: ${burn.error || ''}`);

  const frame = frameRgb(out, DURING);
  assert.ok(inkPixels(frame) > 200, `the words must really be drawn, got ${inkPixels(frame)} px`);
  assert.ok(inkCentroid(frame) < 0.15, `the words must sit at the top, centroid was ${inkCentroid(frame).toFixed(3)}`);

  const colour = inkColour(frame);
  assert.ok(
    colour.r > 150 && colour.g > 150 && colour.b < 130,
    `the words must be yellow on the picture, mean ink was rgb(${colour.r.toFixed(0)},${colour.g.toFixed(0)},${colour.b.toFixed(0)})`,
  );

  // NEGATIVE CONTROL: the default the sentence replaced is white at the bottom,
  // so the same measurements must FAIL on it. A check that cannot fail proves
  // nothing.
  const control = path.join(WORK, `default-${uuidv4().slice(0, 6)}.mp4`);
  const controlBurn = await burnCaptions(raw, WORDS, { font: 'clean', colour: 'white', size: 'medium', placement: 'spaced' }, control);
  assert.equal(controlBurn.success, true);
  const controlFrame = frameRgb(control, DURING);
  assert.ok(inkCentroid(controlFrame) > 0.15, 'the default must not pass the "at the top" check');
  const controlColour = inkColour(controlFrame);
  assert.ok(!(controlColour.b < 130), 'the default must not pass the "yellow" check');
});

// ─── 2. "no captions" ───────────────────────────────────────────────────────

test('"no captions" turns the caption step off — nothing is transcribed, nothing is burnt, the file carries no ink', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);

  const plan = await planEditRequest({
    userId: 'user-1',
    body: {
      videoPath: raw,
      captionStyle: { font: 'clean', colour: 'white', size: 'medium' },
      captionPlacement: 'spaced',
      captionsEnabled: true,
      idea: 'no captions please',
    },
    ask: answerWith({ ...NOTHING, captions: 'off', asked: ['no captions'] }),
  });

  assert.equal(plan.request!.captionsEnabled, false, 'her words must turn the caption step off');
  assert.equal(plan.chat.length, 0);

  let transcribed = 0;
  let burned = 0;
  const result = await applyCaptionsToCut(
    raw,
    plan.request!.captionStyle,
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
    { captionsEnabled: plan.request!.captionsEnabled },
  );

  assert.equal(result.applied, false, 'with captions off nothing may be drawn');
  assert.equal(result.reason, CAPTIONS_OFF_REASON);
  assert.equal(transcribed, 0, 'captions off must not spend a transcription');
  assert.equal(burned, 0, 'captions off must not burn anything');
  assert.equal(result.filePath, raw, 'the file that ships is the cut itself');
  assert.equal(inkPixels(frameRgb(raw, DURING)), 0, 'the delivered file must carry no caption ink');
});

// ─── 3. "add music" — one question, nothing spent ───────────────────────────

test('"add music" sets no field, returns exactly one answerable question, and nothing runs', async () => {
  const plan = await planEditRequest({
    userId: 'user-1',
    body: { videoPath: '/tmp/whatever.mp4', captionsEnabled: true, idea: 'add music and cut the ums' },
    ask: answerWith({ ...NOTHING, cannotDo: ['music'] }),
  });

  assert.equal(plan.request, null, 'a sentence we cannot act on must not run the cut');
  assert.equal(plan.merged, null, 'and must not apply any pick behind her back');
  assert.equal(plan.chat.length, 1, 'exactly one question');
  assert.match(plan.chat[0].content, /music/i, 'the question names what we cannot do');
  assert.match(plan.chat[0].content, /app you post from/i, 'and points at where she does it instead');
  assert.match(plan.chat[0].content, /want me to run it like that\?/i, 'it is answerable');
  assert.ok(Array.isArray(plan.chat[0].options) && plan.chat[0].options!.length > 0, 'with options she can tap');
  assert.ok(!/[$£]|cost|price|charge|credit|quota/i.test(plan.chat[0].content), 'no client sentence mentions money');
});

// ─── 4. A sentence that matches nothing ─────────────────────────────────────

test('a sentence we cannot read as anything asks one plain question and applies no default', async () => {
  const plan = await planEditRequest({
    userId: 'user-1',
    body: { videoPath: '/tmp/whatever.mp4', captionsEnabled: true, idea: 'make it pop' },
    ask: answerWith(NOTHING),
  });

  assert.equal(plan.request, null, 'nothing runs');
  assert.equal(plan.chat.length, 1, 'one question');
  assert.match(plan.chat[0].content, /couldn't tell/i);
  assert.match(plan.chat[0].content, /Nothing has been used up/i, 'she is told nothing was spent');
});

test('a value the model invents is dropped, never rendered — and the log says which', async () => {
  const normalised = normaliseModelAnswer({
    ...NOTHING,
    colour: 'chartreuse',
    placement: 'sideways',
    size: 'enormous',
    font: '../../etc/passwd',
  } as any);
  assert.deepEqual(normalised.picks, {}, 'no invented value may become a pick');
  assert.deepEqual(
    normalised.rejected.sort(),
    ['colour:chartreuse', 'font:../../etc/passwd', 'placement:sideways', 'size:enormous'].sort(),
  );
});

// ─── 5. The card's own pick outranks the sentence, and says so ──────────────

test('an explicit pick on the card outranks a contradicting sentence, and the card records which won', async () => {
  const plan = await planEditRequest({
    userId: 'user-1',
    body: {
      videoPath: '/tmp/whatever.mp4',
      captionStyle: { font: 'clean', colour: 'white', size: 'large' },
      captionPlacement: 'spaced',
      captionsEnabled: true,
      cardPicked: ['size'],
      idea: 'make the words small',
    },
    ask: answerWith({ ...NOTHING, size: 'small', asked: ['smaller words'] }),
  });

  assert.equal(plan.request!.captionStyle.size, 'large', 'the card pick must be the one that renders');
  assert.deepEqual(plan.merged!.overridden.map((o) => o.field), ['size'], 'the clash must be recorded');
  assert.equal(plan.merged!.overridden[0].cardValue, 'large');
  assert.equal(plan.merged!.overridden[0].sentenceValue, 'small');
  assert.match(plan.merged!.cardLine!, /large/i, 'the card says which one was used');
  assert.match(plan.merged!.cardLine!, /your pick/i, 'and why');
  assert.match(plan.merged!.cardLine!, /small/i, 'in her own words');
});

test('a card field she never touched lets her sentence choose — and the card says so', async () => {
  const plan = await planEditRequest({
    userId: 'user-1',
    body: {
      videoPath: '/tmp/whatever.mp4',
      captionStyle: { font: 'clean', colour: 'white', size: 'medium' },
      captionPlacement: 'spaced',
      captionsEnabled: true,
      cardPicked: [],
      idea: 'make the words bigger',
    },
    ask: answerWith({ ...NOTHING, size: 'large', asked: ['bigger words'] }),
  });
  assert.equal(plan.request!.captionStyle.size, 'large');
  assert.equal(plan.merged!.overridden.length, 0);
  assert.match(plan.merged!.cardLine!, /You asked for large words — done\./);
});

test('no sentence at all means no question and no change to the card', async () => {
  let asked = 0;
  const plan = await planEditRequest({
    userId: 'user-1',
    body: {
      videoPath: '/tmp/whatever.mp4',
      captionStyle: { font: 'clean', colour: 'white', size: 'medium' },
      captionPlacement: 'spaced',
      captionsEnabled: true,
    },
    ask: async () => {
      asked++;
      return JSON.stringify(NOTHING);
    },
  });
  assert.equal(asked, 0, 'an empty box must not spend a model call');
  assert.equal(plan.chat.length, 0);
  assert.equal(plan.merged!.cardLine, null, 'nothing to report when she said nothing');
  assert.equal(plan.request!.captionPlacement, CARD_DEFAULTS.placement);
  assert.equal(plan.request!.captionStyle.colour, 'white');
});

// ─── 6. "how much air is kept" reaches the cut ──────────────────────────────

test('"keep my pauses" and "cut it tighter" reach the cut as a real pause threshold', async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const raw = buildFixture(SPEECH);
  const seen: number[] = [];
  const records: EditRecord[] = [];

  const editWith = async (idea: string, answer: Record<string, unknown>) => {
    const plan = await planEditRequest({
      userId: 'user-1',
      body: { videoPath: raw, captionsEnabled: false, idea },
      ask: answerWith(answer),
    });
    assert.ok(plan.request, 'the sentence must produce a request');
    const outcome = await runEditCut(plan.request!, {
      findPriorEdit: async () => null,
      storage: {
        isAvailable: false,
        uploadLocalFile: async () => ({ url: '' }),
        downloadBuffer: async () => null,
      },
      cleanup: {
        processVideo: async (_p: string, _u?: string, options?: { pauseThresholdSeconds?: number }) => {
          seen.push(options?.pauseThresholdSeconds ?? -1);
          return { success: true, outputPath: raw, editsApplied: 1, cuts: [] };
        },
      },
      recordEdit: async (record: EditRecord) => {
        records.push(record);
        return { creationId: record.creationId, approvalId: record.approvalId };
      },
      recordFailure: async () => {},
      duration: async () => 5,
      captions: (async () => ({
        applied: false, enabled: false, filePath: raw, cues: [], wordCount: 0,
        style: sanitiseCaptionStyle({}).style, rejected: [], reason: CAPTIONS_OFF_REASON,
      })) as any,
    });
    return { plan, outcome };
  };

  const keep = await editWith('keep my pauses', { ...NOTHING, air: 'keep', asked: ['my pauses kept'] });
  assert.equal(keep.outcome.status, 'completed', keep.outcome.error || '');
  assert.equal(seen[0], AIR_KEPT_PAUSE_THRESHOLDS.keep, 'the cut must run at the air she asked to keep');
  assert.equal(keep.outcome.airKept, 'keep', 'the record must say which air she asked for');
  assert.equal(records[0].pauseThresholdSeconds, AIR_KEPT_PAUSE_THRESHOLDS.keep);
  assert.equal(records[0].airKept, 'keep', 'the row the card renders must carry it');

  const tighter = await editWith('cut it tighter', { ...NOTHING, air: 'tighter', asked: ['a tighter cut'] });
  assert.equal(tighter.outcome.status, 'completed', tighter.outcome.error || '');
  assert.equal(seen[1], AIR_KEPT_PAUSE_THRESHOLDS.tighter, 'a tighter cut must trim shorter gaps');
  assert.ok(
    AIR_KEPT_PAUSE_THRESHOLDS.tighter < AIR_KEPT_PAUSE_THRESHOLDS.keep,
    'tighter must be a smaller threshold than keep, or the two picks are the same pick',
  );
});

// ─── 7. Nothing a client can type reaches the renderer as free text ─────────

test('the prompt offers only the allowlisted values, and the schema admits only those', async () => {
  const intent = await readEditIntent(
    'put the words at the top in yellow',
    { placement: 'spaced', font: 'clean', colour: 'white', size: 'medium' },
    { ask: answerWith({ ...NOTHING, placement: 'top', colour: 'yellow', asked: ['the words at the top'] }) },
  ) as EditIntent;
  assert.deepEqual(intent.picks, { placement: 'top', colour: 'yellow' });
  assert.equal(intent.question, null);
  assert.equal(intent.understood, true);

  // A sentence that names a face we ship maps to that face; one we do not is not
  // a font, and never becomes a pick.
  const serif = normaliseModelAnswer({ ...NOTHING, font: 'editorial' } as any);
  assert.deepEqual(serif.picks, { font: 'editorial' });
  const made = normaliseModelAnswer({ ...NOTHING, font: 'Comic Sans MS' } as any);
  assert.deepEqual(made.picks, {}, 'a face we do not ship is not a pick');
});

// ─── 8. The merge is a pure function, so the rules can be read off it ──────

test('the merge records the source of every field — no pick is ever decided by position', () => {
  const intent: EditIntent = {
    picks: { placement: 'top', colour: 'yellow' },
    asked: ['the words at the top'],
    unsupported: [],
    question: null,
    understood: true,
    rejected: [],
  };
  const merged = mergeEditPicks(
    { captionsEnabled: true, placement: 'spaced', font: 'clean', colour: 'white', size: 'large', explicit: ['size'] },
    intent,
    true,
  );
  const byField = Object.fromEntries(merged.won.map((w) => [w.field, w.source]));
  assert.equal(byField.placement, 'sentence');
  assert.equal(byField.colour, 'sentence');
  assert.equal(byField.size, 'card', 'an explicit card pick is the card, and says so');
  assert.equal(byField.captions, 'card');
  assert.equal(merged.captionStyle.font, undefined, 'an untouched font is left to the brand DNA, not forced to `clean`');
});
