/**
 * THE LAST WORD IS NEVER CLIPPED OFF THE END OF THE FILE (project e23c62c9).
 *
 * Her 15s Faceless run finished, landed on 15.06s and said "…Empirelaunchai dot" with no
 * "com". The assembled file was 18.4s (three scenes 6/6/8 — the closing scene grown from
 * 5s to 8s to hold its narration, `narrationOverrunFitted`), the length fit retimed the
 * whole shot by 0.8152 and then ended it with a hard `-t 15`. Her delivered audio stream
 * measured 15.061s against a 15.000s picture: the audio ran PAST the picture's last frame,
 * which is exactly where a hard cut takes the tail of a word.
 *
 * The fit now measures the narration BEFORE it retimes, compresses the voice a hair harder
 * than the picture when the line would otherwise end inside the cut (atempo — every sample
 * kept, pitch preserved, nothing dropped), and measures the delivered speech end on the
 * file that is about to ship. These fixtures read the DELIVERED AUDIO's samples, never the
 * plan: a quiet 300 Hz tone per word, the closing word a loud 1800 Hz tone, so "is the last
 * word in the file, whole?" is a measurement and not a claim.
 *
 * $0: local ffmpeg only. No paid calls.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fitDeliveredFileToSelection,
  measureTrueSpeechEndMs,
  probeDuration,
  DELIVERED_TAIL_GUARD_SECONDS,
} from '../sceneVideoPipelineService.js';

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const HAS_FFPROBE = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status === 0;
const SKIP = !HAS_FFMPEG || !HAS_FFPROBE ? 'ffmpeg/ffprobe unavailable' : false;

const SR = 44100;
const WORD_S = 0.32, GAP_S = 0.18;
const CLOSING_HZ = 1800, CLOSING_AMP = 0.9;
const WORD_HZ = 300, WORD_AMP = 0.25;
/** her run's shape: three scenes 6/6/8 joined with two 0.8s dissolves */
const ASSEMBLED_SECONDS = 18.4;
const SELECTED_SECONDS = 15;

