import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import { transcriptionService } from '../transcriptionService.js';
import { audioAnalyzer } from '../audioAnalyzer.js';
import { speechCleanupService } from '../speechCleanupService.js';
import { runEditCut, type EditRecord, type PriorEdit } from '../editCutService.js';

/**
 * EDIT — the client's own footage actually comes out cut down (owner, Nov 30).
 *
 * "It mainly needs to just edit the word blurbs, any frozen space will be
 * deleted up to half a second before they start talking again… then be
 * downloaded… then if they see they want the edit tighter… it should be able to
 * be cut further."
 *
 * These tests run the REAL graph — real silence detection on a real encoded
 * clip, the real edit-decision list, real FFmpeg cuts, real ffprobe/ffmpeg
 * measurements of the DELIVERED file — and stub only the two paid/outside
 * pieces: Whisper transcription (a fixture supplies the word timings) and R2
 * (an in-memory store). Nothing here asserts on a filter string.
 *
 * The fixture clip is 10s: "um" filler at 0.30, a 0.8s breath after "want", a
 * 2.0s frozen gap after "you", and a flubbed "the best" take restarted as
 * "the best couch". Pass 1 (1.0s pause threshold) must remove the filler, the
 * 2.0s gap and the flub and leave 0.5s of air; pass 2 (0.6s, re-cut from the
 * stored ORIGINAL) must also take the 0.8s breath, so the file is tighter.
 */

const WORK = path.join(process.cwd(), 'temp', 'edit-cut-tests');

const SPEECH_INTERVALS: Array<[number, number]> = [
  [0.30, 0.55], // "um"
  [0.80, 1.40], // "today"
  [1.50, 2.10], // "i want"
  [2.90, 3.80], // "to show you"
  [5.85, 6.50], // "the best" (flub)
  [7.15, 8.35], // "the best couch"
];

const WORDS = [
  { text: 'um', start: 0.30, end: 0.55 },
  { text: 'today', start: 0.80, end: 1.40 },
  { text: 'i', start: 1.50, end: 1.70 },
  { text: 'want', start: 1.75, end: 2.10 },
  { text: 'to', start: 2.90, end: 3.05 },
  { text: 'show', start: 3.10, end: 3.50 },
  { text: 'you', start: 3.55, end: 3.80 },
  { text: 'the', start: 5.85, end: 6.05 },
  { text: 'best', start: 6.10, end: 6.50 },
  { text: 'the', start: 7.15, end: 7.35 },
  { text: 'best', start: 7.40, end: 7.80 },
  { text: 'couch', start: 7.85, end: 8.35 },
].map((w) => ({ ...w, confidence: 0.95 }));

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function run(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function duration(file: string): number {
  const res = run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ]);
  return Number.parseFloat(res.stdout.trim()) || 0;
}

/** Measured silence runs in a real file (what a viewer would see as frozen space). */
function silenceRuns(file: string): Array<{ start: number; end: number; duration: number }> {
  const res = run('ffmpeg', [
    '-hide_banner', '-nostats', '-i', file,
    '-af', 'silencedetect=noise=-30dB:d=0.2',
    '-f', 'null', '-',
  ]);
  const text = res.stderr;
  const starts = [...text.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number.parseFloat(m[1]));
  const ends = [...text.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number.parseFloat(m[1]));
  const total = duration(file);
  return starts.map((start, i) => {
    const end = ends[i] ?? total;
    return { start, end, duration: Number((end - start).toFixed(3)) };
  });
}

/** A real, encoded 10s clip: speech-like bursts with a filler, a breath and a flub. */
function buildFixture(): string {
  fs.mkdirSync(WORK, { recursive: true });
  const file = path.join(WORK, `raw-${uuidv4().slice(0, 8)}.mp4`);

  const loud = SPEECH_INTERVALS.map(([a, b]) => `between(t,${a},${b})`).join('+');
  const audio = `aevalsrc='if(${loud},0.35*sin(2*PI*440*t),0)':s=44100:d=10`;

  const res = run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=360x640:r=30:d=10',
    '-f', 'lavfi', '-i', audio,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-shortest', file,
  ]);
  assert.equal(res.status, 0, `fixture clip must build: ${res.stderr}`);
  return file;
}

