/**
 * THE RENDER CHECKER STOPS A FLAGGED VIDEO — AND REPAIRS IT FIRST (owner, Nov 30).
 *
 * "stop a flagged video. depending on the flag, the AI should be able to correct it
 *  to get it send through"
 *
 * `runRenderQC` measured the finished file and the project completed anyway: a video
 * with a black flash, a frozen picture, a dropped narration or the wrong length was
 * delivered as if it were clean. This module is the gate that turns those
 * measurements into a DECISION:
 *
 *   1. measure the delivered file (ffprobe + blackdetect + freezedetect +
 *      silencedetect + scene-detect, all deterministic and local),
 *   2. for every flag, walk its cheapest-first repair ladder,
 *   3. RE-PROBE the repaired artefact and re-run QC on it,
 *   4. deliver only when the flag is gone. A repair that does not clear its flag is
 *      a FAILED repair — it is never retried in a loop.
 *
 * If a flag survives its whole ladder the video does NOT ship: nothing is uploaded,
 * the caller releases the client's quota (rule 16) and she gets ONE question in her
 * chat (the #180/#181/#114 refusal path). The Operations report carries the flags,
 * the repairs tried and why they did not clear.
 *
 * WHAT MUST NEVER BLOCK (rule 11 — a gate that refuses a video for obeying the brief
 * is worse than no gate):
 *   · the final scene's intentional `tpad` still-hold — a freeze inside a window the
 *     plan asked to hold is designed, not a defect;
 *   · planned dissolves and their measured hard-cut count;
 *   · a delivered length already inside the ±0.5s band for the length she picked.
 * A clean video is delivered UNTOUCHED: no repair step runs, no byte is re-encoded.
 *
 * Logging (one line per flag, one per repair, one verdict):
 *   qc_flag name=<flag> value=<measured> limit=<limit>
 *   qc_repair flag=<name> action=<what> outcome=<cleared|failed>
 *   qc_delivered clean=yes|no
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { mediaToolTimeoutMs } from './mediaToolDeadline.js';
import { NOT_MADE_SENTENCE, type RefusalTurn } from './videoChatTurns.js';
import { isClientAnswerInstruction, narrationIsWholeSentences } from './clientCopySentences.js';

/** The delivered length band, the retime limits and the QC thresholds are ONE set of
 *  numbers for the whole pipeline — the caller passes the ones it already owns, so a
 *  second copy can never drift from the fit that ran before this gate. */
export const QC_DEFAULT_RETIME_LIMITS = { min: 0.6, max: 1.6 };
/** How long a black run may be at the head/tail and still be trimmed away; past this
 *  the frames are replaced from the nearest good frame instead (the shot is not cut). */
export const QC_BLACK_TRIM_MAX_SECONDS = 0.3;

export type QcFlagName =
  /** THE WORDS, NOT THE FILE (owner, Dec 11 — run 2fc964d9). Raised when a scene's
   *  narration is not one of the client's own WHOLE sentences. Every other flag here
   *  measures the finished file; a file that says a line she never wrote measured
   *  clean on all of them, so this one reads the SCRIPT that the voice was made from. */
  | 'narration_not_client_copy'
  | 'delivered_length_out_of_band'
  | 'fps_not_30'
  | 'frame_count_mismatch'
  | 'black_frame_detected'
  | 'freeze_detected'
  | 'silence_detected'
  | 'no_audio'
  | 'multi_audio_streams'
  | 'hard_cut_detected'
  | 'qc_error';

export interface QcInterval { startSec: number; endSec: number }

export interface DeliveredQcReport {
  ok: boolean;
  flags: QcFlagName[];
  duration: number;
  fps: number;
  frames: number;
  audioStreams: number;
  hardCuts: number;
  width?: number;
  height?: number;
  /** The measured intervals, so a repair knows WHERE the defect is, not just that
   *  one exists. */
  black: QcInterval[];
  freeze: QcInterval[];
  silence: QcInterval[];
  /** Why a flag was raised, in one line each — for the Operations report. */
  details: string[];
  /** The measured value that raised each flag, keyed by flag. */
  measured: Partial<Record<QcFlagName, string>>;
}

export interface QcRepairStep {
  flag: QcFlagName;
  action: string;
  outcome: 'cleared' | 'failed';
  paid: boolean;
  /** WHY the repair did not clear its flag — carried into `qcBlocked.repairs[]` so the
   *  Operations report says more than "failed" (owner, Nov 30: a repair that only says
   *  "failed" is a repair nobody can act on). */
  reason?: string;
}

export interface QcRepairHooks {
  /** The whole-file delivered-length fit that already runs before this gate (the
   *  brief's step 1 for the length ladder). Injected so the ONE implementation of the
   *  fit is used, never a second copy. */
  fitLength?: (file: string, selectedSeconds: number) => Promise<{ applied: boolean; inBand: boolean; after: number }>;
  /** The scene's narration file, in timeline order. */
  narrationFiles?: Array<{ sceneNumber: number; path: string }>;
  /** Re-render ONE scene's clip from its still and re-assemble the delivered file.
   *  Deterministic and free (the still is already on disk). Absent ⇒ the gate uses its
   *  cheaper in-file replacement instead of failing. */
  reRenderScene?: (sceneNumber: number, reason: 'black' | 'freeze') => Promise<string | null>;
  /** Re-assemble the delivered file with the planned dissolve at every join. */
  reassemble?: (opts: { join: 'xfade' | 'match-cut' }) => Promise<string | null>;
  /** Regenerate ONE scene's narration — PAID, ONE attempt, never more. */
  regenerateNarration?: (sceneNumber: number) => Promise<string | null>;
}

