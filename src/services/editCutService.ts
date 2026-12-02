import fs from 'fs';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import axios from 'axios';
import { and, desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { audioAnalyzer } from './audioAnalyzer.js';
import { r2Storage } from './r2StorageService.js';
import {
  applyCaptionsToCut,
  CAPTIONS_OFF_REASON,
  DEFAULT_CAPTION_STYLE,
  type CaptionStepOptions,
  type CaptionStepResult,
} from './editCaptionsService.js';
import { resolveDnaCaptionFont } from './captionFonts.js';
import {
  speechCleanupService,
  AIR_BEFORE_SPEECH_SECONDS,
  PAUSE_TRIM_THRESHOLD_SECONDS,
  FURTHER_PASS_PAUSE_THRESHOLD_SECONDS,
  cleanupFailureLabel,
  type CleanupFailureReason,
  type EditDecision,
} from './speechCleanupService.js';

/**
 * EDIT — the client's own footage, cut down.
 *
 * Owner, Nov 30: "It mainly needs to just edit the word blurbs, any frozen space
 * will be deleted up to half a second before they start talking again… it should
 * be sent to the edit box on operations page once the edit is finished. then be
 * downloaded to their phone if they want, then if they see they want the edit
 * tighter… it should be able to be cut further."
 *
 * This file is WIRING, not a new algorithm. The cutting engine already existed
 * (`speechCleanupService`) and was unreachable: nothing called it from the
 * upload path, so an uploaded video was only ever colour-graded. What this adds:
 *
 *  1. the upload reaches the existing speech cleanup (fillers, dead air, false
 *     starts, noise) with 0.5s of air kept before speech resumes;
 *  2. the cut file is published to R2 and filed as an `edit` approval — the row
 *     the Operations page's Edit box renders, with a permanent download link;
 *  3. the client's ORIGINAL is copied to R2 and never overwritten (the old path
 *     re-encoded the source file in place);
 *  4. re-uploading the file we produced is recognised by its content hash and
 *     cut again FROM THE STORED ORIGINAL with a tighter pause threshold, so a
 *     second pass is tighter without compounding re-encodes.
 */

export interface EditCutRequest {
  userId: string;
  /** Local path or http(s) URL of the file the client uploaded. */
  videoPath: string;
  /**
   * The client's caption picks — font style, colour, size, placement. Presets
   * only; every value is sanitised against the allowlist in
   * `editCaptionsService`, and anything unrecognised falls back to the default.
   */
  captionStyle?: CaptionPicks | null;
  /**
   * Where the words sit: `top`, `bottom` or `spaced` (words spread down the
   * frame — the owner's own pick). Sent on its own or inside `captionStyle`; a
   * value that is not one of the three falls back to `bottom` and the record
   * says which value it received.
   */
  captionPlacement?: string | null;
  /**
   * Captions are opt-in, so `false` means the caption step does not run at all
   * and the cut ships as it is. Absent means on (the card always says which).
   */
  captionsEnabled?: boolean;
  /**
   * The font name the client's brand DNA holds — a name the harvest actually
   * READ, never a guess. It only chooses the DEFAULT face; the client's own pick
   * always outranks it. A name we cannot burn in is substituted, and the
   * substitution is written on the card in plain words.
   */
  dnaFontName?: string | null;
  /**
   * HOW MUCH AIR IS KEPT — the client's pick, read from her sentence ("keep my
   * pauses" / "cut it tighter") or from the card. `keep` leaves gaps up to 1.5s
   * alone, `default` trims anything longer than 1s, `tighter` anything longer
   * than 0.6s. The half second of air before speech always survives. Absent
   * means the pass's own default (a second pass is always tighter).
   */
  airKept?: AirKeptKey | null;
}

/**
 * The three amounts of air a client can ask to keep. One table, so the words on
 * the card and the threshold the cut actually uses can never disagree.
 */
export type AirKeptKey = 'keep' | 'default' | 'tighter';

export const AIR_KEPT_PAUSE_THRESHOLDS: Record<AirKeptKey, number> = {
  keep: 1.5,
  default: PAUSE_TRIM_THRESHOLD_SECONDS,
  tighter: FURTHER_PASS_PAUSE_THRESHOLD_SECONDS,
};

/** Plain words for the card, per pick. */
export const AIR_KEPT_WORDS: Record<AirKeptKey, string> = {
  keep: 'pauses up to 1.5s left alone',
  default: 'gaps over 1s trimmed to half a second of air',
  tighter: 'gaps over 0.6s trimmed to half a second of air',
};

export interface CaptionPicks {
  font?: string;
  fontFamily?: string;
  colour?: string;
  color?: string;
  size?: string;
  placement?: string;
}

/** What the record says was used, so the row explains the picture. */
export interface CaptionsOnRecord {
  applied: boolean;
  /** False when the client turned captions off for this edit. */
  enabled: boolean;
  font: string;
  fontLabel: string;
  colour: string;
  colourLabel: string;
  colourHex: string;
  size: string;
  sizeLabel: string;
  placement: string;
  placementLabel: string;
  cues: number;
  words: number;
  /** Plain words for the client when nothing could be captioned. */
  note?: string;
  /** Plain words for the card when the placement sent was not one we offer. */
  placementNote?: string;
  /** The font name the client's DNA holds, when it chose the default face. */
  dnaFont?: string;
  /** Plain words for the card when the DNA name is not a face we can burn in. */
  fontNote?: string;
}

export interface EditCutOutcome {
  status: 'completed' | 'failed';
  editId: string;
  approvalId?: string;
  /** Playable URL of the cut file (R2 when storage is available). */
  videoUrl: string;
  /** Permanent, ownership-scoped download path (/api/studio/download/:id). */
  downloadUrl: string;
  /** The untouched original, published to R2 on the first pass. */
  originalUrl: string;
  pass: number;
  cutsApplied: number;
  originalDurationSeconds: number;
  deliveredDurationSeconds: number;
  removedSeconds: number;
  cuts: EditDecision[];
  /** The air the client asked to keep, when they asked for it. */
  airKept?: AirKeptKey | null;
  /** Captions, burnt in after the cut. */
  captions: CaptionsOnRecord;
  error?: string;
  /** WHICH cause it was, machine-readable, so the record names it. */
  failure?: EditFailure;
  /**
   * ONE turn for the client's chat instead of a bare red line: a question she can
   * actually answer. Never a question about something this pipeline cannot do.
   */
  chat?: EditChatTurn;
}

/** Every way an edit can fail, named. */
export type EditFailureCause = CleanupFailureReason | 'no_input' | 'not_found' | 'original_unreachable';

export interface EditFailure {
  cause: EditFailureCause;
  /** The raw detail: provider status and body, ffmpeg message, missing path. */
  detail: string;
  /** Plain words for the client's record. */
  message: string;
}

/** One turn the client's chat receives when an edit fails. */
export interface EditChatTurn {
  role: 'assistant';
  content: string;
  options?: string[];
}

export interface PriorEdit {
  pass: number;
  originalUrl: string;
  originalR2Key?: string;
}

export interface EditRecord {
  userId: string;
  creationId: string;
  approvalId: string;
  title: string;
  videoUrl: string;
  downloadUrl: string;
  originalUrl: string;
  originalR2Key?: string;
  outputR2Key?: string;
  outputSha256: string;
  originalSha256: string;
  pass: number;
  cutsApplied: number;
  cuts: EditDecision[];
  originalDurationSeconds: number;
  deliveredDurationSeconds: number;
  removedSeconds: number;
  pauseThresholdSeconds: number;
  /** The air the client asked to keep, when they asked for it. */
  airKept?: AirKeptKey | null;
  captions: CaptionsOnRecord;
}

export interface FailedEditRecord {
  userId: string;
  editId: string;
  videoPath: string;
  failure: EditFailure;
  captionsEnabled: boolean;
}

/** Everything this service touches outside its own process, swappable for tests. */
export interface EditCutDeps {
  findPriorEdit(userId: string, outputSha256: string): Promise<PriorEdit | null>;
  recordEdit(record: EditRecord): Promise<{ creationId: string; approvalId: string }>;
  storage: {
    isAvailable: boolean;
    uploadLocalFile(
      localPath: string,
      userId: string,
      prefix: string,
      mimeType?: string,
    ): Promise<{ url: string; r2Key?: string }>;
    downloadBuffer(key: string): Promise<Buffer | null>;
  };
  cleanup: {
    processVideo(
      videoPath: string,
      userId?: string,
      options?: { pauseThresholdSeconds?: number },
    ): Promise<{
      success: boolean;
      outputPath?: string;
      r2Key?: string;
      r2Url?: string;
      editsApplied: number;
      cuts: EditDecision[];
      error?: string;
      failureReason?: CleanupFailureReason;
      failureDetail?: string;
    }>;
  };
  /** File a failed attempt so the record names its cause (never a silent 500). */
  recordFailure(record: FailedEditRecord): Promise<void>;
  duration(videoPath: string): Promise<number>;
  /**
   * CAPTIONS — their own step, run on the CUT file so the word timings match
   * the picture that ships. Injected so the suite never calls Whisper.
   */
  captions(
    cutPath: string,
    picks: CaptionPicks | null | undefined,
    options?: CaptionStepOptions,
  ): Promise<CaptionStepResult>;
}

// ─── Default (production) implementations ───────────────────────────────────

/**
 * Find the edit that produced this exact file. The client re-uploads what we
 * gave them, so the bytes still hash to the hash we recorded — that is how a
 * second pass knows to work from the stored original instead of re-cutting an
 * already-cut file (which would re-encode twice and never get tighter).
 */
async function defaultFindPriorEdit(userId: string, outputSha256: string): Promise<PriorEdit | null> {
  if (!outputSha256) return null;
  const rows = await db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.userId, userId), eq(schema.approvals.type, 'edit')))
    .orderBy(desc(schema.approvals.createdAt))
    .limit(25);

  for (const row of rows) {
    const payload: any = row.payload || {};
    if (payload.outputSha256 !== outputSha256) continue;
    if (!payload.originalUrl) continue;
    return {
      pass: Number(payload.pass) || 1,
      originalUrl: String(payload.originalUrl),
      originalR2Key: typeof payload.originalR2Key === 'string' ? payload.originalR2Key : undefined,
    };
  }
  return null;
}