/** In-memory R2 + the row store, so the run never touches the network or the DB. */
function makeHarness() {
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

  const cleanupInputs: Array<{ inputSha: string; pauseThresholdSeconds?: number }> = [];

  const deps = {
    storage,
    async findPriorEdit(_userId: string, outputSha256: string): Promise<PriorEdit | null> {
      const hit = [...records].reverse().find((r) => r.outputSha256 === outputSha256);
      if (!hit) return null;
      return { pass: hit.pass, originalUrl: hit.originalUrl, originalR2Key: hit.originalR2Key };
    },
    async recordEdit(record: EditRecord) {
      records.push(record);
      return { creationId: record.creationId, approvalId: record.approvalId };
    },
    cleanup: {
      async processVideo(videoPath: string, _userId?: string, options?: { pauseThresholdSeconds?: number }) {
        cleanupInputs.push({ inputSha: sha256(videoPath), pauseThresholdSeconds: options?.pauseThresholdSeconds });
        // userId dropped: keeps the real service from publishing to live R2 —
        // the edit service publishes through the harness store instead.
        return speechCleanupService.processVideo(videoPath, undefined, options);
      },
    },
    duration: (file: string) => audioAnalyzer.getDuration(file),
  };

  return { deps, objects, records, cleanupInputs };
}

function bytesOf(objects: Map<string, Buffer>, url: string): Buffer {
  const key = url.replace('https://r2.example/', '');
  const buffer = objects.get(key);
  assert.ok(buffer && buffer.length > 0, `published file must exist in storage: ${url}`);
  return buffer;
}

test('an uploaded clip is cut down, filed in the Edit box, and its original is kept', async (t) => {
  const fixture = buildFixture();
  const originalSha = sha256(fixture);
  const originalDuration = duration(fixture);
  assert.ok(originalDuration > 9.5 && originalDuration < 10.6, `fixture is ~10s, got ${originalDuration}`);

  const originalSilences = silenceRuns(fixture);
  assert.ok(
    originalSilences.some((s) => s.duration >= 1.8),
    'fixture must contain a long frozen gap before anything can be proved about removing it',
  );

  const { deps, objects, records } = makeHarness();

  const transcribe = transcriptionService.transcribe;
  const noise = audioAnalyzer.detectNoiseSpikes;
  (transcriptionService as any).transcribe = async () => ({
    fullText: WORDS.map((w) => w.text).join(' '),
    words: WORDS,
    duration: 10,
  });
  (audioAnalyzer as any).detectNoiseSpikes = async () => [];
  t.after(() => {
    (transcriptionService as any).transcribe = transcribe;
    (audioAnalyzer as any).detectNoiseSpikes = noise;
  });

  const outcome = await runEditCut({ userId: 'user-1', videoPath: fixture }, deps);
  assert.equal(outcome.status, 'completed', `edit must complete: ${outcome.error || ''}`);

  // ── The delivered file, measured ──────────────────────────────────────────
  const deliveredFile = path.join(WORK, `delivered-${outcome.editId}.mp4`);
  fs.writeFileSync(deliveredFile, bytesOf(objects, outcome.videoUrl));
  const deliveredDuration = duration(deliveredFile);

  assert.ok(
    deliveredDuration < originalDuration - 2,
    `the delivered clip must be measurably shorter: ${originalDuration.toFixed(2)}s → ${deliveredDuration.toFixed(2)}s`,
  );

  const deliveredSilences = silenceRuns(deliveredFile);
  assert.equal(
    deliveredSilences.filter((s) => s.duration >= 1.0).length,
    0,
    `no frozen gap of a second or more may survive: ${JSON.stringify(deliveredSilences)}`,
  );
  assert.ok(
    deliveredSilences.some((s) => s.duration >= 0.4 && s.duration <= 0.75),
    `half a second of air must survive before speech resumes: ${JSON.stringify(deliveredSilences)}`,
  );

  // The filler and the flubbed take were decisions the engine actually made.
  const reasons = outcome.cuts.map((c) => c.reason).join(' | ');
  assert.match(reasons, /Filler: "um"/, 'the filler word must be cut');
  assert.match(reasons, /False start/i, 'the flubbed take must be cut');
  assert.match(reasons, /Dead air/i, 'the frozen gap must be cut');

  // ── The original is untouched and downloadable ────────────────────────────
  assert.equal(sha256(fixture), originalSha, 'the client’s uploaded file must not be modified');
  assert.notEqual(outcome.originalUrl, outcome.videoUrl, 'original and cut are separate objects');
  const storedOriginal = Buffer.from(bytesOf(objects, outcome.originalUrl));
  assert.equal(
    createHash('sha256').update(storedOriginal).digest('hex'),
    originalSha,
    'the stored original must be the exact bytes the client uploaded',
  );

  // ── Where the row is filed ────────────────────────────────────────────────
  assert.equal(records.length, 1);
  const filed = records[0];
  assert.equal(filed.pass, 1);
  assert.equal(filed.pauseThresholdSeconds, 1.0, 'first pass uses the 1.0s pause threshold');
  assert.equal(filed.creationId, outcome.editId, 'the download link must point at the filed creation row');
  assert.equal(filed.downloadUrl, `/api/studio/download/${outcome.editId}`);
  assert.ok(filed.videoUrl.startsWith('https://'), 'the card must carry a real http(s) URL to play');
  assert.ok(filed.originalR2Key, 'the original must be kept in storage for a further pass');
  assert.ok(filed.outputR2Key && filed.outputR2Key !== filed.originalR2Key);
  assert.ok(filed.cutsApplied >= 3, `filler + gap + flub expected, got ${filed.cutsApplied}`);
  assert.ok(filed.removedSeconds > 2, `removedSeconds should be real, got ${filed.removedSeconds}`);
});