export interface QcGateInput {
  media: string;
  workDir?: string;
  /** The length she picked — the band the delivered file must land in. */
  selectedSeconds: number;
  band: { min: number; max: number };
  /** true when a voice was chosen, so a silent file is a defect. */
  voiceChosen: boolean;
  /** Planned joins (match-cut mode); a faceless dissolve run passes 0. */
  matchCutJoins?: number;
  /** Windows the PLAN asked to hold — a freeze inside one is designed. */
  designedHoldWindows?: QcInterval[];
  /** Where each scene sits in the delivered timeline, so a repair can name the scene
   *  it is about to re-render. */
  sceneWindows?: Array<{ sceneNumber: number; startSec: number; endSec: number }>;
  retimeLimits?: { min: number; max: number };
  /** THE SCRIPT THE VOICE WAS MADE FROM, scene by scene — the words that will be
   *  spoken. A file can be clean in every measurable way and still say a sentence the
   *  client never wrote (run 2fc964d9), so the gate reads the script too. */
  scriptNarration?: Array<{ sceneNumber?: number; narration?: string | null }>;
  /** The client's OWN sentences, as recorded on the project (`metadata.clientCopy.sentences`).
   *  Absent ⇒ her copy is not the script on this video, so there is nothing to compare
   *  against and the words check does not run (it must never refuse a video for
   *  narration the plan was entitled to write — rule 11). */
  clientSentences?: string[] | null;
  hooks?: QcRepairHooks;
  trace: (message: string) => void;
}

export interface QcGateResult {
  /** The file may be delivered: every flag was cleared. */
  delivered: boolean;
  /** The artefact that carries the verdict — the repaired file when one was needed. */
  media: string;
  report: DeliveredQcReport;
  steps: QcRepairStep[];
  /** The flags still standing when the ladder ran out. */
  unresolved: QcFlagName[];
  /** THE WORDS CHECK — what the script says and whose lines they are. Carried on the
   *  verdict so the Operations card and the refusal name the offending line. */
  words: NarrationCopyCheck;
  /** The one question she gets when the video does not ship (null when it does). */
  refusal: RefusalTurn | null;
  /** Rule 16: a video we failed to make costs her nothing. The caller MUST honour it. */
  releaseQuota: boolean;
  /** One line per flag, for the Operations report. */
  summary: string;
}

// ───────────────────────────── measurement ──────────────────────────────────────

function probeSeconds(file: string): number {
  try {
    const out = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], {
      maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe'),
    });
    const n = parseFloat(String(out.stdout || '').trim());
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

/** ffmpeg's detector output goes to STDERR — the old reader looked at stdout, so a
 *  hard cut could never be counted. Read the stream the filters actually write to. */
function detectorOutput(media: string, opts: { vf?: string; af?: string }): string {
  const args = ['-hide_banner', '-nostats', '-i', media];
  if (opts.vf) args.push('-vf', opts.vf);
  if (opts.af) args.push('-af', opts.af);
  args.push('-f', 'null', '-');
  const r = spawnSync('ffmpeg', args, { maxBuffer: 64 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') });
  return String(r.stderr || '');
}

/** Count the frames whose scene score crosses the hard-cut threshold. The `select`
 *  filter writes nothing per frame and its init line appears once, so counting
 *  `Parsed_select` (the old reader) could never see a cut — the score is printed by
 *  `metadata=print` to STDOUT, one `lavfi.scene_score` per selected frame. */
function countHardCuts(media: string): number {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', media,
    '-vf', "select='gt(scene,0.4)',metadata=print:file=-", '-f', 'null', '-'],
    { maxBuffer: 64 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') });
  return (String(r.stdout || '').match(/scene_score/g) || []).length;
}

/** Pair `*_start` / `*_end` lines into intervals. A start with no end runs to the end
 *  of the file — the detector says so by never closing it. */
function pairIntervals(text: string, kind: 'black' | 'freeze' | 'silence', duration: number): QcInterval[] {
  const out: QcInterval[] = [];
  let open: number | null = null;
  for (const line of text.split('\n')) {
    const s = line.match(new RegExp(`${kind}_start:\\s*(-?[\\d.]+)`));
    const e = line.match(new RegExp(`${kind}_end:\\s*(-?[\\d.]+)`));
    if (s) {
      const v = Number(s[1]);
      if (Number.isFinite(v)) { if (open !== null) out.push({ startSec: open, endSec: Math.max(open, v) }); open = Math.max(0, v); }
    }
    if (e && open !== null) {
      const v = Number(e[1]);
      if (Number.isFinite(v)) { out.push({ startSec: open, endSec: Math.max(open, v) }); open = null; }
    }
  }
  if (open !== null) out.push({ startSec: open, endSec: Math.max(open, duration) });
  return out.filter((i) => i.endSec > i.startSec);
}

/** Is this interval inside a window the PLAN asked to hold? A held frame the plan
 *  asked for is not a freeze (rule 11). */
export function isDesignedInterval(interval: QcInterval, designed: QcInterval[] = []): boolean {
  return designed.some((w) => interval.startSec >= w.startSec - 0.2 && interval.endSec <= w.endSec + 0.2);
}

/** MEASURE THE DELIVERED FILE. Deterministic, local, no AI, no paid call. */
export function measureDelivered(media: string, opts: {
  allowSilent?: boolean;
  cutAllowance?: number;
  selectedSeconds?: number;
  band?: { min: number; max: number };
  designedHoldWindows?: QcInterval[];
} = {}): DeliveredQcReport {
  const report: DeliveredQcReport = {
    ok: true, flags: [], duration: 0, fps: 0, frames: 0, audioStreams: 0,
    hardCuts: 0, black: [], freeze: [], silence: [], details: [], measured: {},
  };
  const raise = (flag: QcFlagName, detail: string, value: string) => {
    if (!report.flags.includes(flag)) report.flags.push(flag);
    report.details.push(detail);
    report.measured[flag] = value;
    report.ok = false;
  };
  try {
    const probed = spawnSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=r_frame_rate,nb_frames,codec_name,width,height',
      '-of', 'json', media,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe') });
    const v = JSON.parse(String(probed.stdout || '{}')).streams?.[0] || {};
    report.width = v.width; report.height = v.height;
    const [num, den] = String(v.r_frame_rate || '0/1').split('/').map(Number);
    report.fps = num && den ? Math.round((num / den) * 100) / 100 : 0;
    report.frames = Number(v.nb_frames) || 0;
    report.duration = Math.round(probeSeconds(media) * 100) / 100;
    if (Math.abs(report.fps - 30) > 0.51) raise('fps_not_30', `fps=${report.fps} limit=30`, String(report.fps));
    if (report.frames > 0 && report.duration > 0) {
      const expected = report.duration * 30;
      if (Math.abs(report.frames - expected) > Math.max(4, expected * 0.03)) {
        raise('frame_count_mismatch', `frames=${report.frames} limit=${Math.round(expected)}`, String(report.frames));
      }
    }
    // Audio contract: exactly ONE stream when a voice was chosen; a silent file is
    // the DESIGNED output of voice:'none'; more than one stream is always a defect.
    const aOut = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', media], {
      maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe'),
    });
    report.audioStreams = String(aOut.stdout || '').trim().split('\n').filter(Boolean).length;
    if (report.audioStreams > 1) raise('multi_audio_streams', `audioStreams=${report.audioStreams} limit=1`, String(report.audioStreams));
    if (report.audioStreams === 0 && !opts.allowSilent) raise('no_audio', 'audioStreams=0 limit=1', '0');

    report.hardCuts = countHardCuts(media);
    const cutAllowance = Math.max(1, Number(opts.cutAllowance ?? 0));
    // A PLANNED dissolve measures as its own boundary count — the allowance is the
    // plan's join count, never zero (rule 11).
    if (report.hardCuts > cutAllowance) raise('hard_cut_detected', `hardCuts=${report.hardCuts} limit=${cutAllowance}`, String(report.hardCuts));

    const designed = opts.designedHoldWindows || [];
    report.black = pairIntervals(detectorOutput(media, { vf: 'blackdetect=d=0.1:pix_th=0.10' }), 'black', report.duration);
    if (report.black.length) raise('black_frame_detected', `blackRuns=${report.black.length} limit=0`, String(report.black.length));

    report.freeze = pairIntervals(detectorOutput(media, { vf: 'freezedetect=n=-60dB:d=2' }), 'freeze', report.duration);
    const undesignedFreeze = report.freeze.filter((i) => !isDesignedInterval(i, designed));
    if (undesignedFreeze.length) raise('freeze_detected', `freezeRuns=${undesignedFreeze.length} limit=0`, String(undesignedFreeze.length));

    if (report.audioStreams > 0) {
      report.silence = pairIntervals(detectorOutput(media, { af: 'silencedetect=noise=-35dB:d=1' }), 'silence', report.duration);
      const undesignedSilence = report.silence.filter((i) => !isDesignedInterval(i, designed));
      if (undesignedSilence.length) raise('silence_detected', `silentRuns=${undesignedSilence.length} limit=0`, String(undesignedSilence.length));
    }

    if (opts.band && Number(opts.selectedSeconds) > 0) {
      const inBand = report.duration >= opts.band.min - 0.005 && report.duration <= opts.band.max + 0.005;
      if (!inBand) raise('delivered_length_out_of_band', `seconds=${report.duration} band=${opts.band.min}-${opts.band.max}`, `${report.duration}s`);
    }
  } catch (e: any) {
    raise('qc_error', `error=${e?.message || e}`, 'error');
  }
  return report;
}