/**
 * File the cut. TWO rows, because the product reads both:
 *  - a `creations` row is what `/api/studio/download/:id` streams from (the
 *    permanent download), and
 *  - an `edit` approval is what the Operations Edit box renders as a card.
 */
async function defaultRecordEdit(record: EditRecord): Promise<{ creationId: string; approvalId: string }> {
  await db
    .insert(schema.creations)
    .values({
      id: record.creationId,
      userId: record.userId,
      type: 'edited_video',
      title: record.title,
      status: 'completed',
      fileUrl: record.videoUrl,
      metadata: {
        ...(record.outputR2Key ? { r2Key: record.outputR2Key } : {}),
        originalUrl: record.originalUrl,
        ...(record.originalR2Key ? { originalR2Key: record.originalR2Key } : {}),
        outputSha256: record.outputSha256,
        originalSha256: record.originalSha256,
        pass: record.pass,
        cutsApplied: record.cutsApplied,
        removedSeconds: record.removedSeconds,
        pauseThresholdSeconds: record.pauseThresholdSeconds,
        ...(record.airKept ? { airKept: record.airKept } : {}),
        captions: record.captions,
      },
    })
    .onConflictDoNothing();

  await db
    .insert(schema.approvals)
    .values({
      id: record.approvalId,
      userId: record.userId,
      type: 'edit',
      status: 'pending',
      payload: {
        assetId: record.creationId,
        title: record.title,
        videoUrl: record.videoUrl,
        downloadUrl: record.downloadUrl,
        originalUrl: record.originalUrl,
        originalR2Key: record.originalR2Key,
        outputSha256: record.outputSha256,
        pass: record.pass,
        cleanupEdits: record.cutsApplied,
        cutsApplied: record.cutsApplied,
        removedSeconds: record.removedSeconds,
        originalDurationSeconds: record.originalDurationSeconds,
        deliveredDurationSeconds: record.deliveredDurationSeconds,
        pauseThresholdSeconds: record.pauseThresholdSeconds,
        ...(record.airKept ? { airKept: record.airKept } : {}),
        // The label may say "Cuts, Captions" only when the captions are really
        // in the picture — this field is what the card reads.
        captions: record.captions,
        captionsApplied: record.captions.applied,
        cuts: record.cuts.slice(0, 25).map((c) => ({
          start: Number(c.cutStart.toFixed(2)),
          end: Number(c.cutEnd.toFixed(2)),
          reason: c.reason,
        })),
        status: 'pending',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();

  return { creationId: record.creationId, approvalId: record.approvalId };
}

/**
 * File a FAILED edit. Without this a failure left no row anywhere, so "it did not
 * work" was the whole of what the product could ever say about it.
 */
async function defaultRecordFailure(record: FailedEditRecord): Promise<void> {
  await db
    .insert(schema.creations)
    .values({
      id: record.editId,
      userId: record.userId,
      type: 'edited_video',
      title: `Edit failed — ${record.failure.message}`,
      status: 'failed',
      fileUrl: '',
      metadata: {
        failure: {
          cause: record.failure.cause,
          detail: record.failure.detail,
          message: record.failure.message,
        },
        videoPath: record.videoPath,
        captionsEnabled: record.captionsEnabled,
      },
    })
    .onConflictDoNothing();
  console.error(
    `[EditCut] Recorded failure ${record.editId} — ${record.failure.cause}: ${record.failure.detail}`,
  );
}

export const defaultEditCutDeps: EditCutDeps = {
  findPriorEdit: defaultFindPriorEdit,
  recordEdit: defaultRecordEdit,
  recordFailure: defaultRecordFailure,
  storage: r2Storage,
  cleanup: speechCleanupService,
  duration: (videoPath: string) => audioAnalyzer.getDuration(videoPath),
  captions: (cutPath: string, picks: CaptionPicks | null | undefined, options?: CaptionStepOptions) =>
    applyCaptionsToCut(cutPath, picks, {}, options),
};

// ─── Helpers ────────────────────────────────────────────────────────────────

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Bring the uploaded file to local disk inside `workDir` — ALWAYS a copy, so the
 * client's original file is never read-write by this pipeline.
 */
async function materialiseInput(videoPath: string, workDir: string): Promise<string> {
  const dest = path.join(workDir, 'input.mp4');
  if (isHttpUrl(videoPath)) {
    const response = await axios.get(videoPath, { responseType: 'arraybuffer', timeout: 120_000 });
    fs.writeFileSync(dest, Buffer.from(response.data));
    return dest;
  }
  if (!fs.existsSync(videoPath)) {
    throw new Error(`Uploaded video not found: ${videoPath}`);
  }
  fs.copyFileSync(videoPath, dest);
  return dest;
}

/** Fetch the stored original back from R2 (the source of a further pass). */
async function fetchStoredOriginal(prior: PriorEdit, workDir: string, storage: EditCutDeps['storage']): Promise<string> {
  const dest = path.join(workDir, 'original.mp4');
  if (prior.originalR2Key) {
    const buffer = await storage.downloadBuffer(prior.originalR2Key);
    if (buffer && buffer.length > 0) {
      fs.writeFileSync(dest, buffer);
      return dest;
    }
  }
  if (isHttpUrl(prior.originalUrl)) {
    const response = await axios.get(prior.originalUrl, { responseType: 'arraybuffer', timeout: 120_000 });
    fs.writeFileSync(dest, Buffer.from(response.data));
    return dest;
  }
  if (fs.existsSync(prior.originalUrl)) {
    fs.copyFileSync(prior.originalUrl, dest);
    return dest;
  }
  throw new Error('Stored original is no longer reachable');
}

// ─── Failure words ──────────────────────────────────────────────────────────

/**
 * The causes split in two, and the split matters:
 *
 *  - a cause the CLIENT can answer (no sound, no talking, a clip that will not
 *    read) becomes the question she is asked, in plain words, in her chat;
 *  - a cause that is OURS (no key, the service refused, the service was
 *    unreachable) is never dressed up as her problem. She is told it is on our
 *    side, told nothing she did caused it, and asked the one thing she can
 *    answer: shall we try again.
 */
export function defaultFailureMessage(cause: EditFailureCause): string {
  switch (cause) {
    case 'no_audio_stream':
      return 'that clip has no sound track';
    case 'empty_transcript':
      return 'no talking was heard in that clip';
    case 'extraction_failed':
    case 'audio_missing':
      return 'the sound could not be read out of that clip';
    case 'file_missing':
    case 'not_found':
      return 'the uploaded clip could not be found on the server';
    case 'key_missing':
      return 'this server cannot read speech yet (no transcription key)';
    case 'provider_rejected':
      return 'the speech reader refused the request';
    case 'unreachable':
      return 'the speech reader could not be reached';
    case 'apply_failed':
      return 'the cuts could not be written to the file';
    case 'original_unreachable':
      return 'your original clip is no longer reachable';
    case 'no_input':
      return 'no clip reached the editor';
    default:
      return 'the edit failed for an unnamed reason';
  }
}

/** The client's own sentence — the cause in plain words, no jargon, no charge. */
export function plainWordsFor(cause: EditFailureCause | undefined, serviceError: string): string {
  const label = cause && cause !== 'unknown' ? defaultFailureMessage(cause) : serviceError;
  return label;
}

/** True when the client can actually do something about this cause. */
function clientCanAnswer(cause: EditFailureCause): boolean {
  return (
    cause === 'no_audio_stream' ||
    cause === 'empty_transcript' ||
    cause === 'extraction_failed' ||
    cause === 'audio_missing' ||
    cause === 'not_found'
  );
}

/**
 * ONE turn for the chat. A question is a promise: the client is only asked
 * something this pipeline can act on, and every option is an answer that
 * changes what happens next.
 */
export function chatForFailure(failure: EditFailure): EditChatTurn {
  if (failure.cause === 'no_audio_stream' || failure.cause === 'empty_transcript') {
    return {
      role: 'assistant',
      content: "I couldn't hear any talking in that clip — is it muted, or is the speech under music?",
      options: ["It's muted", 'The talking is under music', 'It does have talking'],
    };
  }
  if (failure.cause === 'extraction_failed' || failure.cause === 'audio_missing') {
    return {
      role: 'assistant',
      content: "The sound wouldn't come out of that clip when I read it — can you send it again, or as an MP4?",
      options: ["I'll send it again", "It's an MP4"],
    };
  }
  if (failure.cause === 'not_found' || failure.cause === 'file_missing' || failure.cause === 'original_unreachable') {
    return {
      role: 'assistant',
      content: "I couldn't reach the clip you uploaded — can you send it again?",
      options: ["I'll send it again"],
    };
  }
  if (clientCanAnswer(failure.cause)) {
    return {
      role: 'assistant',
      content: 'That clip would not read — can you send it again?',
      options: ["I'll send it again"],
    };
  }
  // Ours, not hers.
  return {
    role: 'assistant',
    content:
      "I couldn't read the sound in that clip, and that's on my side, not your video. Nothing you did caused it and nothing was used up. Shall I try it again?",
    options: ['Try it again', 'Not now'],
  };
}

// ─── The job ────────────────────────────────────────────────────────────────

/**
 * Cut an uploaded video down: fillers out, dead air out, 0.5s of air kept in
 * front of the next word spoken. Files the result in the Operations Edit box and
 * returns its permanent download link.
 */
export async function runEditCut(
  request: EditCutRequest,
  deps: Partial<EditCutDeps> = {},
): Promise<EditCutOutcome> {
  const d: EditCutDeps = { ...defaultEditCutDeps, ...deps };
  const editId = uuidv4();
  const approvalId = uuidv4();
  const downloadUrl = `/api/studio/download/${editId}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `edit-cut-${editId.slice(0, 8)}-`));
  // Declared out here so the cleanup in `finally` can see them.
  let captionedPath: string | undefined;
  let outputPublished = false;

  const buildFailure = (failure: EditFailure): EditCutOutcome => ({
    status: 'failed',
    editId,
    videoUrl: '',
    downloadUrl,
    originalUrl: '',
    pass: 1,
    cutsApplied: 0,
    originalDurationSeconds: 0,
    deliveredDurationSeconds: 0,
    removedSeconds: 0,
    cuts: [],
    captions: {
      applied: false,
      enabled: request.captionsEnabled !== false,
      font: DEFAULT_CAPTION_STYLE.font,
      fontLabel: '',
      colour: DEFAULT_CAPTION_STYLE.colour,
      colourLabel: '',
      colourHex: '',
      size: DEFAULT_CAPTION_STYLE.size,
      sizeLabel: '',
      placement: DEFAULT_CAPTION_STYLE.placement,
      placementLabel: '',
      cues: 0,
      words: 0,
    },
    error: failure.message,
    failure,
    chat: chatForFailure(failure),
  });

  /**
   * Fail LOUDLY: the cause and its raw detail go to the log and to the record,
   * and the client's chat gets one turn she can answer. Nothing is spent on a
   * failure and the record says so in plain words.
   */
  const fail = async (
    cause: EditFailureCause,
    detail: string,
    message?: string,
  ): Promise<EditCutOutcome> => {
    const failure: EditFailure = { cause, detail, message: message || defaultFailureMessage(cause) };
    console.error(`[EditCut] Failed — ${cause}: ${detail}`);
    const outcome = buildFailure(failure);
    try {
      await d.recordFailure({
        userId: request.userId,
        editId,
        videoPath: request.videoPath,
        failure,
        captionsEnabled: request.captionsEnabled !== false,
      });
    } catch (recordErr: any) {
      console.error(`[EditCut] Could not record the failure: ${recordErr?.message || recordErr}`);
    }
    return outcome;
  };

  try {
    if (!request.videoPath) {
      return fail('no_input', 'The request carried no video path', 'No clip reached me — upload it again and I will cut it.');
    }

    let inputLocal: string;
    try {
      inputLocal = await materialiseInput(request.videoPath, workDir);
    } catch (err: any) {
      return fail('not_found', String(err?.message || err));
    }
    const inputSha256 = sha256File(inputLocal);

    // A file we produced comes back with our hash on it: cut again FROM THE
    // STORED ORIGINAL, one threshold tighter, so passes never compound.
    const prior = await d.findPriorEdit(request.userId, inputSha256);
    const pass = prior ? prior.pass + 1 : 1;
    // HER PICK OUTRANKS THE PASS DEFAULT: if she asked to keep her pauses (or to
    // cut tighter) that is the threshold, whether or not this is a second pass.
    const airKept: AirKeptKey | null =
      request.airKept && AIR_KEPT_PAUSE_THRESHOLDS[request.airKept] ? request.airKept : null;
    const pauseThresholdSeconds = airKept
      ? AIR_KEPT_PAUSE_THRESHOLDS[airKept]
      : prior
        ? FURTHER_PASS_PAUSE_THRESHOLD_SECONDS
        : PAUSE_TRIM_THRESHOLD_SECONDS;
    if (airKept) {
      console.log(`[EditCut] Air kept: ${airKept} — ${AIR_KEPT_WORDS[airKept]} (${pauseThresholdSeconds}s threshold)`);
    }

    let sourceLocal = inputLocal;
    let originalUrl = '';
    let originalR2Key: string | undefined;

    if (prior) {
      try {
        sourceLocal = await fetchStoredOriginal(prior, workDir, d.storage);
      } catch (err: any) {
        return fail('original_unreachable', String(err?.message || err));
      }
      originalUrl = prior.originalUrl;
      originalR2Key = prior.originalR2Key;
      console.log(`[EditCut] Pass ${pass} — re-cutting from the stored original (${pauseThresholdSeconds}s pause threshold)`);
    } else if (d.storage.isAvailable) {
      // Keep the client's own file, untouched, at a durable address.
      const uploadCopy = path.join(workDir, 'original-upload.mp4');
      fs.copyFileSync(inputLocal, uploadCopy);
      const stored = await d.storage.uploadLocalFile(uploadCopy, request.userId, 'edit/originals', 'video/mp4');
      originalUrl = stored.url;
      originalR2Key = stored.r2Key;
    } else {
      originalUrl = request.videoPath;
    }

    // The hash of the ORIGINAL (on a further pass this is the stored original we
    // fetched, not the already-cut file the client handed back).
    const originalSha256 = sha256File(sourceLocal);

    const cleaned = await d.cleanup.processVideo(sourceLocal, request.userId, { pauseThresholdSeconds });
    if (!cleaned.success || !cleaned.outputPath || !fs.existsSync(cleaned.outputPath)) {
      // The cleanup service names its own cause; carry it, never flatten it.
      return fail(
        cleaned.failureReason || 'unknown',
        cleaned.failureDetail || cleaned.error || 'The cut produced no file',
        cleaned.error ? plainWordsFor(cleaned.failureReason, cleaned.error) : undefined,
      );
    }

    // ── CAPTIONS — their own step, on the CUT file ──────────────────────────
    // The cut has already removed words, so the timings must come from the file
    // that ships, never from the upload. If nothing can be captioned the cut
    // still ships — uncaptioned, with the reason on the record, never a label
    // promising captions over a video with none.
    //
    // The FONT default comes from the client's brand DNA when the DNA holds a
    // name and the client has not picked a face themselves. The DNA name is
    // resolved to a KEY from the caption allowlist; when it is not a face we can
    // burn into a video the closest one is used and the card says so.
    const dnaFont = resolveDnaCaptionFont(request.dnaFontName);
    const clientPickedFont =
      request.captionStyle && typeof request.captionStyle === 'object'
        ? (request.captionStyle.font ?? request.captionStyle.fontFamily)
        : undefined;
    const withPlacement: CaptionPicks | null | undefined =
      request.captionPlacement !== undefined && request.captionPlacement !== null
        ? { ...(request.captionStyle || {}), placement: request.captionPlacement }
        : request.captionStyle;
    const captionPicks: CaptionPicks | null | undefined =
      dnaFont && !clientPickedFont
        ? { ...(withPlacement || {}), font: dnaFont.key }
        : withPlacement;
    const captionsEnabled = request.captionsEnabled !== false;

    if (dnaFont) {
      console.log(
        `[EditCut] Caption font default from DNA: "${dnaFont.requested}" → ${dnaFont.family}${dnaFont.exact ? ' (exact)' : ' (closest available)'}`,
      );
    }
    console.log(
      `[EditCut] Captions ${captionsEnabled ? 'on' : 'off'}${
        captionsEnabled ? `, placement sent: ${String(request.captionPlacement ?? captionPicks?.placement ?? 'none')}` : ''
      }`,
    );

    const captionStep = await d.captions(cleaned.outputPath, captionPicks, { captionsEnabled });
    const shippedPath = captionStep.applied ? captionStep.filePath : cleaned.outputPath;
    captionedPath = captionStep.applied && captionStep.filePath !== cleaned.outputPath
      ? captionStep.filePath
      : undefined;

    // A placement that is not one of the three we offer is not a placement: the
    // words go to the bottom AND the record says which value it received, so the
    // log never shows a silent default.
    const rejectedPlacement = captionStep.rejected.find((r) => r.startsWith('placement:'));
    const placementNote = rejectedPlacement
      ? `"${rejectedPlacement.slice('placement:'.length)}" is not a caption position we offer, so these captions sit at the bottom.`
      : undefined;

    const captions: CaptionsOnRecord = {
      applied: captionStep.applied,
      enabled: captionStep.enabled !== false,
      font: captionStep.style.font.key,
      fontLabel: captionStep.style.font.label,
      colour: captionStep.style.colour.key,
      colourLabel: captionStep.style.colour.label,
      colourHex: captionStep.style.colour.hex,
      size: captionStep.style.size.key,
      sizeLabel: captionStep.style.size.label,
      placement: captionStep.style.placement.key,
      placementLabel: captionStep.style.placement.label,
      cues: captionStep.cues.length,
      words: captionStep.wordCount,
      // Only when the DNA actually chose the face that was drawn: a note about a
      // substitution the client overrode would be noise, and a note when nothing
      // was substituted would be a false alarm.
      ...(dnaFont && !clientPickedFont
        ? { dnaFont: dnaFont.requested, ...(dnaFont.exact ? {} : { fontNote: dnaFont.note }) }
        : {}),
      ...(placementNote ? { placementNote } : {}),
      ...(captionStep.applied
        ? {}
        : {
            note:
              captionStep.enabled === false
                ? CAPTIONS_OFF_REASON
                : captionStep.reason || 'Captions could not be added to this clip.',
          }),
    };

    if (captionStep.applied) {
      console.log(
        `[EditCut] Captions burnt in — ${captions.cues} cues, ${captions.fontLabel}/${captions.colourLabel}/${captions.sizeLabel}, ${captions.placement} placement`,
      );
    } else {
      console.warn(`[EditCut] Captions not applied: ${captionStep.error || captionStep.reason}`);
    }
    if (placementNote) console.warn(`[EditCut] ${placementNote}`);

    // Publish the cut so the client can download it after this container is gone.
    // (`processVideo` normally uploads already; this covers the path where it did
    // not, so the card never carries a container path that dies at a deploy.)
    // Publish the file that SHIPS. When captions were drawn in, the object the
    // cleanup uploaded is the uncaptioned cut — using it would publish a video
    // with no captions while the record says there are some.
    let outputR2Key = captionStep.applied ? undefined : cleaned.r2Key;
    let outputR2Url = captionStep.applied ? undefined : cleaned.r2Url;
    if (!outputR2Key && d.storage.isAvailable) {
      const publishCopy = path.join(workDir, 'cut-upload.mp4');
      fs.copyFileSync(shippedPath, publishCopy);
      const stored = await d.storage.uploadLocalFile(publishCopy, request.userId, 'edit/cuts', 'video/mp4');
      outputR2Key = stored.r2Key;
      outputR2Url = stored.url;
    }
    outputPublished = !!outputR2Url;

    const outputSha256 = sha256File(shippedPath);
    const originalDurationSeconds = await d.duration(sourceLocal);
    const deliveredDurationSeconds = await d.duration(shippedPath);
    const cutsApplied = cleaned.editsApplied;
    const removedSeconds = Math.max(0, Number((originalDurationSeconds - deliveredDurationSeconds).toFixed(2)));
    const videoUrl = outputR2Url || shippedPath;

    const title = pass > 1
      ? `Cut tighter — pass ${pass}, ${cutsApplied} cut${cutsApplied === 1 ? '' : 's'}${captions.applied ? ', captions' : ''}`
      : `Cut — ${cutsApplied} cut${cutsApplied === 1 ? '' : 's'}, ${removedSeconds.toFixed(1)}s tighter${captions.applied ? ', captions' : ''}`;

    await d.recordEdit({
      userId: request.userId,
      creationId: editId,
      approvalId,
      title,
      videoUrl,
      downloadUrl,
      originalUrl,
      originalR2Key,
      outputR2Key,
      outputSha256,
      originalSha256,
      pass,
      cutsApplied,
      cuts: cleaned.cuts,
      originalDurationSeconds,
      deliveredDurationSeconds,
      removedSeconds,
      pauseThresholdSeconds,
      airKept,
      captions,
    });

    console.log(
      `[EditCut] Done — pass ${pass}, ${cutsApplied} cuts, ${originalDurationSeconds.toFixed(1)}s → ${deliveredDurationSeconds.toFixed(1)}s`
        + `${captions.applied ? `, ${captions.cues} caption cues` : ', no captions'}`,
    );

    return {
      status: 'completed',
      editId,
      approvalId,
      videoUrl,
      downloadUrl,
      originalUrl,
      pass,
      cutsApplied,
      originalDurationSeconds,
      deliveredDurationSeconds,
      removedSeconds,
      cuts: cleaned.cuts,
      airKept,
      captions,
    };
  } catch (err: any) {
    return fail('unknown', String(err?.stack || err?.message || err));
  } finally {
    // The captioned file is an intermediate once it is published; if storage was
    // not available it IS the deliverable, so it stays.
    try {
      if (captionedPath && outputPublished) fs.rmSync(captionedPath, { force: true });
    } catch {}
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

/** The half second of air the cut always leaves before speech resumes. */
export const AIR_KEPT_SECONDS = AIR_BEFORE_SPEECH_SECONDS;

export const editCutService = { runEditCut };