function workDir(): string {
  return mkdtempSync(join(tmpdir(), 'tail-survives-'));
}
/** Words as raw PCM so their position is exact; the last one ends at `endAt`. */
function writeNarration(file: string, endAt: number, totalSec: number): void {
  const words = Math.max(1, Math.round((endAt + GAP_S) / (WORD_S + GAP_S)));
  const samples = new Float32Array(Math.round(totalSec * SR));
  for (let i = 0; i < words; i++) {
    const closing = i === words - 1;
    const hz = closing ? CLOSING_HZ : WORD_HZ;
    const amp = closing ? CLOSING_AMP : WORD_AMP;
    const end = endAt - (words - 1 - i) * (WORD_S + GAP_S);
    const from = Math.max(0, Math.round((end - WORD_S) * SR));
    const to = Math.min(samples.length, Math.round(end * SR));
    for (let s = from; s < to; s++) samples[s] = amp * Math.sin((2 * Math.PI * hz * s) / SR);
  }
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  }
  writeFileSync(file, buf);
}
/** A finished shot of `totalSec` whose narration's closing word ends at `closingEndSec`. */
function makeShot(file: string, dir: string, closingEndSec: number): void {
  const wav = join(dir, `narration-${Math.round(closingEndSec * 1000)}.wav`);
  writeNarration(wav, closingEndSec, ASSEMBLED_SECONDS);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=navy:s=540x960:r=30:d=${ASSEMBLED_SECONDS}`, '-i', wav,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', file]);
}
function decodeAudio(file: string): Float32Array {
  const b = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
    '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'],
    { maxBuffer: 256 * 1024 * 1024 });
  return new Float32Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 4));
}
/** Where the loud closing word actually is in the decoded audio (10ms windows). */
function closingWord(file: string): { startSec: number | null; endSec: number | null; ms: number } {
  const a = decodeAudio(file);
  const win = 441;
  let startSec: number | null = null;
  let endSec: number | null = null;
  let windows = 0;
  for (let i = 0; i + win <= a.length; i += win) {
    let sum = 0;
    for (let k = i; k < i + win; k++) sum += a[k] * a[k];
    if (Math.sqrt(sum / win) > 0.25) {
      if (startSec === null) startSec = i / SR;
      endSec = i / SR;
      windows += 1;
    }
  }
  return { startSec, endSec, ms: windows * 10 };
}
function audioSeconds(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file]).toString().trim();
  const n = Number.parseFloat(out);
  return Number.isFinite(n) ? n : 0;
}

test('the closing word survives a length fit that retimes the whole shot', { skip: SKIP }, async () => {
  const dir = workDir();
  try {
    // The closing line runs to the very end of the assembled file — a scene grown to hold
    // its narration, which is exactly her run (planned 5s, spoken 8s).
    const shot = join(dir, 'assembled.mp4');
    makeShot(shot, dir, ASSEMBLED_SECONDS - 0.02);
    const beforeWord = closingWord(shot);
    const beforeSpeechEnd = measureTrueSpeechEndMs(shot) / 1000;
    assert.ok(beforeWord.endSec !== null, 'fixture: the closing word must be in the assembled shot');
    assert.ok(beforeSpeechEnd > ASSEMBLED_SECONDS - 0.2,
      `fixture: the closing word must sit at the end of the file (speech ends ${beforeSpeechEnd.toFixed(3)}s of ${ASSEMBLED_SECONDS}s)`);

    const fit = await fitDeliveredFileToSelection(shot, SELECTED_SECONDS);
    assert.equal(fit.applied, true, 'the fit must apply: 18.4s is outside the 15s band');

    // THE DELIVERED AUDIO, not the plan.
    const deliveredWord = closingWord(shot);
    // The VOICE's clock, which the fit may have run a hair faster than the picture so
    // the line finishes inside the cut instead of being cut.
    const audioClock = fit.audioScale ?? fit.factor;
    const expectedEnd = beforeWord.endSec! * audioClock;
    assert.ok(deliveredWord.endSec !== null, 'the closing word is GONE from the delivered file');
    assert.ok(deliveredWord.endSec >= expectedEnd - 0.06,
      `the closing word was cut: it ends at ${deliveredWord.endSec.toFixed(3)}s, the retime puts it at ${expectedEnd.toFixed(3)}s`);
    const expectedMs = beforeWord.ms * audioClock;
    assert.ok(deliveredWord.ms >= expectedMs * 0.9,
      `the closing word is short: ${deliveredWord.ms}ms delivered, ${Math.round(expectedMs)}ms expected`);

    // The narration finishes INSIDE the cut, so the hard end of the file can never take a
    // word: her delivered audio ran 61ms PAST the picture (15.061 against 15.000).
    assert.ok(fit.deliveredSpeechEndSec !== undefined && fit.deliveredSpeechEndSec > 0,
      'the fit must measure the delivered speech end, not assume it');
    assert.ok(fit.deliveredSpeechEndSec! <= SELECTED_SECONDS - DELIVERED_TAIL_GUARD_SECONDS * 0.5,
      `the narration ends at ${fit.deliveredSpeechEndSec}s — inside the guard of the ${SELECTED_SECONDS}s cut`);
    assert.ok(audioSeconds(shot) <= SELECTED_SECONDS + 0.05,
      `the delivered audio (${audioSeconds(shot).toFixed(3)}s) must not run past the ${SELECTED_SECONDS}s selection`);
    // The voice was fitted, never clipped: the audio clock ran at least as fast as the picture.
    assert.ok(fit.reason.includes('tail-guarded'), `the fit must record that it protected the tail (reason=${fit.reason})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a closing word that already fits is not touched', { skip: SKIP }, async () => {
  const dir = workDir();
  try {
    const shot = join(dir, 'assembled.mp4');
    makeShot(shot, dir, ASSEMBLED_SECONDS - 1.0); // half a second of room after the line
    const beforeWord = closingWord(shot);
    const fit = await fitDeliveredFileToSelection(shot, SELECTED_SECONDS);
    assert.equal(fit.applied, true);
    const deliveredWord = closingWord(shot);
    assert.ok(deliveredWord.endSec !== null, 'the closing word is gone from the delivered file');
    const audioClock = fit.audioScale ?? fit.factor;
    assert.ok(deliveredWord.endSec >= beforeWord.endSec! * audioClock - 0.06,
      `the closing word was cut: ${deliveredWord.endSec.toFixed(3)}s vs ${(beforeWord.endSec! * audioClock).toFixed(3)}s`);
    assert.equal(fit.tailGuardSec, 0, 'no extra compression when the line already ends well inside the cut');
    assert.ok(!fit.reason.includes('tail-guarded'), `reason should be plain retime, got ${fit.reason}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a shot with no audio still fits onto the selection', { skip: SKIP }, async () => {
  const dir = workDir();
  try {
    const shot = join(dir, 'silent.mp4');
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=navy:s=540x960:r=30:d=${ASSEMBLED_SECONDS}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', shot]);
    const fit = await fitDeliveredFileToSelection(shot, SELECTED_SECONDS);
    assert.equal(fit.applied, true);
    assert.ok(Math.abs(probeDuration(shot) - SELECTED_SECONDS) < 0.2,
      `delivered ${probeDuration(shot).toFixed(3)}s, expected ~${SELECTED_SECONDS}s`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