// ───────────────────────────── ffmpeg repairs ───────────────────────────────────

function ffmpegRun(args: string[]): void {
  const r = spawnSync('ffmpeg', args, { maxBuffer: 64 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') });
  if (r.status !== 0) {
    const tail = String(r.stderr || '').split('\n').filter(Boolean).slice(-2).join(' ');
    throw new Error(`ffmpeg repair failed (${r.status}): ${tail}`);
  }
}

function hasAudio(file: string): boolean {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], {
    maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe'),
  });
  return String(r.stdout || '').trim().length > 0;
}

/** RE-ENCODE AT THE OUTPUT CONTRACT: 30 fps, yuv420p, 1080×1920, one audio stream.
 *  The cheapest repair for a wrong cadence or a frame count that does not match the
 *  timeline. */
function reencodeContract(file: string, out: string): void {
  const args = ['-y', '-i', file,
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,fps=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
  if (hasAudio(file)) args.push('-c:a', 'aac', '-map', '0:v:0', '-map', '0:a:0');
  else args.push('-an');
  args.push('-movflags', '+faststart', out);
  ffmpegRun(args);
}

/** Retime the WHOLE file onto the selected length (picture setpts, narration atempo —
 *  pitch preserved, nothing cut). */
function retimeToSelection(file: string, factor: number, selectedSeconds: number, out: string): void {
  const pts = factor.toFixed(6);
  const cap = String(selectedSeconds);
  if (hasAudio(file)) {
    const atempo = Math.min(2, Math.max(0.5, Math.round((1 / factor) * 10000) / 10000));
    ffmpegRun(['-y', '-i', file,
      '-filter_complex', `[0:v]setpts=PTS*${pts},fps=30[v];[0:a]atempo=${atempo.toFixed(4)}[a]`,
      '-map', '[v]', '-map', '[a]', '-t', cap,
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', '+faststart', out]);
  } else {
    ffmpegRun(['-y', '-i', file, '-vf', `setpts=PTS*${pts},fps=30`, '-t', cap, '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
  }
}

function trimHead(file: string, seconds: number, out: string): void {
  const s = seconds.toFixed(3);
  const args = ['-y', '-i', file, '-vf', `trim=start=${s},setpts=PTS-STARTPTS`];
  if (hasAudio(file)) args.push('-af', `atrim=start=${s},asetpts=PTS-STARTPTS`, '-c:a', 'aac');
  else args.push('-an');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
  ffmpegRun(args);
}

function trimTail(file: string, endSeconds: number, out: string): void {
  const e = endSeconds.toFixed(3);
  const args = ['-y', '-i', file, '-vf', `trim=end=${e},setpts=PTS-STARTPTS`];
  if (hasAudio(file)) args.push('-af', `atrim=end=${e},asetpts=PTS-STARTPTS`, '-c:a', 'aac');
  else args.push('-an');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
  ffmpegRun(args);
}

/** Hold the nearest good frame across the head/tail the trim removed, so the length
 *  the plan asked for survives a black run that was too long to simply cut. */
function padFromEdgeFrame(file: string, seconds: number, where: 'head' | 'tail', out: string): void {
  const s = seconds.toFixed(3);
  const vf = where === 'head' ? `tpad=start_duration=${s}:start_mode=clone` : `tpad=stop_duration=${s}:stop_mode=clone`;
  const args = ['-y', '-i', file, '-vf', vf];
  if (hasAudio(file)) {
    const af = where === 'head' ? `adelay=${Math.round(seconds * 1000)}:all=1` : `apad=pad_dur=${s}`;
    args.push('-af', af, '-c:a', 'aac');
  } else args.push('-an');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
  ffmpegRun(args);
}

/** Measure the black runs in a file with the gate's OWN detector settings, so a
 *  repair is judged by exactly the measurement that raised the flag. */
function blackRunsOf(file: string): QcInterval[] {
  return pairIntervals(detectorOutput(file, { vf: 'blackdetect=d=0.1:pix_th=0.10' }), 'black', probeSeconds(file));
}

/** RE-CUT THE JOIN — the free, deterministic repair for a black run in the MIDDLE of
 *  the delivered file (owner, Nov 30 2026).
 *
 *  Her real 15s render was blocked by 0.2s of black at EACH scene join, and the ladder
 *  answered with `rerender-scene-from-still` — the wrong repair (a join dip is not a
 *  scene-content fault) that also changed nothing. A join that dips through black is a
 *  CUT problem, so the fix is to cut the join again: keep the last good frame before
 *  the black, crossfade it into the first good frame after it, and drop the black
 *  frames. The picture never goes dark, the narration keeps its position, and the only
 *  change to the length is the black that was removed (a crossfade, never a dip to
 *  black, exactly like the assembly's own join).
 *
 *  Deterministic and free: ffmpeg on the delivered file, no model call. Every black run
 *  is handled in one pass, bounded at 6 so a pathological file cannot loop. */
function recutJoinWithoutBlack(file: string, work: string): string {
  let current = file;
  for (let pass = 0; pass < 6; pass++) {
    const duration = probeSeconds(current);
    const run = blackRunsOf(current).find((r) => r.startSec > 0.08 && r.endSec < duration - 0.08);
    if (!run) return current;
    const d = Math.max(0.05, run.endSec - run.startSec);
    const out = path.join(work, `qc-recut-${pass}-${Date.now()}.mp4`);
    // A: everything up to the first good frame, its tail cloned for the length of the
    // blend so the crossfade has picture to fade FROM. B: from the first good frame
    // after the black. offset = the black's start, so the blend covers exactly the
    // frames that were black.
    const graph = [
      `[0:v]trim=start=0:end=${run.startSec.toFixed(3)},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${d.toFixed(3)}[va]`,
      `[0:v]trim=start=${run.endSec.toFixed(3)},setpts=PTS-STARTPTS[vb]`,
      `[va][vb]xfade=transition=fade:duration=${d.toFixed(3)}:offset=${run.startSec.toFixed(3)}[v]`,
    ];
    const args = ['-y', '-i', current, '-filter_complex'];
    if (hasAudio(current)) {
      graph.push(`[0:a]atrim=0:${run.startSec.toFixed(3)},asetpts=N/SR/TB,apad=pad_dur=${d.toFixed(3)}[aa]`);
      graph.push(`[0:a]atrim=start=${run.endSec.toFixed(3)},asetpts=N/SR/TB[ab]`);
      graph.push(`[aa][ab]acrossfade=d=${d.toFixed(3)}:c1=tri:c2=tri[a]`);
      args.push(graph.join(';'), '-map', '[v]', '-map', '[a]', '-c:a', 'aac', '-b:a', '128k');
    } else {
      args.push(graph.join(';'), '-map', '[v]', '-an');
    }
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', '30', '-movflags', '+faststart', out);
    ffmpegRun(args);
    current = out;
  }
  return current;
}

/** Replace a window of the picture with a SLOWLY MOVING version of the nearest good
 *  frame. Used where the black run is in the middle of a scene (the frame before it is
 *  the nearest good picture) and where a clip froze: the replacement moves, so it is
 *  not a second freeze. The audio and the length are untouched. */
function replaceIntervalWithMovingFrame(file: string, interval: QcInterval, out: string, workDir: string): void {
  const at = Math.max(0, interval.startSec - 0.06);
  const dur = Math.max(0.2, interval.endSec - interval.startSec);
  const frame = path.join(workDir, `qc-frame-${Math.round(at * 1000)}.png`);
  const seg = path.join(workDir, `qc-seg-${Math.round(at * 1000)}.mp4`);
  // THE REPLACEMENT IS BUILT AT THE FILE'S OWN SIZE, NOT AT 1080×1920: upscaling a
  // small frame into the same timeline changes enough pixels to read as a hard cut at
  // the seam. Same size, same frame rate, and a short alpha fade at each end, so the
  // repair does not introduce the defect it was fixing.
  const v = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], {
    maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe'),
  });
  const [w, h] = String(v.stdout || '').trim().split(',').map(Number);
  const size = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? `${w}x${h}` : '1080x1920';
  const fadeOut = Math.max(0, dur - 0.3).toFixed(3);
  ffmpegRun(['-y', '-ss', at.toFixed(3), '-i', file, '-frames:v', '1', frame]);
  ffmpegRun(['-y', '-loop', '1', '-i', frame, '-t', dur.toFixed(3),
    '-vf', `scale=${size},zoompan=z='min(1.0+0.0022*on,1.30)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${size}:fps=30,format=yuva420p,fade=t=in:st=0:d=0.3:alpha=1,fade=t=out:st=${fadeOut}:d=0.3:alpha=1`,
    '-c:v', 'libx264', '-preset', 'veryfast', seg]);
  const args = ['-y', '-i', file, '-i', seg,
    '-filter_complex', `[0:v][1:v]overlay=0:0:enable='between(t,${interval.startSec.toFixed(3)},${interval.endSec.toFixed(3)})'[v]`,
    '-map', '[v]'];
  if (hasAudio(file)) args.push('-map', '0:a', '-c:a', 'copy');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);
  ffmpegRun(args);
}

/** A narration file that is missing, empty or inaudible cannot carry a scene's voice. */
function narrationLooksDead(file: string): boolean {
  if (!file || !fs.existsSync(file)) return true;
  if (probeSeconds(file) < 0.2) return true;
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], {
    maxBuffer: 8 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg'),
  });
  const m = String(r.stderr || '').match(/mean_volume:\s*(-?[\d.]+)/);
  return m ? Number(m[1]) < -55 : false;
}

