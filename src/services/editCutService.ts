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
}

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
  /** Captions, burnt in after the cut. */
  captions: CaptionsOnRecord;
  error?: string;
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
  captions: CaptionsOnRecord;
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
    }>;
  };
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

export const defaultEditCutDeps: EditCutDeps = {
  findPriorEdit: defaultFindPriorEdit,
  recordEdit: defaultRecordEdit,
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

  const failure = (error: string): EditCutOutcome => ({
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
    error,
  });

  try {
    if (!request.videoPath) return failure('No video supplied');

    const inputLocal = await materialiseInput(request.videoPath, workDir);
    const inputSha256 = sha256File(inputLocal);

    // A file we produced comes back with our hash on it: cut again FROM THE
    // STORED ORIGINAL, one threshold tighter, so passes never compound.
    const prior = await d.findPriorEdit(request.userId, inputSha256);
    const pass = prior ? prior.pass + 1 : 1;
    const pauseThresholdSeconds = prior ? FURTHER_PASS_PAUSE_THRESHOLD_SECONDS : PAUSE_TRIM_THRESHOLD_SECONDS;

    let sourceLocal = inputLocal;
    let originalUrl = '';
    let originalR2Key: string | undefined;

    if (prior) {
      sourceLocal = await fetchStoredOriginal(prior, workDir, d.storage);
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
      return failure(cleaned.error || 'The cut could not be applied to this file');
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
      captions,
    };
  } catch (err: any) {
    console.error('[EditCut] Failed:', err?.message || err);
    return failure(err?.message || 'The edit failed');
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