test('re-uploading our own output cuts it tighter from the stored original', async (t) => {
  const fixture = buildFixture();
  const originalSha = sha256(fixture);
  const { deps, objects, records, cleanupInputs } = makeHarness();

  const transcribe = transcriptionService.transcribe;
  const noise = audioAnalyzer.detectNoiseSpikes;
  (transcriptionService as any).transcribe = async () => ({
    fullText: WORDS.map((w) => w.text).join(' '),
    words: WORDS,
    duration: 10,
  });
  (audioAnalyzer as any).detectNoiseSpikes = async () => [];
  t.after(() => {
    (transcriptionService as any).transcribe = transcribe;
    (audioAnalyzer as any).detectNoiseSpikes = noise;
  });

  const first = await runEditCut({ userId: 'user-1', videoPath: fixture }, deps);
  assert.equal(first.status, 'completed', first.error || '');
  const firstFile = path.join(WORK, `pass1-${first.editId}.mp4`);
  fs.writeFileSync(firstFile, bytesOf(objects, first.videoUrl));

  // The client downloads it and uploads it again.
  const second = await runEditCut({ userId: 'user-1', videoPath: firstFile }, deps);
  assert.equal(second.status, 'completed', second.error || '');

  assert.equal(second.pass, 2, 'a file we produced must be recognised as a second pass');
  assert.equal(cleanupInputs[1].pauseThresholdSeconds, 0.6, 'the second pass lowers the pause threshold');
  assert.equal(
    cleanupInputs[1].inputSha,
    originalSha,
    'the second pass must cut from the STORED ORIGINAL, not from the already-cut file',
  );

  const secondFile = path.join(WORK, `pass2-${second.editId}.mp4`);
  fs.writeFileSync(secondFile, bytesOf(objects, second.videoUrl));
  assert.ok(
    duration(secondFile) < duration(firstFile) - 0.1,
    `the second pass must be tighter: ${duration(firstFile).toFixed(2)}s → ${duration(secondFile).toFixed(2)}s`,
  );

  assert.equal(records.length, 2);
  assert.equal(records[1].originalR2Key, records[0].originalR2Key, 'both passes share one stored original');
});

test('the edit route reaches the real cleanup and the operations card, and the id bug is gone', () => {
  const controller = fs.readFileSync(new URL('../../controllers/cinemaController.ts', import.meta.url), 'utf8');
  const routes = fs.readFileSync(new URL('../../routes/studioRoutes.ts', import.meta.url), 'utf8');
  const service = fs.readFileSync(new URL('../editCutService.ts', import.meta.url), 'utf8');

  // 1. The upload path calls the cut (it used to only colour-grade).
  assert.match(controller, /import \{ editCutService \} from '\.\.\/services\/editCutService\.js';/);
  // The call now also carries the client's caption picks (captions are the step
  // after the cut), so the assertion reads the arguments rather than one line.
  assert.match(controller, /editCutService\.runEditCut\(\{[\s\S]{0,120}?userId,[\s\S]{0,80}?videoPath/);
  assert.ok(!/enhanceRawVideo\(/.test(controller), 'the colour-grade-only path must no longer be what an edit runs');

  // 2. The cut reaches the EXISTING engine, not a second implementation.
  assert.match(service, /speechCleanupService/);
  assert.ok(!/concat=n=/.test(service), 'the cutting algorithm lives in speechCleanupService, not here');

  // 3. The row that lands is the Operations Edit box row, with a real download.
  assert.match(service, /type: 'edit'/);
  assert.match(service, /type: 'edited_video'/);
  assert.match(service, /\/api\/studio\/download\/\$\{/);

  // 4. The use-before-declaration that threw before any work ran is gone: in both
  //    branches `creationId` is declared before the log line that reads it.
  for (const marker of ['video_editing', 'final_rendering']) {
    const branchStart = routes.indexOf(`case '${marker}'`);
    assert.ok(branchStart > -1, `${marker} branch must exist`);
    const branch = routes.slice(branchStart, branchStart + 3000);
    const declared = branch.indexOf('const creationId = uuidv4();');
    const used = branch.indexOf('creation=${creationId}');
    assert.ok(declared > -1, `${marker} must declare creationId`);
    assert.ok(used > declared, `${marker} must declare creationId before reading it`);
  }

  // 5. The cleanup no longer writes over the client's own file.
  assert.ok(
    !/renderWithCleanup\(\s*sourceVideo,\s*sourceVideo/.test(routes),
    'the source file must never be overwritten in place',
  );
});