/** Re-mux the narration track onto the picture. Video is copied (no re-encode of the
 *  pixels); the audio is padded to the picture so the length is the video's. */
function remuxNarration(file: string, narration: string[], out: string, workDir: string): void {
  const usable = narration.filter((f) => f && fs.existsSync(f) && probeSeconds(f) >= 0.2);
  if (!usable.length) throw new Error('no narration audio to re-mux');
  const inputs = usable.flatMap((f) => ['-i', f]);
  const filter = usable.length === 1
    ? `[0:a]anull[a]`
    : `${usable.map((_, i) => `[${i}:a]`).join('')}concat=n=${usable.length}:v=0:a=1[a]`;
  const track = path.join(workDir, 'qc-narration.m4a');
  ffmpegRun(['-y', ...inputs, '-filter_complex', filter, '-map', '[a]', '-c:a', 'aac', track]);
  const args = ['-y', '-i', file, '-i', track, '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'aac', '-af', 'apad', '-shortest', '-movflags', '+faststart', out];
  ffmpegRun(args);
}

// ───────────────────────────── the ladder ───────────────────────────────────────

interface LadderStep {
  action: string;
  paid: boolean;
  apply: () => Promise<string>;
}

/** THE REPAIR LADDER, CHEAPEST FIRST — one entry per flag, in the order the brief
 *  gives. Every step is deterministic and local unless it is marked paid. */
function ladderFor(flag: QcFlagName, report: DeliveredQcReport, input: QcGateInput, work: string): LadderStep[] {
  const media = input.media;
  const hooks = input.hooks || {};
  const selected = Number(input.selectedSeconds) || 0;
  const limits = input.retimeLimits || QC_DEFAULT_RETIME_LIMITS;
  const out = (name: string) => path.join(work, `qc-${name}-${Date.now()}.mp4`);

  switch (flag) {
    case 'delivered_length_out_of_band': {
      const steps: LadderStep[] = [];
      if (hooks.fitLength) {
        steps.push({
          action: 'whole-file-fit',
          paid: false,
          apply: async () => {
            const r = await hooks.fitLength!(media, selected);
            if (!r.applied) throw new Error(`fit declined (${r.inBand ? 'in-band' : 'outside repairable range'})`);
            return media;
          },
        });
      }
      steps.push({
        action: 'retime-within-limits',
        paid: false,
        apply: async () => {
          const measured = report.duration || probeSeconds(media);
          const raw = selected / measured;
          const factor = Math.min(limits.max, Math.max(limits.min, raw));
          if (!Number.isFinite(factor) || Math.abs(factor - 1) < 1e-6) throw new Error('nothing to retime');
          const target = out('retime');
          retimeToSelection(media, factor, selected, target);
          return target;
        },
      });
      steps.push({
        action: 'trim-or-pad-final-hold',
        paid: false,
        apply: async () => {
          const measured = probeSeconds(media);
          const target = out('hold');
          if (measured > input.band.max) trimTail(media, input.band.max, target);
          else if (measured < input.band.min) padFromEdgeFrame(media, input.band.min - measured, 'tail', target);
          else throw new Error('already in band');
          return target;
        },
      });
      return steps;
    }
    case 'fps_not_30':
    case 'frame_count_mismatch':
      return [{
        action: 'reencode-30fps-yuv420p-1080x1920',
        paid: false,
        apply: async () => { const target = out('fps'); reencodeContract(media, target); return target; },
      }];
    case 'black_frame_detected': {
      const first = report.black[0];
      if (!first) return [];
      const atHead = first.startSec <= 0.08;
      const atTail = first.endSec >= (report.duration || probeSeconds(media)) - 0.08;
      if (atHead || atTail) {
        const run = Math.max(0, first.endSec - first.startSec);
        if (run <= QC_BLACK_TRIM_MAX_SECONDS) {
          return [{
            action: atHead ? 'trim-black-head' : 'trim-black-tail',
            paid: false,
            apply: async () => {
              const target = out('black-trim');
              if (atHead) trimHead(media, first.endSec, target);
              else trimTail(media, first.startSec, target);
              return target;
            },
          }];
        }
        return [{
          action: atHead ? 'replace-black-head-from-nearest-frame' : 'replace-black-tail-from-nearest-frame',
          paid: false,
          apply: async () => {
            const trimmed = out('black-cut');
            const target = out('black-pad');
            if (atHead) trimHead(media, first.endSec, trimmed);
            else trimTail(media, first.startSec, trimmed);
            padFromEdgeFrame(trimmed, run, atHead ? 'head' : 'tail', target);
            return target;
          },
        }];
      }
      // A black run INSIDE the file is a JOIN that dips through black, not a scene that
      // went wrong: the free, deterministic repair is to CUT THE JOIN AGAIN (crossfade
      // the two sides over the black). Re-rendering the scene from its still was the
      // old answer and it was wrong twice — it costs a scene render and a join dip is
      // not scene content (it did not clear her Nov 30 video either). If the re-cut
      // still leaves black, the ladder is out of free options and the video does not
      // ship.
      return [{
        action: 'recut-join-without-black',
        paid: false,
        apply: async () => recutJoinWithoutBlack(media, work),
      }];
    }
    case 'freeze_detected': {
      const designed = input.designedHoldWindows || [];
      const frozen = report.freeze.filter((i) => !isDesignedInterval(i, designed));
      if (!frozen.length) return [];
      return frozen.slice(0, 3).map((interval) => ({
        action: 'rerender-scene-with-longer-motion',
        paid: false,
        apply: async () => {
          if (hooks.reRenderScene) {
            const sceneNumber = sceneAtTime(input, interval.startSec, report.duration);
            const rebuilt = await hooks.reRenderScene(sceneNumber, 'freeze');
            if (rebuilt && fs.existsSync(rebuilt)) return rebuilt;
          }
          const target = out('freeze');
          replaceIntervalWithMovingFrame(media, interval, target, work);
          return target;
        },
      }));
    }
    case 'silence_detected':
    case 'no_audio': {
      const files = (hooks.narrationFiles || []).map((n) => n.path);
      const steps: LadderStep[] = [{
        action: 'remux-scene-narration',
        paid: false,
        apply: async () => {
          const target = out('remux');
          remuxNarration(media, files, target, work);
          return target;
        },
      }];
      const dead = (hooks.narrationFiles || []).filter((n) => narrationLooksDead(n.path));
      if (dead.length && hooks.regenerateNarration) {
        steps.push({
          action: `regenerate-narration-scenes-${dead.map((d) => d.sceneNumber).join('_')}`,
          paid: true,
          apply: async () => {
            const regenerated: string[] = [];
            for (const scene of dead) {
              const fresh = await hooks.regenerateNarration!(scene.sceneNumber);
              if (fresh && fs.existsSync(fresh)) regenerated.push(fresh);
            }
            if (!regenerated.length) throw new Error('narration could not be regenerated');
            const target = out('remux-regen');
            remuxNarration(media, [...regenerated, ...files.filter((f) => !dead.some((d) => d.path === f))], target, work);
            return target;
          },
        });
      }
      return steps;
    }
    case 'multi_audio_streams':
      return [{
        action: 'keep-one-audio-stream',
        paid: false,
        apply: async () => {
          const target = out('oneaudio');
          ffmpegRun(['-y', '-i', media, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', target]);
          return target;
        },
      }];
    case 'hard_cut_detected':
      return [{
        action: 'reassemble-with-planned-dissolve',
        paid: false,
        apply: async () => {
          if (!hooks.reassemble) throw new Error('no re-assembly available to place the planned dissolve');
          const rebuilt = await hooks.reassemble({ join: 'xfade' });
          if (!rebuilt || !fs.existsSync(rebuilt)) throw new Error('re-assembly produced no file');
          return rebuilt;
        },
      }];
    default:
      return [];
  }
}

/** Which scene does this second belong to? Only the caller knows the timeline, so a
 *  window list is optional; when it is absent the first scene is named. */
function sceneAtTime(input: QcGateInput, atSec: number, duration: number): number {
  const windows = input.sceneWindows;
  if (!windows?.length) return 1;
  const hit = windows.find((w) => atSec >= w.startSec - 0.05 && atSec <= w.endSec + 0.05);
  return hit?.sceneNumber ?? windows[windows.length - 1].sceneNumber;
}

// ─────────────────────── the words: whose lines are these? ──────────────────────

export interface NarrationCopyCheck {
  /** True when every spoken line is one of the client's whole sentences. */
  ok: boolean;
  /** True when the check could actually run — her own copy was recorded on the
   *  project. A check with nothing to compare against refuses nothing. */
  checked: boolean;
  /** The lines that are NOT hers, with the reason, so the refusal can name them. */
  offending: Array<{ sceneNumber: number; narration: string; why: string }>;
  /** Scenes that say nothing. A scene speaks one of hers or nothing at all — silence
   *  is allowed, and is never a reason to refuse a video. */
  silent: number[];
}

/** THE WORDS CHECK (owner, Dec 11 — run 2fc964d9).
 *
 *  "the check before video goes to production is supposed to check over everything"
 *
 *  That run's script said "Want the look clean and bold? Go to Empirelaunchai.com."
 *  and "If you're comparing options, pick The IAre you sick and tired of paying for."
 *  — two lines the client never wrote — and the gate before delivery passed the file
 *  cleanly, because every flag it raised measured the FILE (length, fps, black, freeze,
 *  silence, cuts). Nothing asked whose words the voice was saying.
 *
 *  This asks. A scene's line must be made of the client's own WHOLE sentences, verbatim
 *  after folding case/punctuation; a fragment of one of her sentences, a weld of our
 *  words onto half of hers, a paraphrase, and one of her chat ANSWERS ("The second
 *  one", "Black is fine") are all refused. Pure, deterministic, free — no model call.
 *
 *  A scene that says nothing is fine: one of hers or nothing is the rule, and silence
 *  is not putting words in her mouth. */
export function checkNarrationIsClientCopy(
  script: Array<{ sceneNumber?: number; narration?: string | null }> | null | undefined,
  clientSentences: string[] | null | undefined,
): NarrationCopyCheck {
  const sentences = (clientSentences || []).map((s) => String(s ?? '')).filter((s) => s.trim().length > 0);
  const lines = Array.isArray(script) ? script : [];
  const silent: number[] = [];
  const offending: Array<{ sceneNumber: number; narration: string; why: string }> = [];
  // HER COPY IS NOT THE SCRIPT ON THIS VIDEO ⇒ nothing to compare, so nothing is
  // refused. The planner is entitled to write narration when her brief was an idea
  // rather than copy, and a gate that refuses that is worse than no gate (rule 11).
  if (!sentences.length) return { ok: true, checked: false, offending, silent };
  if (!lines.length) return { ok: true, checked: false, offending, silent };
  lines.forEach((scene, i) => {
    const sceneNumber = Number(scene?.sceneNumber ?? i + 1);
    const narration = String(scene?.narration ?? '').trim();
    if (!narration) { silent.push(sceneNumber); return; }
    if (narrationIsWholeSentences(narration, sentences)) return;
    const why = isClientAnswerInstruction(narration)
      ? 'that is an answer she gave us, not a line she wrote'
      : 'that is not one of her whole sentences';
    offending.push({ sceneNumber, narration, why });
  });
  return { ok: offending.length === 0, checked: true, offending, silent };
}

const FLAG_ORDER: QcFlagName[] = [
  'narration_not_client_copy',
  'delivered_length_out_of_band',
  'fps_not_30',
  'frame_count_mismatch',
  'black_frame_detected',
  'freeze_detected',
  'silence_detected',
  'no_audio',
  'multi_audio_streams',
  'hard_cut_detected',
  'qc_error',
];

// ───────────────────────────── the gate ─────────────────────────────────────────

/** RUN THE GATE: measure, repair cheapest-first, RE-MEASURE, and deliver only when
 *  the flag is gone. A repair that does not clear its flag is a failed repair and is
 *  never retried. */
export async function runRenderQcGate(input: QcGateInput): Promise<QcGateResult> {
  const trace = input.trace || (() => {});
  const work = input.workDir || path.join(process.cwd(), 'temp', 'qc-gate');
  try { fs.mkdirSync(work, { recursive: true }); } catch { /* best-effort */ }

  // ── THE WORDS COME FIRST (owner, Dec 11) ────────────────────────────────────
  // Before a single frame is measured: is every line the voice will say one of the
  // client's own whole sentences? There is no repair for this one — re-cutting the
  // file cannot un-say a sentence she never wrote, and re-voicing the same line
  // would only say it again — so a bad script stops the video here, before any
  // measurement work, and nothing ships.
  const words = checkNarrationIsClientCopy(input.scriptNarration, input.clientSentences);
  if (words.checked) {
    trace(`qc_words lines=${(input.scriptNarration || []).filter((s) => String(s?.narration ?? '').trim()).length} offending=${words.offending.length} silent=[${words.silent.join(',')}]`);
    for (const off of words.offending) {
      trace(`qc_flag name=narration_not_client_copy scene=${off.sceneNumber} line="${off.narration}" why=${off.why}`);
    }
  } else {
    trace('qc_words skipped=her copy is not recorded on this project, so there is nothing to compare the script against');
  }

  const measureOpts = {
    allowSilent: !input.voiceChosen,
    cutAllowance: Math.max(1, Number(input.matchCutJoins ?? 0)),
    selectedSeconds: input.selectedSeconds,
    band: input.band,
    designedHoldWindows: input.designedHoldWindows || [],
  };

  let media = input.media;
  let report = measureDelivered(media, measureOpts);
  const raised = [...report.flags];
  for (const flag of report.flags) {
    const value = report.measured[flag] || flagValue(flag, report);
    trace(`qc_flag name=${flag} value=${value} limit=${limitFor(flag, measureOpts)}`);
  }

  const steps: QcRepairStep[] = [];
  const exhausted = new Set<QcFlagName>();
  let guard = 0;

  // A script that says the wrong words is not repairable by touching the file, so the
  // ladder does not run at all: no encode is spent on a video that cannot ship.
  while (words.ok && !report.ok && guard < 12) {
    guard += 1;
    const open = report.flags.filter((f) => !exhausted.has(f));
    if (!open.length) break;
    let progressed = false;
    for (const flag of FLAG_ORDER) {
      if (!open.includes(flag)) continue;
      const ladder = ladderFor(flag, report, { ...input, media }, work);
      let cleared = false;
      for (const step of ladder) {
        let produced: string | null = null;
        let error = '';
        try {
          produced = await step.apply();
        } catch (e: any) {
          error = e?.message || String(e);
        }
        if (produced) {
          const next = measureDelivered(produced, measureOpts);
          if (!next.flags.includes(flag)) {
            media = produced;
            report = next;
            cleared = true;
            progressed = true;
            steps.push({ flag, action: step.action, outcome: 'cleared', paid: step.paid });
            trace(`qc_repair flag=${flag} action=${step.action} outcome=cleared`);
            break;
          }
          error = error || `the file still measured ${flag} after the repair`;
        }
        // WHY IT FAILED, IN WORDS: a step that only says "failed" cannot be acted on —
        // the Operations report carries the reason (owner, Nov 30).
        steps.push({ flag, action: step.action, outcome: 'failed', paid: step.paid, reason: error || 'the repair produced nothing' });
        trace(`qc_repair flag=${flag} action=${step.action} outcome=failed${error ? ` reason="${error}"` : ''}`);
      }
      if (!cleared) exhausted.add(flag);
    }
    if (!progressed) break;
  }

  // THE WORDS ARE PART OF THE VERDICT, NOT A REPORT BESIDE IT. The repair loop
  // re-measures the FILE and a re-measure can never see this flag, so it is merged
  // back into the report here — otherwise a black-frame repair would silently clear a
  // script that says a line she never wrote.
  if (!words.ok) {
    if (!report.flags.includes('narration_not_client_copy')) report.flags.unshift('narration_not_client_copy');
    report.ok = false;
    report.measured.narration_not_client_copy = words.offending
      .map((o) => `scene ${o.sceneNumber}: "${o.narration}"`)
      .join(' | ');
    for (const off of words.offending) {
      report.details.push(`scene ${off.sceneNumber} says a line she did not write: "${off.narration}" (${off.why})`);
    }
  }

  const delivered = report.ok;
  trace(`qc_delivered clean=${delivered ? 'yes' : 'no'} flags=${report.flags.join('|') || 'none'} repairs=${steps.filter((s) => s.outcome === 'cleared').length}`);

  return {
    delivered,
    media,
    report,
    steps,
    unresolved: [...report.flags],
    words,
    refusal: delivered ? null : qcRefusalTurn(report.flags, steps, undefined, { offendingLines: words.offending.map((o) => o.narration) }),
    releaseQuota: !delivered,
    summary: buildSummary(raised, steps, report.flags),
  };
}

/** The verdict the caller must honour, in one pure place: a video that did not pass
 *  is not delivered, costs her nothing, and asks her one question. */
export function qcDeliveryDecision(result: QcGateResult): {
  deliver: boolean;
  releaseQuota: boolean;
  refusal: RefusalTurn | null;
} {
  return {
    deliver: result.delivered === true,
    releaseQuota: result.delivered !== true,
    refusal: result.delivered
      ? null
      : (result.refusal || qcRefusalTurn(result.report.flags, result.steps, undefined, {
          offendingLines: (result.words?.offending || []).map((o) => o.narration),
        })),
  };
}

function flagValue(flag: QcFlagName, report: DeliveredQcReport): string {
  switch (flag) {
    case 'narration_not_client_copy': return report.measured.narration_not_client_copy || 'offending line';
    case 'delivered_length_out_of_band': return `${report.duration}s`;
    case 'fps_not_30': return String(report.fps);
    case 'frame_count_mismatch': return String(report.frames);
    case 'black_frame_detected': return String(report.black.length);
    case 'freeze_detected': return String(report.freeze.length);
    case 'silence_detected': return String(report.silence.length);
    case 'no_audio': return '0';
    case 'multi_audio_streams': return String(report.audioStreams);
    case 'hard_cut_detected': return String(report.hardCuts);
    default: return 'unknown';
  }
}

function limitFor(flag: QcFlagName, opts: { band?: { min: number; max: number }; cutAllowance: number }): string {
  switch (flag) {
    case 'narration_not_client_copy': return 'only her own whole sentences';
    case 'delivered_length_out_of_band': return opts.band ? `${opts.band.min}-${opts.band.max}s` : 'band';
    case 'fps_not_30': return '30';
    case 'black_frame_detected':
    case 'freeze_detected':
    case 'silence_detected': return '0';
    case 'no_audio':
    case 'multi_audio_streams': return '1';
    case 'hard_cut_detected': return String(opts.cutAllowance);
    default: return '0';
  }
}

function buildSummary(raised: QcFlagName[], steps: QcRepairStep[], unresolved: QcFlagName[]): string {
  const parts: string[] = [];
  if (raised.length) parts.push(`flags raised: ${raised.join(', ')}`);
  else parts.push('flags raised: none');
  if (steps.length) {
    parts.push(`repairs: ${steps.map((s) => `${s.flag} → ${s.action} (${s.outcome}${s.paid ? ', paid' : ''})`).join('; ')}`);
  } else parts.push('repairs: none needed');
  parts.push(unresolved.length ? `not cleared: ${unresolved.join(', ')}` : 'clean');
  return parts.join(' | ');
}

// ───────────────────────────── the question ─────────────────────────────────────

/** WHAT IS WRONG, IN HER WORDS — and one question she can answer. Never a money word
 *  (rule 19), never "please try again". */
const FLAG_ISSUES: Partial<Record<QcFlagName, string>> = {
  narration_not_client_copy: 'the video was going to say something you did not write',
  delivered_length_out_of_band: 'the video came out a different length from the one you picked',
  fps_not_30: 'the frames were uneven',
  frame_count_mismatch: 'the frames were uneven',
  black_frame_detected: 'a black flash got into the picture',
  freeze_detected: 'the picture froze in the middle of the video',
  silence_detected: 'the sound dropped out part way through',
  no_audio: 'the voiceover was missing',
  multi_audio_streams: 'the sound came through twice at once',
  hard_cut_detected: 'the join between two shots cut too hard',
  qc_error: 'I could not read the finished file to check it',
};

export function qcIssueSentences(flags: QcFlagName[]): string[] {
  const seen = new Set<string>();
  for (const f of flags) {
    const s = FLAG_ISSUES[f];
    if (s) seen.add(s);
  }
  return [...seen];
}

/** ONE question in her chat when a repaired video still cannot be delivered.
 *  PLAIN WORDS ONLY (owner, Nov 30 2026): the first version said "I tried rerender
 *  scene from still and it did not clear" — internal pipeline jargon, in her chat, about
 *  her video. She gets what happened to her video and what she can choose, and nothing
 *  about how the machine works. Never a money word (rule 19). */
export function qcRefusalTurn(
  flags: QcFlagName[],
  steps: QcRepairStep[] = [],
  at?: string,
  opts: { offendingLines?: string[] } = {},
): RefusalTurn {
  const issues = qcIssueSentences(flags);
  // THE OFFENDING LINE IS NAMED (owner, Dec 11): "the video was going to say something
  // you did not write" is a claim she cannot check. Her line, in quotes, is one she can.
  const lines = (opts.offendingLines || []).map((l) => String(l ?? '').trim()).filter(Boolean);
  const named = lines.map((l) => `\u201c${l.replace(/[.\s]+$/, '')}\u201d`).join(', ');
  const issue = [issues.length ? issues.join(', and ') : 'the finished video did not pass its check', named ? `: ${named}` : ''].join('').trim();
  const issueSentence = `${issue.replace(/\.+$/, '')}.`;
  const question = 'Should I make it again from the same brief, or change the length or the voice first?';
  const options = ['Make it again from the same brief', 'Change the length', 'Change the voice'];
  // A video that says the wrong words was not fixed here and never could be by cutting
  // the file, so it does not get the "I tried to fix it" line — it gets the rule.
  const whatIDid = flags.includes('narration_not_client_copy')
    ? 'I will only ever say the words you wrote, so I stopped it rather than put a line of my own in your video.'
    : 'I tried to fix it here first, but it still did not come out clean.';
  const content = [
    `${issueSentence.charAt(0).toUpperCase()}${issueSentence.slice(1)}`,
    NOT_MADE_SENTENCE,
    whatIDid,
    question,
  ].filter(Boolean).join(' ');
  return {
    ask: { issue, question, options, resolvable: true },
    turn: { role: 'assistant', content, kind: 'refusal-question', options, check: 'render-qc', at: at || new Date().toISOString() },
  };
}
