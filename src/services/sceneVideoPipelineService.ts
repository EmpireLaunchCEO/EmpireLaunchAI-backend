import { v4 as uuidv4 } from 'uuid';
import fs from 'fs';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import ffmpeg from 'fluent-ffmpeg';
import { eq, asc, and, desc, inArray, or } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { soraVideoService, snapSora16or20, SORA_SCENE_SIZE, soraCallBudget } from './soraVideoService.js';
import { buildBriefOverlaySpec, buildDictationSection, extractClientIdentity, extractRequestedVisuals, userConversationText } from './requestedVisuals.js';
import { applyFlashTimingToOverlaySpec, buildBulletOverlayLines, distributeBulletPanels, enforcePlannerFidelity, grammarizeYouBenefitSplice, mergePerSceneBullets, resolveEndFlashTiming, sanitizePlanComponentSplices } from './plannerFidelity.js';
// HER COPY IS SPOKEN IN WHOLE SENTENCES (owner, Dec 11 — run e23c62c9): the inventory
// cut her sentences in half at commas and at 100 characters, and the planner spoke the
// halves as whole lines. See clientCopySentences.ts.
import { enforceWholeClientSentences, extractClientCopySentences, isClientAnswerInstruction, isFormatAskText, isFragmentOfClientSentence, narrationIsWholeSentences, narrationSpeaksSentence, sentenceKey, splitClientSentences, stripWeldPrefix } from './clientCopySentences.js';
import { condenseScriptToFit, condensedToFitNotice } from './condenseToFit.js';
// HER CHAT INSTRUCTION TO REORDER SCENES IS HONOURED (owner, Dec 21 — live 15s plan):
// "Switch scene 2 and 3" came back unswitched and was listed under "lines that won't
// fit". See sceneReorderInstruction.ts.
import { applySceneReorderInstructions, collectSceneReorderInstructions, isSceneReorderInstruction, sceneNumberRemap } from './sceneReorderInstruction.js';
// HER OBVIOUS TYPOS ARE FIXED, AND SHE IS SHOWN THE FIX (owner decision, Dec 11 —
// roadmap 108): the brief is corrected before the planner, so the corrected words are the
// words previewed, spoken and captioned. See clientTypoPass.ts.
import { correctClientTypos, correctClientTyposInTurns, dedupeTypoFixes, typoFixesNotice } from './clientTypoPass.js';
import {
  veoVideoService,
  VEO_PROVIDER_TAG,
  VEO_CALL_SECONDS,
  VEO_MOTION_BUDGET_SECONDS,
  VEO_MOTION_PLAN_CEILING_SECONDS,
  VEO_MAX_MOTION_WINDOWS,
  nearestLegalVeoSeconds,
  planVeoClipDurations,
  planVeoTargetSumDurations,
  VEO_FACELESS_MOTION_CALLS,
  veoFacelessMotionBudgetSeconds,
  VEO_WINDOW_MAX_STRETCH_RATIO,
  veoCostUsd,
} from './veoVideoService.js';
import { planMatchCutCuts, JOIN_GOOD_PSNR, JOIN_VISIBLE_PSNR, assertClipPicture, type MatchCutReport } from './sceneJoinService.js';
import { renderingEngine, type SourceImageOutcome } from './renderingEngine.js';
import { aiRouter } from './aiRouter.js';
import { r2Storage } from './r2StorageService.js';
import { refreshR2Url } from './approvalPayloadRefresh.js';
import { generateVideoExportVariants, VIDEO_EXPORT_VARIANTS } from './videoExportVariants.js';
import { isCatalogueVoice, resolveVoice, resolveDeliveryTone, ttsToneInstruction, type GptAudioVoice } from './voiceOptions.js';
import { isSceneAllowedForUser, sceneParkedForRequest, SceneUnavailableError } from './sceneAccess.js';
import { ttsReadAloudInstruction } from './creativeTransformation.js';
import { extractCreativeEssence, isInternalBriefEcho, isInternalTalkPoint, isChatResidueText, buildTransformationPlannerRule, capNarrationForScene, stripInstructionResidue, finishedEssenceBrief, finishedEssenceSentences, containsLinkInBio, stripLinkInBioPhrases } from './creativeTransformation.js';
// PLANNER OUTCOME (owner Nov 2): a bypassed planner must never look like a planned
// video. These helpers classify what the planning call actually returned, record it
// on the project, and produce the client-facing failure copy.
import { PlanningFailedError, applyTemplateFill, classifyPlannerOutcome, describeNonPlanResponse, planPayloadFromDecision, plannerFailureNotice, runPlanningAttempts, suppliedScriptPlannerOutcome, usableSceneCount, type PlannerOutcome } from './plannerOutcome.js';
import { normalizeAssemblyOverlays, applyAssemblyOverlays, resolveSceneVideoStarts, probeClipSeconds } from './assemblyOverlays.js';
// HER PHOTO, MEASURED IN THE DELIVERED FRAMES (roadmap 78): the only place the
// pipeline looks at PIXELS to answer "is the photo she uploaded actually in this
// video?" — and repairs it into the frames when the answer is no.
import { ensurePhotoInDeliveredFrames, type PhotoInFramesResult, type PhotoWindow } from './photoInFrames.js';
import { mediaToolTimeoutMs, isMediaToolTimeout, mediaToolTimeoutError, mediaToolFailure } from './mediaToolDeadline.js';
// COST PRE-FLIGHT (owner, 23 Nov): every free check that can refuse a video runs
// BEFORE the planner's first paid call, so a brief that could never be rendered
// fails with its own reason at $0. The paid-call gate is the ONE choke point every
// planner / image / audio / Veo call goes through, so "no further paid call after
// the first paid failure" holds even with scenes in flight in parallel.
import { COST_PREFLIGHT_FAILED_CODE, photoFileName, runCostPreflight, type CostPreflightResult } from './costPreflight.js';
// A REFUSAL IS A CONVERSATION (owner, 23 Nov): the ONE place a refusal becomes a chat
// turn, and the ONE place a chat becomes the planner's input. See videoChatTurns.ts.
import { applyAnswerToSelections, assembleVideoChat, buildPlannerConversationSection, buildRefusalAsk, chatMetadata, componentRefusalAsk, storedChatFromMetadata, type StoredVideoChat, type VideoChatTurn, type VideoSelections } from './videoChatTurns.js';
// ONE RETRY, THEN ONE SPECIFIC QUESTION: the shared ladder the repair pass walks.
import { retryThenAsk } from './retryThenAsk.js';
// THE WORDS BEFORE THE MONEY (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md): the Faceless
// launch is split into a $0 plan the client reads and a render of that exact plan.
// The preview is read off the rows the worker will read, and the approval is a
// fingerprint of them, so "renders the approved plan" is a comparison, not a promise.
import { approvedPlanDiffers, buildScriptPreview, planHash, plannedLookFromScenes, scriptLinesFromScenes, type EndFlashSpec, type PlannedLine, type ScriptPreview } from './scriptPreview.js';
// ONE OR TWO PEOPLE, THE SAME PEOPLE, IN EVERY SCENE (owner, Nov 30 2026): the plan
// names the cast and the room, the anchor scene's still is rendered FIRST, and that
// picture — not a sentence — is what every other scene's image call and the Veo call
// are handed. Words cannot carry a face. See sceneCast.ts.
import { buildPlannerCastSection, castPromptClause, parseCastPlan, parseStoredCast, planNamesAPerson, resolveCastForPlan, type CastRender, type SceneCast } from './sceneCast.js';
import { buildPlannerLookSection, resolvePlannedLook, type PlannedLook } from './sceneLook.js';
import { ttsSpokenForm } from './ttsSpokenForm.js';
// FACELESS CAPTIONS (owner, Dec 21): her captions placement, read off her own chat
// answer, stored on the plan, shown in the preview, and burned into the delivered
// file through the same ASS + libass path EDIT captions use.
import { buildFacelessCaptionCues, burnFacelessCaptions, captionsPlacementFromConversation, captionsPlacementLabel, deliveredFlashWindow, normalizeCaptionsRecord } from './facelessCaptionsService.js';
import {
  SINGLE_FRAME_CLAUSE,
  SINGLE_SHOT_CLAUSE,
  applySingleFramePlan,
  buildPlannerSingleFrameSection,
  collapseToSingleMoment,
  extractVisualMedium,
  inspectStillFrame,
  singleFrameClientMessage,
  styleVerdict,
  type StillFrameReport,
  type VisualMedium,
} from './sceneSingleFrame.js';
import { beginRenderRun, clearPaidFailure, endRenderRun, notePaidFailure, paidCall, paidCallAllowed, paidFailureFor, PaidCallBlockedError } from './paidCallGate.js';
import { usageService } from './usageService.js';
// THE RENDER CHECKER STOPS A FLAGGED VIDEO — AND REPAIRS IT FIRST (owner, Nov 30).
// A flag is not a note in a report: each one gets its cheapest repair, the repaired
// file is RE-PROBED, and it ships only when the flag is gone. A flag that survives
// means no delivery, no quota spent, and one question in her chat.
import { runRenderQcGate, qcDeliveryDecision, type QcGateResult } from './renderQcGate.js';
/**
 * The narration options a scene's audio call carries. `voiceId` is the client's
 * PICKED voice (owner, 23 Nov): when present it wins over gender+tone, so the
 * voice she heard in the picker is the voice in the finished video. Absent =
 * today's gender+tone behaviour, unchanged for every existing caller.
 */
export interface SceneAudioVoiceOpts {
  allowPlanSpeak?: boolean;
  allowLinkInBio?: boolean;
  brisk?: boolean;
  mood?: string;
  voiceId?: GptAudioVoice;
}
export interface ConversationTurn { role: 'user' | 'assistant'; content: string }
export interface SceneScript { sceneNumber: number; duration: number; visualType: 'motion'|'still'; narration: string; visualPrompt: string; /** 0-based index of the paired soraContent block for this motion scene (single ONE-call block (owner Sep 14; multi-block tolerated for legacy); undefined for still scenes. */ soraBlock?: number; /** AVATAR-VOICE RULE v3 (owner Sep 9): 'avatar-dialogue' = ONLY voice is the talking avatar's own first-person dialogue (lips moving on camera); 'narrator' = voiceover narration allowed (static avatar or no avatar). Never both in one scene; a video may mix across scenes. */ narrationRole?: 'avatar-dialogue' | 'narrator'; /** Set when this scene's still could NOT be rendered: a scene with no picture can never host the paid take, so the election skips it. */ stillFailed?: boolean; }
/** SORA SPAN (owner directive, live re-test; 16s cap + important-seconds Sep 14): ONE
 *  Sora take (16s tier, $1.60) shared by EVERY contiguous scene of a soraBlock. The
 *  single take is sliced contiguously into per-scene IMPORTANT-SECONDS windows
 *  (planMotionWindows) — scene N renders its [motionStartSeconds, +motionSeconds)
 *  window — so 3 scenes at ~5s each show one continuous 15s shot (t[0..5] / t[5..10] /
 *  t[10..15]) inside ONE 16s call instead of three full-scene lengths (3×6s=18s pushed
 *  the bill to the '20' tier — the owner's $2.00 case). Persisted in project metadata
 *  (`spans`) as the auditable plan + cost record. */
export interface SoraSpan {
  /** 0-based index of the shared soraContent block this span maps to (ONE Sora call). */
  soraBlock: number;
  /** Contiguous scene numbers (plan order == final timeline order). */
  sceneNumbers: number[];
  /** Σ of the span's motion windows — never exceeds one 16s take (SPAN_TAKE_SECONDS). */
  totalSeconds: number;
  /** IMPORTANT-SECONDS windows (owner Sep 14): per-scene [motionStartSeconds, +motionSeconds)
   *  spans of the ONE take — slicing AND the take prompt both consume these exact windows. */
  windows: MotionWindow[];
  /** Consolidated continuous-take prompt: all span beats IN ORDER + the block prompt. */
  prompt: string;
}
/** THE ENGINE MODE a project request resolves to — 'faceless' or 'scene'; anything
 *  absent/unknown is 'scene'. ONE place: the route forwards `mode` into projectInput,
 *  and this decides what it means (wiring fix, Dec 18). */
export function resolveProjectMode(mode: unknown): 'faceless' | 'scene' {
  return mode === 'faceless' ? 'faceless' : 'scene';
}
/** The whole-sentence copy pass options for this mode. FACELESS ONLY: her copy IS the
 *  script, so the pass runs STRICT and unconditionally — a scene says one of her whole
 *  sentences or nothing (owner, Dec 11). Scene keeps the derived/triggered gate. */
export function clientCopyPassOptions(mode: 'faceless' | 'scene'): { strict?: true } {
  return mode === 'faceless' ? { strict: true } : {};
}
export interface VideoProjectInput { userId: string; title: string; idea: string; platforms?: string[]; style?: string; durationTarget?: number; script?: any; voice?: 'female' | 'male' | 'none'; tone?: 'enthusiastic' | 'calm' | 'serious' | 'warm' | 'auto'; voiceId?: GptAudioVoice; mood?: string; sourceImages?: string[]; mode?: 'scene' | 'faceless'; conversation?: ConversationTurn[]; components?: string[]; narrationScript?: string[]; sourceImagePlacement?: SourceImagePlacement | Record<string, unknown> | string;
  /** RENDER #7 OVERLAYS (owner ADJUST #2 — OPT-IN, default OFF): on-screen bullet
   *  lines per scene + persistent bottom-bar text, drawn at ASSEMBLY only (never
   *  baked into AI images). Persisted in metadata as `onScreenOverlays`. */
  onScreenOverlays?: unknown;
  /** RENDER #7 SCREENSHOT SOURCING (OPT-IN): replace planned visualPrompts with
   *  real UI screenshots (onboarding / pay screens) — index-aligned with scenes.
   *  Persisted in metadata; applied to scene rows at creation. */
  visualPromptOverrides?: string[];
  /** RENDER #8 (owner ADJUST #3, OPT-IN): EXPLICIT per-scene durations, e.g.
   *  { 1: 15, 5: 5 } (sceneNumber -> seconds) for the launch video's unequal
   *  still layout. Honored by applySceneDurationOverrides AFTER narration sizing;
   *  middle scenes absorb the remaining dissolve-compensated budget. */
  sceneDurationOverrides?: Record<string, number> | number[];
  /** RENDER #8 SCREEN-FIT (owner ADJUST #3, OPT-IN): scale a direct-image/
   *  screenshot still to COVER the 1080x1920 frame (center-crop overflow edges)
   *  instead of contain+letterbox — "photos more screen-fitting". Our exact
   *  1080x1920 sources are a no-op; non-9:16 sources fill the frame. */
  stillCoverFit?: boolean;
  /** THE VIDEO CHAT THIS REQUEST REPLIES TO (owner, 23 Nov — "what the client responds
   *  in the AI chat needs to be carried through to the video"): the id of the refused
   *  attempt whose question she is answering. Absent ⇒ the latest refused attempt still
   *  waiting for an answer is used, but only when this request carries a NEW client turn. */
  replyToProjectId?: string;
  /** Her answer to the refusal's question, when the caller knows it explicitly. Absent ⇒
   *  the last new client turn of `conversation` IS the answer. */
  answer?: string;
  /** PLAN, DO NOT RENDER (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md). When true the
   *  launch builds the plan, the client-copy fit, the dropped list and the end-flash
   *  spec, stores them on a DRAFT project and starts NO render: no image, no voice, no
   *  Veo, no quota. The exact spoken lines are then read back for the client to approve
   *  (see `planProject` / `renderApprovedProject`). Absent ⇒ today's behaviour. */
  planOnly?: boolean; }
/** NO-VOICEOVER MODE (owner directive): `voice:'none'` means the scene narration
 *  text is NEVER sent to GPT-Audio — no audioUrl, no narration track, and the
 *  final MP4 is silent by design (0 audio streams is OK for QC when voice==='none').
 *  Pure decision helper so the pipeline rule is unit-testable without mocks. */
export function shouldGenerateSceneNarration(narration?: string | null, voice?: string): boolean {
  return Boolean(narration) && voice !== 'none';
}
/** Sora 2 intermittently reports status:failed ~55-90s into generation. Scene motion
 *  scenes retry up to 2 extra attempts with short backoff (mirrors the single-shot
 *  Customize Video worker in videoQueueService.ts). Worst case: 3 × ~90s + 25s backoff
 *  ≈ 5 min, inside the 7-min per-scene deadline. */
const SCENE_SORA_MAX_ATTEMPTS = 3; // initial + 2 automatic retries
const SCENE_SORA_RETRY_BACKOFF_MS = [0, 10_000, 15_000]; // backoff before attempts 1/2/3
function trace(message: string) { process.stderr.write(`[SCENE_PIPELINE] ${message}\n`); }
/** How long a refused attempt's question waits for her answer: the chat belongs to the
 *  video, so a reply the next day is still a reply to that question. */
const PRIOR_CHAT_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * Variant-export loud-failure policy (owner run b5f88145: variant pass silently
 * produced count=0 because the local master was unlinked by uploadLocalFile()).
 * Variants are a product feature — a 0-variant result while the source exists
 * and R2 is up is a DEFECT and must surface in trace + project metadata, never
 * a silent skip. Pure + deterministic (unit-tested, media-free).
 */
export function variantExportIssue(
  resultsLength: number,
  r2Available: boolean,
  sourcePresent: boolean,
): string | undefined {
  if (!r2Available) return undefined; // R2 off → variant stage legitimately no-ops (service traces it)
  if (!sourcePresent) return 'variant source missing before export'; // impossible after the reorder
  return resultsLength > 0 ? undefined : `0/${VIDEO_EXPORT_VARIANTS.length} variants exported`;
}
/**
 * Defect 3 (owner Faceless test, 2026-09-21): pipeline completion used to REPLACE
 * project metadata with { sceneCount, totalDuration, variantExportCount }, WIPING
 * the create-time fields this same service persists on insert — voice, tone,
 * conversation, components, plan, veoJobs (exactly-once resume info), etc. After
 * completion, regenerateScene read pmeta.voice/pmeta.tone → undefined → silently
 * defaulted to nova; the Veo exactly-once operation registry was destroyed.
 *
 * Merge semantics: prior metadata wins unless the completion explicitly overrides
 * that key. Pure + deterministic (unit-tested — completion preserves prior fields).
 */
export function mergeCompletionMetadata(
  prior: Record<string, unknown> | null | undefined,
  next: Record<string, unknown>,
): Record<string, unknown> {
  return { ...(prior || {}), ...next };
}
/**
 * COMPLETION MERGE BASE (owner Sep 28 follow-up): the project's metadata is
 * mutated DURING the run by persistVeoTakeOperation / markVeoJobStatus /
 * soraJobs writers (they re-select the row and merge veoJobs/soraJobs in).
 * processProject's initial `pmeta` snapshot therefore becomes STALE, and any
 * terminal write that merges into it re-stamps the old base — wiping the live
 * veoJobs/soraJobs (breaks exactly-once resume + regenerateScene voicing).
 * Terminal writes MUST merge into the LIVE row metadata instead. Best-effort:
 * a read error falls back to the snapshot so completion/failure never fails.
 */
async function liveProjectMetadata(projectId: string, snapshot: Record<string, any>): Promise<Record<string, any>> {
  try {
    const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
    return { ...snapshot, ...((row?.metadata as any) || {}) };
  } catch { return snapshot; }
}
/** Same live-merge base for videoScenes rows (span-fail / timeout / complete / fail writes). */
async function liveSceneMetadata(sceneId: string, snapshot: Record<string, any>): Promise<Record<string, any>> {
  try {
    const [row] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id, sceneId)).limit(1);
    return { ...snapshot, ...((row?.metadata as any) || {}) };
  } catch { return snapshot; }
}
/**
 * Completion-draft base payload for the Operations feed (master + variants).
 * `mode` MUST reflect the project's REAL engine mode — a hardcoded 'scene' made
 * every Faceless submission consume a Scene quota slot: usageService counts
 * DISTINCT projectId WHERE payload->>'mode'='scene', and the old label stamped
 * mode:'scene' on Faceless drafts too (cross-stamping diagnosis, Sep 21; the
 * owner's 4 faceless drafts all carried mode:'scene', cat:null).
 * - Faceless projects → mode 'faceless' (+ category 'faceless-video', matching
 *   the submission receipt — the server-authoritative marker the Operations
 *   queue's cardQueueType reads for the Faceless box).
 * - Legacy projects whose create-time metadata predates a persisted `mode` →
 *   default 'scene' (preserves the pre-fix behavior for those rows).
 * Pure + deterministic — unit-tested in sceneDraftMode.test.ts.
 */
export function buildDraftBase(
  projectId: string,
  pmeta: Record<string, unknown> | null | undefined,
  qc?: Record<string, unknown> | null,
): Record<string, unknown> {
  const mode = pmeta?.mode === 'faceless' ? 'faceless' : 'scene';
  // A LOST VEO WINDOW MUST REACH THE CARD (defect B2). The project records which
  // window fell back to its still and why; without it on the draft payload the
  // client is told nothing and a 14-second-motion video looks like a 16-second one.
  const motionFallbacks = (pmeta as any)?.motionFallbacks;
  // THE LENGTH SHE PICKED, MEASURED ON THE FILE (owner, 23 Nov). The card carries the
  // probe of the delivered bytes and the band it was held to, so "15s" on the card is
  // the file's own length and not a number the plan promised.
  const deliveredSeconds = Number((pmeta as any)?.deliveredDurationSeconds);
  const deliveredSource = (pmeta as any)?.deliveredDurationSource;
  const deliveredBand = (pmeta as any)?.deliveredDurationBand;
  // THE PHOTO VERDICT REACHES THE CARD (roadmap 78): the measurement travels with
  // the draft so "your photo is in the video" is never a claim made from the plan.
  // When it did not come through, she is told plainly — and the sentence says
  // nothing about charges, cost or refunds (owner, 23 Nov).
  const photoInFrames = (pmeta as any)?.photoInFrames;
  // Two honest sentences, never one dishonest one: a measured 'absent' says the
  // photo is not in the frames; a check that could not run says so instead of
  // borrowing the verdict it did not reach.
  const photoNotice = !photoInFrames || photoInFrames.verdict === 'present'
    ? undefined
    : photoInFrames.verdict === 'absent'
      ? 'Your photo did not come through into this video — it is not visible in the finished frames.'
      : 'We could not confirm your photo is in this video, so we are not claiming it is.';
  return {
    projectId,
    mode,
    provider: 'ffmpeg',
    saved: false,
    ...(mode === 'faceless' ? { category: 'faceless-video' } : {}),
    ...(Array.isArray(motionFallbacks) && motionFallbacks.length ? { motionFallbacks } : {}),
    ...(Number.isFinite(deliveredSeconds) && deliveredSeconds > 0
      ? {
          deliveredDurationSeconds: deliveredSeconds,
          deliveredDurationSource: deliveredSource,
          ...(deliveredBand ? { deliveredDurationBand: deliveredBand } : {}),
        }
      : {}),
    ...(photoInFrames ? { photoInFrames } : {}),
    ...(photoNotice ? { photoNotice } : {}),
    ...(qc ? { qc } : {}),
  };
}
/** Railway-safe deadline: ticks every 5s (no long setTimeout) and rejects after ms. */
function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const started = Date.now();
    let done = false;
    // Tick at most every 5s (Railway-safe, no long setTimeout) but fast enough that a
    // SHORT deadline actually fires: a 12-minute deadline still ticks every 5s.
    const tickMs = Math.min(5000, Math.max(25, Math.floor(ms / 10)));
    const timer = setInterval(() => {
      if (done) { clearInterval(timer); return; }
      if (Date.now() - started >= ms) {
        done = true;
        clearInterval(timer);
        reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
      }
    }, tickMs);
    promise.then(
      (v) => { if (!done) { done = true; clearInterval(timer); resolve(v); } },
      (e) => { if (!done) { done = true; clearInterval(timer); reject(e); } },
    );
  });
}
/**
 * PER-PROJECT METADATA WRITE QUEUE (defect C3).
 *
 * Every project-level bookkeeping write — the cost ledger, the persisted Veo
 * operation, the job status — is a read-modify-write of the WHOLE `metadata`
 * object. Both Faceless windows run CONCURRENTLY, so two of them read the same
 * copy and the second write silently drops the first one's key: the ledger
 * reported one call / $0.24 for a render that really billed two / $0.48. A ledger
 * that under-reports money spent is worse than no ledger — it is the number the
 * margin is decided on (and over-reporting is a bug too).
 *
 * So: one queue per project id. Each write waits for the previous one to settle,
 * then RE-READS the row immediately before it writes, so it merges into the
 * freshest copy instead of a stale snapshot. Serialising only the write section
 * keeps the windows themselves concurrent — nothing about the paid calls changes.
 */
const projectMetadataQueue = new Map<string, Promise<void>>();
function withProjectMetadataLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectMetadataQueue.get(projectId) ?? Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  const tail: Promise<void> = run.then(() => undefined, () => undefined);
  projectMetadataQueue.set(projectId, tail);
  void tail.then(() => {
    if (projectMetadataQueue.get(projectId) === tail) projectMetadataQueue.delete(projectId);
  });
  return run;
}
/**
 * MEDIA DEADLINES (audit 11 Nov, defect 5). Every ffmpeg/ffprobe child in this
 * file used to run unbounded: a wedged process hung the render request, and the
 * SYNCHRONOUS probes (`execFileSync`) blocked the whole event loop for every
 * other user. Each call carries a deadline; a timeout is a NAMED failure with a
 * readable reason, never a hang. Both are env-overridable so a fixture can prove
 * the deadline in milliseconds instead of waiting minutes.
 *
 * The definition now lives in mediaToolDeadline.ts so the export-variant refit,
 * the match-cut joiner, the overlay pass and the queue mux carry the SAME number
 * and the SAME failure shape. Re-exported here because every caller and fixture
 * imports them from this file.
 */
export { mediaToolTimeoutMs, isMediaToolTimeout, mediaToolTimeoutError } from './mediaToolDeadline.js';

function inputHasAudio(input: string): boolean {
  try {
    return execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', input,
    ], { maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe') }).toString().trim().length > 0;
  } catch (err) {
    if (isMediaToolTimeout(err)) console.warn(`[ScenePipeline] inputHasAudio TIMED OUT after ${mediaToolTimeoutMs('ffprobe')}ms on ${input} — treating as no audio`);
    return false;
  }
}
/** Exported so a fixture can prove a wedged ffprobe is bounded (defect 5). */
export function probeDuration(input: string): number {
  try {
    return Number(execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', input,
    ], { maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe') }).toString().trim()) || 0;
  } catch (err) {
    if (isMediaToolTimeout(err)) console.warn(`[ScenePipeline] probeDuration TIMED OUT after ${mediaToolTimeoutMs('ffprobe')}ms on ${input} — duration is unmeasurable`);
    return 0;
  }
}
/** True when a string is an http(s) URL (vs a real local filesystem path). */
export function isRemoteUrl(value: string): boolean {
  return /^https?:\/\//i.test(String(value || '').trim());
}
/**
 * Resolve a possibly-REMOTE (R2 presigned URL) asset reference to a REAL local
 * file on disk, so downstream consumers that need a file (fs.copyFileSync re-upload
 * branch, FFmpeg Ken Burns/zoompan renderClip, assembly) can never copy an https
 * URL. gpt-image-2 stills come back as an R2 presigned URL when R2 is live
 * (renderingEngine.renderImage uploads when passed a userId) — the owner's live
 * Scene test FAILED every still scene with `ENOENT: copyfile '<r2-url>' ->
 * '<r2-url>.r2-upload'` exactly because processScene set localPath to that URL.
 * Local paths pass through untouched (the common case after the renderImage call
 * below is switched to return a local path); URLs are downloaded to
 * temp/scene-assets. Pure + injectable fetch for unit tests (NO paid renders).
 */
export async function ensureLocalFile(
  pathOrUrl: string,
  label = 'asset',
  fetchImpl: (url: string, init?: any) => Promise<{ ok: boolean; status?: number; arrayBuffer(): Promise<ArrayBuffer> }> = fetch as any,
): Promise<string> {
  const value = String(pathOrUrl || '').trim();
  if (!value) throw new Error(`${label}: empty path/URL`);
  if (!isRemoteUrl(value)) return value; // already a real local file
  try { if (fs.existsSync(value)) return value; } catch { /* not a local path */ }
  const res = await fetchImpl(value, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${label}: download failed (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error(`${label}: download returned an empty body`);
  let ext = '.png';
  try { ext = path.extname(new URL(value).pathname) || '.png'; } catch { /* keep .png */ }
  const dir = path.join(process.cwd(), 'temp', 'scene-assets');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${uuidv4()}${ext}`);
  fs.writeFileSync(dest, buf);
  return dest;
}

/**
 * Deterministic post-render smoothness QC (cheap ffprobe, NO AI / NO paid renders).
 * Runs on the FINAL assembled MP4 and returns a report of assertions:
 *   - r_frame_rate == 30/1 (the output contract; any other cadence = micro-judder risk)
 *   - nb_frames ≈ duration*30 (frame count matches the 30fps timeline)
 *   - scene-detect hard-cut flag (select='gt(scene,0.4)' — a transition ABOVE the
 *     threshold means a jarring hard cut survived; xfade dissolves are ~0.05-0.1)
 *   - freezedetect / blackdetect / silencedetect (frozen frame, black frame, silent gap)
 *   - exactly ONE audio stream (the voiceover; source/talent audio must be gone —
 *     the audio-bleed contract)
 * The caller logs the report and can attach it to the draft payload so the GPT-5.2
 * exception-handler router (decision-only, no pixel/audio edits) can SELECT a fix.
 */
export function runRenderQC(media: string, opts?: { allowSilent?: boolean; matchCutJoins?: number }): Record<string, any> {
  const report: Record<string, any> = { ok: true, flags: [] as string[] };
  try {
    const fmt = execFileSync('ffprobe', [
      '-v','error','-select_streams','v:0','-show_entries',
      'stream=r_frame_rate,nb_frames,codec_name,width,height',
      '-of','json', media,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe') }).toString();
    const v = JSON.parse(fmt).streams?.[0] || {};
    report.video = { codec: v.codec_name, width: v.width, height: v.height, r_frame_rate: v.r_frame_rate, nb_frames: v.nb_frames };
    // r_frame_rate == 30/1 assert
    const [num, den] = String(v.r_frame_rate || '0/1').split('/').map(Number);
    const fps = num && den ? num / den : 0;
    report.fps = Math.round(fps * 100) / 100;
    if (Math.abs(fps - 30) > 0.51) { report.ok = false; report.flags.push('fps_not_30'); }
    // nb_frames ≈ duration*30 assert
    const dur = probeDuration(media);
    report.duration = Math.round(dur * 100) / 100;
    const frames = Number(v.nb_frames) || 0;
    if (frames > 0 && dur > 0 && Math.abs(frames - dur * 30) > Math.max(4, dur * 30 * 0.03)) { report.ok = false; report.flags.push('frame_count_mismatch'); }
    // audio-stream contract: EXACTLY ONE audio stream for a VOICED video. For a
    // voice:'none' (no-voiceover) project a SILENT final MP4 (0 audio streams) is
    // the designed output — never flagged broken (owner directive: no-voiceover
    // mode must produce a clean silent video). Multi-audio is ALWAYS a defect
    // (source/talent bleed) regardless of voice choice.
    const aList = execFileSync('ffprobe', [
      '-v','error','-select_streams','a','-show_entries','stream=codec_type','-of','csv=p=0', media,
    ], { maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe') }).toString().trim().split('\n').filter(Boolean);
    report.audioStreams = aList.length;
    const allowSilent = Boolean(opts?.allowSilent);
    if (aList.length > 1 || (aList.length === 0 && !allowSilent)) { report.ok = false; report.flags.push(aList.length === 0 ? 'no_audio' : 'multi_audio_streams'); }
    // scene-detect hard cuts (frame-scene metric: xfade dissolves ~0.0x-0.1; >0.4 = hard cut)
    try {
      const scene = execFileSync('ffmpeg', [
        '-i', media, '-vf', "select='gt(scene,0.4)'", '-f', 'null', '-',
      ], { maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }).toString();
      // ffmpeg writes "Parsed_select" once per selected frame to stderr; count them.
      const hardCuts = (scene.match(/Parsed_select/g) || []).length;
      report.hardCuts = hardCuts;
      // MATCH-CUT (Scene mode): the boundary IS a cut — no transition is applied on
      // purpose. One detected boundary per join is expected; anything beyond that is
      // still a defect. Faceless/Twin (xfade) keep the original 1-cut allowance.
      const cutAllowance = Math.max(1, opts?.matchCutJoins ?? 0);
      if (hardCuts > cutAllowance) { report.ok = false; report.flags.push('hard_cut_detected'); }
    } catch { report.hardCuts = -1; }
    // silencedetect (audio gap > 1s) — cheap
    try {
      const sil = execFileSync('ffmpeg', [
        '-i', media, '-af', 'silencedetect=noise=-35dB:d=1', '-f', 'null', '-',
      ], { maxBuffer: 2 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }).toString();
      report.silenceCount = (sil.match(/silence_(start|end)/g) || []).length;
      if ((report.silenceCount || 0) > 0) { report.ok = false; report.flags.push('silence_detected'); }
    } catch { report.silenceCount = -1; }
    // freezedetect (frozen frame > 2s)
    try {
      const fz = execFileSync('ffmpeg', [
        '-i', media, '-vf', 'freezedetect=n=-60dB:d=2', '-f', 'null', '-',
      ], { maxBuffer: 2 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }).toString();
      report.freezeCount = (fz.match(/freeze_(start|end)/g) || []).length;
      if ((report.freezeCount || 0) > 0) { report.ok = false; report.flags.push('freeze_detected'); }
    } catch { report.freezeCount = -1; }
    // blackdetect (all-black frames > 0.1s — tightened from 0.5s after the owner's
    // "flashed black" report: a 1–2 frame dark hold at a cut was previously below
    // the 0.5s detection floor and slipped past QC unseen).
    try {
      const blk = execFileSync('ffmpeg', [
        '-i', media, '-vf', 'blackdetect=d=0.1:pix_th=0.10', '-f', 'null', '-',
      ], { maxBuffer: 2 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }).toString();
      report.blackCount = (blk.match(/black_(start|end)/g) || []).length;
      if ((report.blackCount || 0) > 0) { report.ok = false; report.flags.push('black_frame_detected'); }
    } catch { report.blackCount = -1; }
  } catch (e: any) {
    report.ok = false;
    report.flags.push('qc_error');
    report.error = e?.message;
  }
  return report;
}

export type KenBurnsDirection = 'zoom-in' | 'pan-left' | 'pan-right';
/** THE MOVE EACH STILL GETS (owner brief, Nov 30 — defect B): `kbDir` was
 *  initialised 'zoom-in' and never reassigned, so the pan branches in renderClip
 *  were dead code and every still only pushed in. The moves cycle zoom-in →
 *  pan-left → pan-right, so no two CONSECUTIVE stills repeat the same move. Once the
 *  threaded zoom reaches its 1.30 cap a "zoom-in" would be a frozen frame, so it
 *  becomes the pan that differs from the previous move instead. Pure. */
export function kenBurnsMoveForStill(
  stillIndex: number,
  previous: KenBurnsDirection | null,
  zoomRoom: boolean,
): KenBurnsDirection {
  const cycle: KenBurnsDirection[] = ['zoom-in', 'pan-left', 'pan-right'];
  const i = Math.max(0, Math.floor(Number(stillIndex) || 0)) % cycle.length;
  const dir = cycle[i];
  if (dir !== 'zoom-in' || zoomRoom) return dir;
  return previous === 'pan-left' ? 'pan-right' : 'pan-left';
}
export function renderClip(input: string, output: string, duration: number, audio?: string, opts?: { kenburns?: boolean; kenburnsStartZoom?: number; kenburnsEndZoom?: number; kenburnsDir?: 'zoom-in' | 'pan-left' | 'pan-right'; padVideoToAudio?: boolean; stillCoverFit?: boolean; freezeTail?: boolean; sceneEntryFadeIn?: boolean }): Promise<void> {
  return new Promise((resolve,reject)=>{
    // Explicit arg order is load-bearing: for a still image we need `-loop 1` IMMEDIATELY before `-i image.png`.
    // fluent-ffmpeg's .loop() misplaces `-loop 1` when a 2nd input (narration .wav) is added -> "Option loop not found".
    const isImage = /\.(png|jpe?g|webp|gif)$/i.test(input);
    // Ken Burns applies ONLY to Faceless stills (gpt-image-2 + FFmpeg zoompan). Scene-Based
    // and Neural Twin stay untouched. When enabled we feed the image ONCE (no `-loop 1`)
    // and let zoompan synthesize the target number of frames for gentle pan/zoom motion.
    const kenburns = Boolean(opts?.kenburns) && isImage;
    // AUDIO BLEED FIX (owner finding): the source clip's embedded audio (on-screen
    // talent / dialogue from Sora or the scene source) must NEVER survive into the
    // final mix. The old branch preserved [0:a:0] at volume 1.0 and mixed it under
    // the GPT-Audio narration — exactly the reported "second voice starts when the
    // person in the video talks". Default per owner: source audio REMOVED. We map
    // ONLY the narration track (1:a:0). inputHasAudio() stays for the probe only.
    const srcDur = !isImage ? probeDuration(input) : 0;
    // RENDER #5 PREP (owner ADJUST — "video cut short at the end"): when the
    // caller marks the FINAL scene padVideoToAudio, the narration track becomes
    // the timing authority — the clip's VIDEO is padded (still-hold / tpad
    // clone-last-frame) to cover the narration's natural end instead of `-t
    // duration` cutting the final spoken word. `effective` is the window actually
    // rendered (>= planned duration; +0.05s tail guard so encoder rounding never
    // clips the last sample). Every other caller is untouched (duration ===
    // effective). Zero paid calls — the probe is local ffprobe on the TTS file.
    const padVideoToAudio = Boolean(opts?.padVideoToAudio && audio);
    const audioDur = padVideoToAudio ? probeDuration(audio as string) : 0;
    const extending = padVideoToAudio && Number.isFinite(audioDur) && audioDur > 0;
    const effective = extending ? Math.max(duration, Math.round((audioDur + 0.05) * 100) / 100) : duration;
    // LOOP-PAD POLICY (choppiness fix): unconditional -stream_loop -1 hard-splices at
    // every loop point (visible judder) and also loops embedded audio. New policy:
    //   - source >= 60% of target -> -stream_loop 1 (one splice, then hold) — still
    //     fills the target with at most ONE loop transition.
    //   - source < 60% of target (very short) -> tpad=stop_mode=clone FREEZE-LAST-FRAME
    //     pad + 250ms fade in/out — no loop splice at all, clean hold on the final frame.
    // A MOTION CLIP THAT WAS ALREADY FITTED IS NEVER REPLAYED (defect C1). When the
    // assembly had to stretch a take that could not honestly reach its window (past
    // MAX_TAKE_STRETCH_RATIO), the remainder is a FREEZE of the last frame: a freeze
    // reads as a pause, `-stream_loop 1` reads as the picture jumping back to its
    // opening frame mid-motion. `freezeTail` forces the clone-fill branch.
    const padByLoop = !opts?.freezeTail && srcDur >= 0.6 * duration;
    const inputs: string[] = [];
    if (isImage) {
      if (kenburns) {
        // Faceless: single still input; zoompan below generates `d` frames per second
        // to produce smooth Ken Burns motion for the whole scene duration.
        inputs.push('-i',input);
      } else {
        // Still image: `-loop 1` feeds frames indefinitely so `-t duration` yields a
        // clip of exactly the target length (static hold — Scene-Based stills).
        inputs.push('-loop','1','-i',input);
      }
    } else if (padByLoop && !extending) {
      // Sora clip long enough: loop ONCE (2x coverage), then -t caps at target.
      inputs.push('-stream_loop','1','-i',input);
    } else {
      // Sora clip too short for a clean loop: no -stream_loop. Feed once; tpad
      // clones the LAST frame to fill the gap (clean freeze, no splice judder).
      inputs.push('-i',input);
    }
    if (audio) inputs.push('-i',audio);
    inputs.push('-map','0:v:0');
    if (audio) {
      // Voiceover is the ONLY audio track. NEVER map 0:a (source/talent audio) —
      // owner finding: the second voice is the source clip's embedded track.
      inputs.push('-map','1:a:0');
    }
    // FPS NORMALIZATION (choppiness): Sora clips arrive at their native cadence
    // (commonly 24/25fps). The output contract is 30fps. The old code only set
    // -r 30 at encode time, which dupes/drops frames through xfade — micro-judder.
    // Normalize EVERY segment to 30fps BEFORE encode: fps=30:round=0 (no dupe on
    // the boundary) + setpts=PTS-STARTPTS (reset timestamps so xfade offsets and
    // tpad math are all in the same 30fps timeline).
    const fpsNorm = 'fps=30:round=0,setpts=PTS-STARTPTS';
    // SEAMLESS KEN BURNS (owner Sep 17 directive — "stitching needs to be A LOT
    // better, seamless transition of scenes"):
    //  1. EASED zoom (smoothstep on output-frame count) so each clip's motion is
    //     slowest at ITS END — the eye is at near-zero velocity when the dissolve
    //     begins, so the switch feels continuous instead of a hard stop+restart.
    //  2. CONTINUOUS zoom across scenes: opts.kenburnsStartZoom/EndZoom let the
    //     caller thread the PREVIOUS still's end zoom into the NEXT still (the
    //     assembly loop does this), killing the old per-clip "zoom 1.0→1.15 then
    //     snap back to 1.0" reset that made every cut read as a camera jump.
    //  3. Direction preserved from the caller (zoom-in default; same dir as the
    //     previous still when threaded) — motion vectors never reverse at a cut.
    //  zoompan's `on` = output-frame counter; smoothstep p = on/(d-1).
    const kbFrames = Math.max(2, Math.round(effective * 30));
    const kbZ0 = Number(opts?.kenburnsStartZoom) || 1.0;
    const kbZ1 = Number(opts?.kenburnsEndZoom) || 1.15;
    const kbDir = opts?.kenburnsDir ?? 'zoom-in';
    const kbP = `min(on/${kbFrames - 1},1)`;
    // smoothstep: p²(3−2p) → velocity ~0 at both ends
    const kbEase = `(${kbP}*${kbP}*(3-2*${kbP}))`;
    // PAN *AND* ZOOM (owner brief, Nov 30 — defect B): both pan branches used to
    // compute the SAME x — `(iw-iw/zoom)*ease` — so "pan-left" and "pan-right" were
    // one move wearing two names, and at zoom 1.0 that slack is ZERO anyway (the
    // "pan" was a still frame). A panning still therefore holds ONE constant zoom —
    // the run's end zoom, never below 1.06 — and slides the crop across the slack
    // that zoom creates, eased, from one edge to the other. A zooming still keeps the
    // threaded zoom exactly as before. The two pans are now genuinely opposite moves.
    const isPan = kbDir === 'pan-left' || kbDir === 'pan-right';
    const panZoom = Math.max(kbZ0, kbZ1, 1.06);
    const kbZ = isPan ? `'${panZoom}'` : `'${kbZ0}+(${kbZ1}-${kbZ0})*${kbEase}'`;
    const panRoom = `(iw-iw/${panZoom})`;
    const kbXY = kbDir === 'pan-left'
      ? `x='${panRoom}*(1-${kbEase})':y='ih/2-(ih/zoom/2)'`
      : kbDir === 'pan-right'
        ? `x='${kbEase}*${panRoom}':y='ih/2-(ih/zoom/2)'`
        : `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
    // RENDER #5 ADJUST (owner Oct 12 — "transition flash"): the old chain re-fed
    // the zoompan output through `minterpolate=mi_mode=mci` (motion-compensated
    // frame interpolation). On every clip START the mci window needs past/future
    // frames it does not have yet — its warm-up warps/jitters the first frames,
    // which reads exactly as a "flash" at every cut. zoompan already emits a
    // smooth eased 30fps zoom (velocity ~0 at both ends via the smoothstep below),
    // so the extra interpolator adds nothing but the boundary artifact. Dropped.
    // RENDER #8 (owner ADJUST #3 — "photos more screen-fitting"): stillCoverFit
    // scales a still to COVER the 1080x1920 frame (center-crop the overflow)
    // instead of contain+letterbox. Exact 1080x1920 screenshots are a no-op;
    // non-9:16 sources fill the frame edge-to-edge ("nothing cut off" of the
    // frame IS what cover-fit guarantees — every pixel of the output is the
    // photo, the crop only trims the source's short axis overflow symmetrically).
    const fitChain = opts?.stillCoverFit
      ? `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920`
      : `scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2`;
    const kenburnsVf = kenburns
      ? `${fitChain},zoompan=z=${kbZ}:d=${kbFrames}:${kbXY}:s=1080x1920:fps=30`
      // Contain/refit — NEVER crop — every segment (still AND Sora motion) to the
      // 1080x1920 / 9:16 output contract BEFORE fps normalization, so concatClips'
      // xfade math sees identical cadence AND dimensions. (stillCoverFit swaps to
      // cover-fit above for screenshot stills.)
      : fitChain;
    // tpad clone-fill for the very-short-source case: freeze last frame + 250ms
    // fades (clean, no loop splice). Applied AFTER fps normalization (same cadence).
    // THE FADE-UP FROM BLACK IS A SCENE-ENTRY NICETY, NEVER THE ENDING (defect C2).
    // The payoff scene is a motion scene, so `padVideoToAudio` is true and this
    // filter used to fade the video's CLOSING SHOT up from black — the last thing
    // the client sees starting as nothing. The caller decides by POSITION in the
    // timeline (only the video's first, non-ending scene may fade in); a fade TO
    // black at the very end is untouched.
    const entryFadeIn = opts?.sceneEntryFadeIn !== false ? 'fade=t=in:st=0:d=0.25,' : '';
    const padFill = (!isImage && (!padByLoop || extending) && srcDur > 0)
      ? `,tpad=stop_mode=clone:stop_duration=${Math.max(0, effective - srcDur)},${entryFadeIn}fade=t=out:st=${Math.max(0, effective - 0.25)}:d=0.25`
      : '';
    inputs.push('-vf', kenburnsVf + ',' + fpsNorm + padFill);
    inputs.push('-t',String(effective));
    inputs.push('-c:v','libx264','-pix_fmt','yuv420p');
    if (audio) inputs.push('-c:a','aac');
    // AUDIO FITTING at the SOURCE (task 316d1a2f): the narration track is fitted
    // to EXACTLY this clip's video window — atrim longer TTS audio down to the
    // scene duration and apad (silence) shorter TTS up to it. A voice can never
    // outlive its own scene, so the assembler cannot bleed it over the next one.
    if (audio) inputs.push('-af', `atrim=0:${String(extending ? audioDur : effective)},asetpts=N/SR/TB,apad=whole_dur=${String(effective)}`);
    inputs.push('-y',output);
    execFile('ffmpeg',inputs,{maxBuffer:32*1024*1024, timeout: mediaToolTimeoutMs('ffmpeg')},(err,_stdout,stderr)=>{
      if(err) reject(mediaToolFailure('ffmpeg', 'renderClip', err, stderr));
      else resolve();
    });
  });
}
/** SLICE a shared Sora take for ONE span scene: extract the CONTIGUOUS window
 *  [offsetSec, offsetSec + durationSec) out of the SAME 16s take (owner directive,
 *  live re-test; 16s cap Sep 14). `-ss` is placed AFTER `-i` (output-seek) so every
 *  slice is FRAME-ACCURATE — slice N starts on the exact frame slice N-1 ended on, so
 *  the re-assembled scenes are ONE continuous shot (t[0..5], t[5..10], t[10..15] for
 *  3×5s important-seconds windows). Never re-trims from 0, never disjoint, never
 *  loop-pads. Source audio is dropped (-an) — the AUDIO BLEED policy maps ONLY the
 *  narration track in renderClip. */
export function sliceSoraTake(input: string, output: string, offsetSec: number, durationSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const offset = Math.max(0, Number(offsetSec) || 0);
    const duration = Math.max(0.1, Number(durationSec) || 3);
    execFile('ffmpeg', [
      '-y', '-i', input,
      '-ss', String(offset), '-t', String(duration),
      '-map', '0:v:0', '-an',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      output,
    ], { maxBuffer: 32 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }, (err, _stdout, stderr) => {
      if (err) {
        if (isMediaToolTimeout(err)) reject(mediaToolTimeoutError('ffmpeg', 'sliceSoraTake'));
        else reject(new Error('ffmpeg slice exited with code ' + (err.code ?? '') + ': ' + String(stderr || err.message).split('\n').filter(Boolean).slice(-3).join(' ')));
      } else resolve();
    });
  });
}
/** PAD a clip's END with cloned last frames (tpad stop_mode=clone) up to exactly
 *  `targetSec` — used when a scene's IMPORTANT-SECONDS motion window (< 5s) is shorter
 *  than the scene's timeline duration: the tail holds the window's last frame so the
 *  final montage keeps its planned length + narration slot. ZERO paid Sora seconds are
 *  spent on the hold. */
export function padClipToDuration(input: string, targetSec: number): Promise<void> {
  const t = Math.max(0.1, Number(targetSec) || 0);
  const out = `${input}.padded.mp4`;
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', [
      '-y', '-i', input,
      '-vf', 'tpad=stop_mode=clone:stop_duration=0.5',
      '-t', String(t),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      out,
    ], { maxBuffer: 32 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }, (err, _stdout, stderr) => {
      if (err) {
        if (isMediaToolTimeout(err)) reject(mediaToolTimeoutError('ffmpeg', 'padClipToDuration'));
        else reject(new Error('ffmpeg tpad exited with code ' + (err.code ?? '') + ': ' + String(stderr || err.message).split('\n').filter(Boolean).slice(-3).join(' ')));
      } else {
        try { fs.renameSync(out, input); resolve(); }
        catch (e) { reject(e); }
      }
    });
  });
}
/** ONE retry per window, and only on a PROVEN objective failure (network drop,
 *  timeout, poll hiccup, 5xx). A credential, permission, retired-model,
 *  safety-filter or image-rejection failure is DETERMINISTIC — retrying it can only
 *  burn wall clock and money, never succeed. Owner rule: "max one auto-retry, only
 *  on a proven objective failure, never on taste." */
export function isRetryableVeoFailure(error: string | undefined): boolean {
  const e = String(error || '');
  if (!e) return false;
  // A CREATE WHOSE OUTCOME WE NEVER LEARNED is deterministic for the ONE thing that
  // matters: we must not POST again (defect A2). The first operation may still be
  // running and billing, so a retry would be a second paid operation for the same
  // window. Checked FIRST so no generic /timeout/ rule can re-enable it.
  if (/CREATE OUTCOME UNKNOWN|create request TIMED OUT/i.test(e)) return false;
  if (/PERMISSION_DENIED|IAM_PERMISSION_DENIED|GOOGLE_VERTEX_SA_JSON|service.?account|credential/i.test(e)) return false;
  if (/is unavailable \(NOT_FOUND\)|retired|not granted/i.test(e)) return false;
  if (/input image was REJECTED|NO designed still/i.test(e)) return false;
  // A refused JOIN TARGET (`lastFrame`) is deterministic too: retrying spends money
  // to be told the same thing, and the join will not line up either way.
  if (/LAST-FRAME image was REJECTED|NO readable join target/i.test(e)) return false;
  if (/media filtered|raiMediaFiltered/i.test(e)) return false;
  if (/API_KEY_SERVICE_BLOCKED/i.test(e)) return false;
  return true;
}
/** FIT a motion take to its scene's planned narration window — the narration-sync
 *  guarantee for whole-video Veo motion.
 *
 *  Veo only sells 4|6|8 seconds and the planner's dissolve-compensated scene
 *  windows are NOT on that grid (a 5-scene 30s plan gives ~6.8s scenes), so a take
 *  is always slightly the wrong length. Two bad answers, one good one:
 *    - pad the tail with a cloned frame (tpad) → the picture FREEZES for the
 *      difference: exactly the "five clips stapled together" look the owner vetoed;
 *    - leave it short → picture and narration drift apart.
 *    - stretch with setpts → the motion CONTINUES, speed changes by the ratio
 *      (6.0s take → 6.8s slot = 13% slower, not perceptible on a product shot) and
 *      the clip lands EXACTLY on its window.
 *  So: trim when the take is long enough, stretch when it is short, never pad.
 *  Pure FFmpeg; zero paid seconds. */
/** How far a motion take may be SLOWED to fill its window — ONE policy for the
 *  whole pipeline (defect C1 and the Faceless window fit). It is the same number
 *  the window fitter uses, deliberately: 1.25x is invisible on a product shot,
 *  while the 1.875x an 8s take needed for a 15s slot read as slow motion. Past
 *  the cap the honest answer is to hold the LAST frame, because a freeze reads as
 *  a pause while a `-stream_loop` replay reads as the picture jumping back to its
 *  opening frame mid-shot. */
export const MAX_TAKE_STRETCH_RATIO = VEO_WINDOW_MAX_STRETCH_RATIO;
/** A still scene is never squeezed below this to make room for a motion slot. */
export const MIN_STILL_SCENE_SECONDS = 6;
/** The seconds a take may be fitted to for a slot: the slot itself when the take
 *  can reach it inside the stretch cap, the cap when it cannot. NEVER more than
 *  the take × MAX_TAKE_STRETCH_RATIO, so no shot is visibly slowed; NEVER more
 *  than the slot, so nothing is padded. Pure + deterministic. */
export function cappedTakeFitSeconds(slotSeconds: number, takeSeconds: number): number {
  const slot = Number.isFinite(slotSeconds) && slotSeconds > 0 ? Number(slotSeconds) : 0;
  const take = Number.isFinite(takeSeconds) && takeSeconds > 0 ? Number(takeSeconds) : 0;
  if (slot <= 0 || take <= 0) return Math.max(0.1, slot);
  return Math.round(Math.min(slot, take * MAX_TAKE_STRETCH_RATIO) * 1000) / 1000;
}
export function fitClipToDuration(input: string, targetSec: number): Promise<void> {
  const t = Math.max(0.1, Number(targetSec) || 0.1);
  const out = `${input}.fit.mp4`;
  const probeSeconds = (f: string): number => {
    try {
      const d = execFileSync('ffprobe', ['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1', f], { maxBuffer: 1024 * 1024, timeout: mediaToolTimeoutMs('ffprobe') }).toString().trim();
      const n = parseFloat(d);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch { return 0; }
  };
  const have = probeSeconds(input);
  // Long enough (or unmeasurable) → frame-accurate trim to the window.
  if (!have || have >= t - 0.02) {
    return sliceSoraTake(input, out, 0, t).then(() => { fs.renameSync(out, input); });
  }
  // Short → slow the take to exactly the window, then re-cadence to 30fps.
  const ratio = t / have;
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', [
      '-y', '-i', input,
      '-vf', `setpts=PTS*${ratio.toFixed(6)},fps=30`,
      '-t', String(t),
      '-an',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      out,
    ], { maxBuffer: 32 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }, (err, _stdout, stderr) => {
      if (err) {
        if (isMediaToolTimeout(err)) reject(mediaToolTimeoutError('ffmpeg', 'fitClipToDuration'));
        else reject(new Error('ffmpeg fit exited with code ' + (err.code ?? '') + ': ' + String(stderr || err.message).split('\n').filter(Boolean).slice(-3).join(' ')));
      } else {
        try { fs.renameSync(out, input); resolve(); }
        catch (e) { reject(e); }
      }
    });
  });
}
/** MEASURED-TRUTH NARRATION END (task 42ff404a — owner Faceless 2bd309e3 tripped
 *  NARRATION_OVERLAP_INVARIANT because the LIVE planner sizes scene windows from the
 *  word-count estimate while real GPT-audio narration is longer). Deterministic,
 *  zero paid calls: decode the local narration audio to 22.05kHz mono f32 and
 *  back-scan for the first non-silent sample (-44 dBFS — THE SAME threshold the
 *  assembly invariant uses) returning the TRUE speech end in ms. 0 = unreadable or
 *  fully silent (caller keeps the planned window). Never an API call. */
export function measureTrueSpeechEndMs(file: string): number {
  let pcm: Buffer;
  try {
    pcm = execFileSync(
      'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'],
      { maxBuffer: 64 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') },
    );
  } catch (err) {
    if (isMediaToolTimeout(err)) console.warn(`[ScenePipeline] measureTrueSpeechEndMs TIMED OUT after ${mediaToolTimeoutMs('ffmpeg')}ms on ${file} — keeping the planned window`);
    return 0;
  }
  const arr = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
  const TH = 0.006; // -44 dBFS
  for (let i = arr.length - 1; i >= 0; i--) {
    if (Math.abs(arr[i]) > TH) return Math.round(((i + 1) / 22050) * 1000);
  }
  return 0;
}
export interface ConcatOptions {
  /**
   * HOW scenes are joined.
   *   'xfade' (default, Faceless / Twin / legacy) - a CROSSFADE at the boundary
   *   (`transition=fade`: a weighted average of the two pictures, never a dip through
   *   black - the fadeblack join that put 0.2s of black at both scene joins of her
   *   Nov 30 render is gone).
   *   'match-cut' (SCENE MODE, owner Nov 2) — NO TRANSITION AT ALL: each clip's
   *   edge black is cut out and the two clips are cut on their best-matching frame
   *   pair, then concatenated. This is what the owner asked for: "cant FFmpeg cut
   *   out ANY dip inbetween scenes? ... even ending a scene and starting the next
   *   one with the same image. if there is a 0.4 dip FFmpeg could stitch that out".
   *   A join never passes through black: the gate refuses that (see concatClips).
   */
  join?: 'xfade' | 'match-cut';
  /** Working directory for the join's cut clips (defaults under temp/). */
  joinWorkDir?: string;
  /** Short label so join artefacts are identifiable in logs/temp. */
  joinLabel?: string;
}
/**
 * SUPPLIED-SCRIPT vs CONVERSATION CONFLICT (owner Nov 4 launch render).
 *
 * A caller-supplied `script` is the finished plan: its narration is what the client
 * wrote and what must be spoken. The chat-text extractors
 * (`requestedVisuals.dictatedOpening` / bullets / endFlash, F4) are a heuristic
 * over the consultant transcript, and on the launch render they OVERWROTE it —
 * dropping two of the owner's three points and truncating a third before a single
 * word was voiced. So when a script is supplied its narration wins and the
 * extractors are not allowed to touch it.
 *
 * But "wins" is not the same as "ignore the conflict": if the transcript
 * explicitly dictates an opening that appears NOWHERE in the supplied narration,
 * the two inputs genuinely disagree and picking one silently is how the owner's
 * words got lost. That case fails loudly instead.
 *
 * Pure + exported (unit-tested): returns a client-facing message, or null.
 */
export function detectSuppliedScriptConflict(args: {
  narration: string[];
  dictatedOpening?: string | null;
}): string | null {
  const opening = String(args.dictatedOpening || '').trim();
  if (!opening || !args.narration.length) return null;
  const key = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const spoken = key(args.narration.join(' '));
  const wanted = key(opening);
  if (!wanted) return null;
  if (spoken.includes(wanted)) return null;
  return (
    `Your script and your chat disagree about the opening line. The script says it starts with "${args.narration[0]}" ` +
    `but the chat asks to open with "${opening}". Fix one of them (or send only your own words in the chat) and we will render it exactly.`
  );
}

/**
 * RESOLVE A SCENE'S NARRATION FOR THE ASSEMBLY PASS (owner Nov 4 launch render).
 *
 * Every scene clip must carry its OWN narration track. The assembler therefore
 * resolves the audio from the LIVE scene row at the moment it builds the clip —
 * never from a snapshot taken before narration was generated (that is how the
 * launch render produced five silent clips while five narration MP3s sat next to
 * them), and never from a temp path alone (a deploy/restart wipes temp/, and the
 * audio is still in R2 under `audioUrl`).
 *
 * Order: live local path → download the live `audioUrl` → null (no audio was ever
 * generated for this scene, which is legitimate only when the project has no
 * voice; the caller decides, and fails loudly if narration was expected).
 */
export async function resolveSceneNarrationAudio(args: {
  sceneId: string;
  sceneNumber: number;
  liveMetadata: Record<string, any> | undefined | null;
  audioUrl?: string | null;
  workDir: string;
}): Promise<{ path: string; source: 'local' | 'downloaded' } | null> {
  const meta = args.liveMetadata || {};
  const local = String(meta.audioLocalPath || '').trim();
  if (local && fs.existsSync(local)) return { path: local, source: 'local' };
  const remote = String(args.audioUrl || meta.audioUrl || '').trim();
  if (!remote) return null;
  try {
    fs.mkdirSync(args.workDir, { recursive: true });
    const dest = path.join(args.workDir, `narration-${args.sceneNumber}${path.extname(new URL(remote).pathname) || '.mp3'}`);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return { path: dest, source: 'downloaded' };
    const downloaded = await ensureLocalFile(remote, `scene ${args.sceneNumber} narration`);
    fs.copyFileSync(downloaded, dest);
    try { if (downloaded !== dest) fs.unlinkSync(downloaded); } catch {}
    return { path: dest, source: 'downloaded' };
  } catch (err: any) {
    trace(`scene_narration_download_failed scene=${args.sceneNumber} id=${args.sceneId} error=${err?.message}`);
    return null;
  }
}

/**
 * STRUCTURAL AUDIO-GRAPH INVARIANT — the concat command's `-map` arguments must
 * match the filtergraph it is given, for EVERY join type and EVERY combination of
 * audio-bearing inputs.
 *
 * This has now cost two renders:
 *   • Oct 9  — the xfade graph referenced `[adN]` labels it never declared
 *              ("Invalid stream specifier: ad0");
 *   • Nov 4  — the match-cut graph mapped the single surviving narration track as
 *              the bare token `ad0` instead of the filtergraph label `[ad0]`, and
 *              every paid stage of the owner's launch video was thrown away at the
 *              final assembly step.
 *
 * Both were *silent at build time* and only surfaced inside ffmpeg. This check runs
 * where the command is assembled, so the failure is a precise error naming the
 * graph and the maps instead of a raw ffmpeg exit code — and, just as importantly,
 * a graph with NO audio can never reference audio at all.
 *
 * Pure + exported: unit-testable without spawning ffmpeg.
 */
export function assertAudioGraphIntegrity(input: {
  filterComplex: string;
  videoMap: string;
  audioMap: string | null;
  /** labels of the narration tracks the graph actually declares, e.g. ['ad0','ad1'] */
  audioLabels: string[];
}): void {
  const { filterComplex: fc, videoMap, audioMap, audioLabels } = input;
  const fail = (why: string): never => {
    throw new Error(
      `CONCAT_GRAPH_INVARIANT ${why} — videoMap=${videoMap} audioMap=${audioMap ?? 'none'} labels=[${audioLabels.join(',')}] graph=${fc}`,
    );
  };
  const labelRe = (l: string) => new RegExp(`\\[${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`);
  const bracketed = /^\[[A-Za-z0-9_]+\]$/;
  // ── VIDEO: always a declared filtergraph output ─────────────────────────────
  if (!bracketed.test(videoMap)) fail('video map is not a bracketed filtergraph label');
  if (!labelRe(videoMap.slice(1, -1)).test(fc)) fail('video map names a label the filtergraph never declares');
  // ── NO AUDIO ANYWHERE: the command must be audio-free, top to bottom ────────
  const audioRefs = fc.match(/\[ad\d+\]|\[aout\]/g) ?? [];
  if (!audioMap) {
    if (audioLabels.length) fail('narration labels declared but no audio map');
    if (audioRefs.length) fail(`no input carries audio but the graph references ${[...new Set(audioRefs)].join(',')}`);
    return;
  }
  // ── AUDIO: the map must be a filtergraph LABEL, and the graph must produce it ─
  if (!bracketed.test(audioMap)) {
    fail('audio map is not a bracketed filtergraph label (an unbracketed token is read as a stream specifier, not a filter output)');
  }
  if (!labelRe(audioMap.slice(1, -1)).test(fc)) fail('audio map names a label the filtergraph never declares');
  if (!audioLabels.length) fail('audio map set but no narration track was declared');
  for (const l of audioLabels) {
    if (!labelRe(l).test(fc)) fail(`declared narration track [${l}] never appears in the filtergraph`);
  }
}

export function concatClips(inputs: string[], output: string, opts?: ConcatOptions): Promise<MatchCutReport | undefined> { return (async () => {

  // Smooth dissolve transitions (xfade) instead of hard cuts. All clips are
  // rendered to the same 1080x1920 / 30fps / yuv420p in renderClip, so they can
  // be crossfaded directly. Each xfade overlaps by TRANSITION_MS.
  // SEAMLESS STITCHING (owner Sep 17): default transition 800ms.
  // THE JOIN IS A CROSSFADE, NEVER A DIP THROUGH BLACK (owner, Nov 30 2026 — her real
  // 15s Faceless render, project a8f11132). That render was assembled with
  // `xfade=transition=fadeblack`, which fades the outgoing picture DOWN TO BLACK and
  // the incoming one UP FROM BLACK: the finished 15.4s file carried 0.2s of black at
  // BOTH joins (measured 5.33-5.57s and 10.03-10.23s), the QC gate blocked it, and she
  // was told her video was not made. `fade` is a straight CROSSFADE — every frame of
  // the join is a weighted average of the two pictures, which can never be darker than
  // the darker of them — so two lit scenes cannot produce a black frame at a join.
  // (Oct 12's "transition flash" was a ghost of the previous photo bleeding into the
  // next scene; a black flash is the worse defect and the gate refuses it, so the
  // crossfade is the join that ships.) The 800ms is preserved on purpose: it is
  // deep-baked in the planner band math (DISSOLVE_OVERLAP_SECONDS /
  // dissolveCompensatedSceneSum / normalizePlanTimeBudget and the 29.5-30.5s
  // delivery; an assembly/planner 500/800 mismatch drifted every duration suite).
  // The tpad clone-tail guard below still prevents any EOF black.
  // SCENE_TRANSITION_MS env remains the override.
  const DURATION_MS = process.env.SCENE_TRANSITION_MS ? Number(process.env.SCENE_TRANSITION_MS) : 800;
  const TR_MS = Math.min(DURATION_MS, 1000);
  if (inputs.length === 1) {
    const cmd = ffmpeg().input(inputs[0]);
    cmd.outputOptions(['-c:v','libx264','-pix_fmt','yuv420p','-r','30']);
    // single-input re-encode carries all streams (incl. audio) through by default
    return new Promise<MatchCutReport | undefined>((res, rej) => {
      cmd.save(output).on('end', () => res(undefined)).on('error', rej);
    });
  }
  const probe = (f: string): { seconds: number; hasAudio: boolean; audioSeconds: number } => {
    try {
      const dur = execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',f],{maxBuffer:1024*1024,timeout:mediaToolTimeoutMs('ffprobe')}).toString().trim();
      const seconds = Number.isFinite(parseFloat(dur)) ? parseFloat(dur) : 3;
      let hasAudio = false;
      let audioSeconds = 0;
      try {
        const a = execFileSync('ffprobe',['-v','error','-select_streams','a','-show_entries','stream=codec_type','-of','csv=p=0',f],{maxBuffer:1024*1024,timeout:mediaToolTimeoutMs('ffprobe')}).toString().trim();
        hasAudio = a.length > 0;
        if (hasAudio) {
          // Duration of the FIRST audio stream (the narration track); falls back
          // to the container duration when the stream duration is unavailable.
          const ad = execFileSync('ffprobe',['-v','error','-select_streams','a:0','-show_entries','stream=duration','-of','default=noprint_wrappers=1:nokey=1',f],{maxBuffer:1024*1024,timeout:mediaToolTimeoutMs('ffprobe')}).toString().trim();
          const aDur = parseFloat(ad);
          audioSeconds = Number.isFinite(aDur) && aDur > 0 ? aDur : seconds;
        }
      } catch { hasAudio = false; }
      return { seconds, hasAudio, audioSeconds };
    } catch { return { seconds: 3, hasAudio: false, audioSeconds: 0 }; }
  };
  const tr = TR_MS/1000;
  // ── MATCH-CUT JOIN (SCENE MODE — owner Nov 2) ────────────────────────────
    // The transition is GONE, not shortened: no xfade, no dip to black, no
    // cross-dissolve. Before anything is assembled, the join service
    //   1. cuts any black run off either end of every clip (blackdetect), then
    //   2. searches the last 0.4s of clip A against the first 0.4s of clip B and
    //      cuts both on the pair with the smallest frame difference.
    // The per-join material this removes is the same 800ms the old xfade used to
    // OVERLAP — so `tr` below becomes the join's CUT ALLOWANCE and the delivered
    // length arithmetic (and therefore every planner/delivery-band guarantee) is
    // unchanged: sum(clips) − tr×(n−1) seconds, exactly as before.
    let matchCutReport: MatchCutReport | undefined;
    if (opts?.join === 'match-cut') {
      // The delivered length contract is unchanged: sum(clips) − tr×(n−1). With
      // match-cut, tr is what each join FOLDS AWAY instead of what it overlaps.
      const declaredTotal = inputs
        .map((f) => probe(f).seconds)
        .reduce((a: number, b: number) => a + b, 0) - tr * Math.max(0, inputs.length - 1);
      const workDir = opts.joinWorkDir || path.join(process.cwd(), 'temp', 'scene-projects', 'join-cut');
      const plan = await planMatchCutCuts(inputs, {
        workDir,
        targetSeconds: declaredTotal,
        label: opts.joinLabel,
      });
      inputs = plan.paths;
      matchCutReport = plan.report;
      const worst = matchCutReport.worstCutPsnr;
      const line = `join_match_cut clips=${inputs.length} worstPsnr=${worst} visible=${matchCutReport.visibleJoins} blackTrimmed=${matchCutReport.blackTrimmedSeconds}s delivered=${matchCutReport.deliveredSeconds}s target=${matchCutReport.targetSeconds}s`;
      if (worst < JOIN_VISIBLE_PSNR) console.error(`[MATCH-CUT] JOIN VISIBLE — ${line}`);
      else if (worst < JOIN_GOOD_PSNR) console.warn(`[MATCH-CUT] join weaker than a true match — ${line}`);
      else console.log(`[MATCH-CUT] ${line}`);
    }
  return new Promise<MatchCutReport | undefined>((resolve, reject) => {
  try {
    // First pass: probe each clip's duration + whether it has an audio track so
    // xfade offsets are exact and audio can be crossfaded and mapped into the final.
    const probes = inputs.map(probe);
    const seconds = probes.map(p => p.seconds);
    // ── INPUT PICTURE GATE (owner launch render #3, Nov 4 2026) ───────────────
    // The graph below maps `[i:v]` for EVERY input, so a clip with no video stream
    // dies inside ffmpeg with "Stream map '0:v:0' matches no streams" — the exact
    // error that threw away three fully-paid renders. The join helpers now refuse
    // to write such a clip; this is the BOUNDARY check, so no path (join, mode,
    // retry, a future helper) can hand the concat a file without a picture.
    inputs.forEach((f, i) => assertClipPicture(f, `concatClips input ${i}`, false));
    // With match-cut the neighbours SHARE NO TIME: the audio timeline advances by the
    // full kept length of every clip, so the overlap term is zero.
    const trUsed = matchCutReport ? 0 : tr;
    // ── BLACK-FLASH GUARD (owner Sep 17: "0.5s xfade ... flashed black") ─────
    // The old chain set offset+duration == clip end EXACTLY; on MP4s where the
    // container duration is a hair longer than the decodable frame PTS, the fade's
    // last frame(s) request a frame past EOF → ffmpeg emits a black/dark hold for
    // 1–2 frames at every cut. Fix: clone-pad EVERY input's tail (tpad stop_mode
    // =clone) so the fade always completes on real/cloned frames, then trim the
    // output back to the planned total with -t. Pad = tr + 0.15s safety margin.
    const tailPad = (tr + 0.15).toFixed(3);
    // videoTotalMs is the FIXED delivery budget (sum - dissolve overlaps). The
    // narration scheduler below may push tracks later for single-voice, but the
    // delivered length must stay exactly this budget (29.5-30.5s owner band), so
    // totalSec stays anchored to it and the audio clamp keeps speech inside it.
    const videoTotalMs = Math.round((seconds.reduce((a,b)=>a+b,0) - trUsed * Math.max(0, inputs.length - 1)) * 1000);
    const totalSec = (videoTotalMs / 1000).toFixed(3);
    const filter = [];
    let offsetAcc = 0;
    // Per-input clone-tail pad (video only; audio handled below by acrossfade):
    // [i:v]tpad=...:[i:p] — every input is extended so NO xfade ever reads EOF.
    let videoMapLabel = `[v${inputs.length-1}]`;
    if (matchCutReport) {
      // MATCH-CUT: plain concatenation. NOT ONE FRAME of the boundary is blended,
      // faded or held — the two clips butt up against each other exactly on the
      // frame pair the search picked. `setsar=1` + `fps` keep the filter's stream
      // contract identical across inputs (a mismatched PAR is a hard concat error).
      for (let i = 0; i < inputs.length; i++) {
        filter.push(`[${i}:v]fps=${30},setsar=1,setpts=PTS-STARTPTS[v${i}p]`);
      }
      filter.push(`${inputs.map((_, i) => `[v${i}p]`).join('')}concat=n=${inputs.length}:v=1:a=0[vout]`);
      videoMapLabel = '[vout]';
    } else {
      for (let i = 0; i < inputs.length; i++) {
        filter.push(`[${i}:v]tpad=stop_mode=clone:stop_duration=${tailPad}[v${i}p]`);
      }
      // xfade chain (VIDEO) over the PADDED labels. IMPORTANT: padding only extends
      // each input's TAIL (start PTS unchanged), so xfade offsets computed from the
      // ORIGINAL probed durations stay exact AND the fade-out region always has
      // real frames to read — deterministic no-black at the boundary.
      offsetAcc = Math.max(0, seconds[0] - tr);
      filter.push(`[v0p][v1p]xfade=transition=fade:duration=${tr}:offset=${offsetAcc.toFixed(3)}[v1]`);
      for (let i=2;i<inputs.length;i++){
        offsetAcc = Math.max(0, offsetAcc + seconds[i-1] - tr);
        filter.push(`[v${i-1}][v${i}p]xfade=transition=fade:duration=${tr}:offset=${offsetAcc.toFixed(3)}[v${i}]`);
      }
    }
    // ── AUDIO: carry each clip's narration through with acrossfade between
    //    consecutive audio-bearing clips (same overlap tr as the video xfade), then
    //    map it into the output. This was the missing piece — the old assembler ran
    //    xfade on video only and mapped ONLY [vN], silently dropping every clip's
    //    audio track (the gpt-audio narration), producing a silent final MP4.
    const anyAudio = probes.some(p => p.hasAudio);
    const audioFilter: string[] = [];
    // Per-track narration chains ([i:a]aformat/atrim/asetpts/apad/fades/adelay ->
    // [adN]). Declared OUTSIDE the anyAudio block so the filtergraph below can
    // always prepend them — the Oct 9 acceptance render proved the graph broke
    // ("Invalid stream specifier: ad0") because these definitions were never
    // joined into -filter_complex while the final concat referenced their labels.
    const aParts: string[] = [];
    /** Labels of the narration tracks that were ACTUALLY declared in the graph.
     *  The `-map` arguments are derived from THIS array and nothing else, so a map
     *  can never name a label the filtergraph does not produce. */
    const aIns: string[] = [];
    let audioMap: string | null = null;
    if (anyAudio) {
      // AUDIO FIT + BOUNDARY PLACEMENT (owner Oct 9 — F2 "last words cut short"):
      // acrossfading consecutive tracks with the video-xfade overlap (tr=800ms)
      // faded the FIRST ~0.8s of every narration after scene 1 in from silence
      // (heard as the previous line being swallowed). Fix: place each narration
      // at its OWN scene's global start (same offset math as the video xfade),
      // fit it to its own window with 30ms edge fades (click guard), pad each
      // track out to the video total and amix them on the shared timeline —
      // full loudness at the scene boundary, zero bleed either direction.
      let aIdx = 0;
      let sumPrev = 0;
      // SINGLE-VOICE GUARANTEE (RENDER #5 ADJUST — owner Oct 12 "6s voice-overlap"):
      // every narration after the first is placed at the LATER of (its own scene's
      // video start) and (the PREVIOUS narration's speech end). With long TTS lines
      // that run right up to their window (scene 1's 6s/6.1s in render #5), the old
      // schedule anchored track i+1 at `videoStart - tr`, so track i's still-spoken
      // tail overlapped the NEXT line's start (audible as two voices talking over
      // each other at the 6s mark). Sequential placement lets the previous line
      // FINISH (a natural prosodic carryover — the picture may dissolve while the
      // voice completes, never two voices at once), then the next line begins.
      // TRUE SPEECH END per track (RENDER #5 ADJUST, owner Oct 12 "6s voice-overlap"):
      // renderClip pads EVERY clip's audio out to the full scene window
      // (apad=whole_dur=effective), so the stream length (probes[i].audioSeconds) is
      // ~the WINDOW, not the speech. Anchoring sequential placement on the padded
      // length would make the scheduler think each line fills its whole window (and
      // the fail-closed invariant below would trip on the filler). Decode each clip's
      // audio ONCE and back-scan for the first non-silent sample (threshold -44 dBFS;
      // the AAC apad floor is ~-80 dB) — the TRUE narration end, the same length
      // renderClip's atrim already preserved. Deterministic, zero paid APIs.
      // SHARED with the live assembly's measured-truth window sizing
      // (task 42ff404a): the planner and the invariant MUST measure the same way.
      const speechEndOf = (f: string): number => measureTrueSpeechEndMs(f) / 1000;
      let prevSpeechEndMs = 0;
      for (let i = 0; i < inputs.length; i++) {
        if (!probes[i].hasAudio) { sumPrev += probes[i].seconds; continue; }
        // trUsed (not tr): with match-cut nothing is overlapped, so scene i starts
        // exactly where the kept clips before it END. Narration stays on its picture.
        const videoStartMs = Math.max(0, Math.round((sumPrev - trUsed * i) * 1000));
        const win = probes[i].seconds;
        const trueSpeech = speechEndOf(inputs[i]);
        // Fit = the REAL narration end (+50ms sample guard, capped to the stream
        // length). Never trims speech — renderClip already fitted the TTS to the
        // window at the source; this only tells the scheduler how long the voice
        // actually runs.
        const fitBase = trueSpeech > 0 ? Math.min(trueSpeech + 0.05, probes[i].audioSeconds) : probes[i].audioSeconds;
        // A LINE IS NEVER TRIMMED TO ITS WINDOW (rule 37 — every word of every spoken
        // line, or the fit shortens elsewhere). `win` is the PICTURE's window, not a
        // budget for the voice: this used to clamp the narration to it
        // (`min(fitBase, win)`), which cut the end of a sentence whenever a scene's
        // speech ran longer than the window it was planned with — the closing line of
        // a grown scene (planned 5s, spoken 8s) went out as "…dot" with no "com". The
        // words win: the track keeps its whole measured speech, the sequential
        // placement below stops the next line starting on top of it, and the ONE
        // length fit at the end of the pipeline compresses the whole shot onto the
        // length the client picked. Only the room actually left in the file may
        // shorten a track, and when even that cannot hold the line the render fails
        // naming the scene instead of shipping half a word.
        const speechNeedSec = Math.max(0.05, fitBase);
        const roomMs = Math.max(0, videoTotalMs - videoStartMs - 100);
        if (speechNeedSec * 1000 > roomMs + 5) {
          throw new Error(
            `NARRATION_TRACK_TRUNCATED track=${aIdx} window=${win.toFixed(2)}s speech=${speechNeedSec.toFixed(2)}s room=${(roomMs / 1000).toFixed(2)}s — the narration cannot fit in the ${(videoTotalMs / 1000).toFixed(1)}s file without cutting the last word. Refusing to deliver a line cut mid-word.`,
          );
        }
        const fit = Math.min(speechNeedSec, roomMs / 1000).toFixed(3);
        // FINAL-BUDGET CLAMP (single-voice + never cut the last word + never drift
        // past the planned band): the track starts at the LATER of its own video
        // start and the previous track's speech end — but never so late that its
        // speech would run past the video total (100ms rounding guard). Cumulative
        // overfill (pathological; planner narration-room headroom prevents it) keeps
        // the previous line's tail completing over the boundary instead of pushing
        // the delivered length out of band.
        const fitMs = Math.round(parseFloat(fit) * 1000);
        const maxStartMs = Math.max(videoStartMs, videoTotalMs - fitMs - 100);
        const startMs = Math.max(videoStartMs, Math.min(prevSpeechEndMs, maxStartMs));
        // FAIL-CLOSED SINGLE-VOICE INVARIANT (owner Oct 12 — "lines must never
        // play on top of each other"): if the final-budget clamp FORCES this
        // track to start before the previous narration finished (cumulative
        // overfit beyond the video budget), throw a precise error instead of
        // shipping overlapping voices. Normal operation never reaches here —
        // planner narration rooms + the dissolve-compensated band keep cumulative
        // speech inside the budget; a visible failed render is safer than two
        // voices at once. This guard is MODE-AGNOSTIC: Scene, Faceless and the
        // rebuilt Neural Twin (PR #115) all assemble through concatClips and
        // inherit it.
        if (startMs < prevSpeechEndMs - 5) {
          throw new Error(
            `NARRATION_OVERLAP_INVARIANT track=${aIdx} start=${startMs}ms < prevSpeechEnd=${prevSpeechEndMs}ms — script overfits the ${(videoTotalMs / 1000).toFixed(1)}s budget; shrink narration rooms at the planner`,
          );
        }
        const fadeOut = Math.max(0, parseFloat(fit) - 0.05).toFixed(3);
        // ONSET-INTEGRITY FADE (RENDER #7 PREP — owner ADJUST #2 "stitch at scene
        // junctions" / "G of 'Go' truncated"): the old afade=t=in:d=0.03 (30ms) ran
        // over the first speech phoneme — TTS clips lead with only ~10-60ms of
        // silence, so 30ms of fade landed ON the onset and swallowed the plosive
        // burst ("G" of "Go" measured -4dB head dip in render #6) and softened the
        // first vowel ("and-" at the scene 1→2 junction). The fade exists ONLY as a
        // click guard at the track head; 5ms is enough to break the sample-boundary
        // click while ending BEFORE any speech (attack lands at full level, burst
        // intact — proven by the onset-integrity assertion in the boundary fixture).
        const headFadeS = 0.005;
        // Each narration is edited to fit its own window, padded with silence out
        // to EXACTLY the video total (apad whole_dur = totalSec - start), then
        // adelay'd to its own scene's global start. The tracks are then mixed on
        // the shared timeline with amix (NOT concat): concat re-anchors every
        // stream at sample 0 of its concat slot, which silently cancels the
        // adelay shifts and stacks all narrations at 0/N/2N — the F2 defect
        // reproduced by the real ffmpeg fixture. amix preserves each track's
        // real timeline position; normalize=0 keeps full loudness (default
        // normalizes by 1/inputs, which would attenuate single-voice passages).
        const padTo = Math.max(0.05, parseFloat(totalSec) - startMs / 1000).toFixed(3);
        aParts.push(`[${i}:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${fit},asetpts=N/SR/TB,afade=t=in:d=${headFadeS},afade=t=out:st=${fadeOut}:d=0.03,apad=whole_dur=${padTo},adelay=${startMs}:all=1[ad${aIdx}]`);
        aIns.push(`[ad${aIdx}]`);
        aIdx++;
        prevSpeechEndMs = startMs + fitMs;
        sumPrev += win;
      }
      if (aIns.length === 1) {
        // BRACKETS KEPT (owner Nov 4 launch render): stripping them turned
        // `-map [ad0]` into `-map ad0`, which ffmpeg reads as a STREAM SPECIFIER,
        // not a filtergraph output — "Invalid stream specifier: ad0. / Stream map
        // 'ad0' matches no streams." and the whole render failed after every paid
        // stage. The label is a filter output; it is always mapped as one.
        audioMap = aIns[0];
      } else if (aIns.length > 1) {
        audioFilter.push(`${aIns.join('')}amix=inputs=${aIns.length}:duration=longest:normalize=0,atrim=0:${totalSec}[aout]`);
        audioMap = '[aout]';
      }
    }
    return void (async()=>{
      const fc = [...filter, ...aParts, ...audioFilter].join(';');
      // STRUCTURAL INVARIANT (third time is not allowed to happen): the maps and
      // the graph are checked against each other HERE, for BOTH join types, before
      // ffmpeg is ever spawned. Oct 9 broke the xfade graph this way; Nov 4 broke
      // the match-cut graph the same way, at the cost of a full $2.46 render.
      assertAudioGraphIntegrity({
        filterComplex: fc,
        videoMap: videoMapLabel,
        audioMap,
        audioLabels: aIns.map((l) => l.slice(1, -1)),
      });
      const args:string[] = [];
      inputs.forEach(i=>{ args.push('-i',i); });
      args.push('-filter_complex', fc, '-map', videoMapLabel);
      if (audioMap) { args.push('-map', audioMap, '-c:a','aac','-b:a','128k'); }
      args.push('-t', totalSec, '-c:v','libx264','-pix_fmt','yuv420p','-r','30','-y',output);
      execFile('ffmpeg',args,{maxBuffer:32*1024*1024, timeout: mediaToolTimeoutMs('ffmpeg')},(err,_stdout,stderr)=>{
        if (err && isMediaToolTimeout(err)) reject(mediaToolTimeoutError('ffmpeg', 'concatClips'));
        else if(err) reject(new Error((matchCutReport ? 'ffmpeg match-cut concat' : 'ffmpeg xfade') + ' exited with code '+(err.code??'')+': '+String(stderr||err.message).split('\n').filter(Boolean).slice(-4).join(' ')));
        else resolve(matchCutReport);
      });
    })();
  } catch(e:any){
    reject(new Error((opts?.join === 'match-cut' ? 'match-cut join failed: ' : 'xfade concat failed: ')+e.message));
  }
  });
  })();
}
/** Max Scene-Based video duration (3 minutes). Durations above this are rejected at the route. */
export const MAX_SCENE_DURATION = 180;
/** Target ~1 scene per 6s of video so every scene stays a short, renderable single Sora shot. */
const SECONDS_PER_SCENE = 6;
const MIN_SCENES = 3;
const MAX_SCENES = 60;
/** Bounded parallelism for scene generation — a 3-min (15–30 scene) video must NOT fire
 *  that many concurrent Sora/gpt-audio calls (rate limits, cost spike, memory). */
const SCENE_CONCURRENCY = 3;
/**
 * WHOLE-VIDEO VEO MOTION (owner Nov 2): every scene of a Scene video now gets its
 * own Veo call, so a 5-scene video is FIVE calls. Windows are independent and each
 * one's operation name is persisted BEFORE it is polled (exactly-once), so a
 * bounded number may run at once.
 *   MEASURED, not estimated: one 4s / 720p / 9:16 image-to-video call took
 *   54.7s end to end on 2026-11-02 (token 0.14s, create 0.62s, 10 polls at 5s).
 *   Five SEQUENTIAL 6s calls would be ~5 minutes and would blow the old per-span
 *   deadline; three at a time fits comfortably.
 *   3 is also the ceiling that keeps the pre-pass's still renders inside the box.
 */
const VEO_WINDOW_CONCURRENCY = 3;
/** Initial call + EXACTLY ONE retry, and only on a proven objective failure. */
const VEO_WINDOW_MAX_ATTEMPTS = 2;
/**
 * Motion pre-pass deadline, sized from the MEASURED 54.7s/call: 5 windows at
 * concurrency 3 = 2 waves (~2 min of Veo) + up to 5 stills at the 300s gpt-image
 * window in the worst case. 12 minutes is generous and still well inside a
 * Railway request — the old SCENE_DEADLINE_MS (7 min) was sized for TWO windows.
 */
const VEO_PREPASS_DEADLINE_MS = 12 * 60 * 1000;
/** The deadline in force. Overridable ONLY so the suite can drive the real worker
 *  through an expiry in milliseconds instead of twelve minutes (defect A1: the
 *  expiry path had no test at all, which is how it silently threw away a take that
 *  had already been paid for). Production reads the constant above. */
export function veoPrepassDeadlineMs(): number {
  const raw = Number(process.env.VEO_PREPASS_DEADLINE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : VEO_PREPASS_DEADLINE_MS;
}
/**
 * PER-WINDOW DEADLINE - strictly shorter than the span budget above, and that
 * relationship is the whole point (owner, Nov 10: "as fast and as best as
 * possible"). The span budget is a backstop for the WHOLE pre-pass; on its own a
 * single hung window holds every other window's picture hostage for twelve
 * minutes and, before A1, then threw away the takes that had already landed. A
 * window is abandoned HERE instead: the other windows keep their motion, the lost
 * one falls back to its designed still (named on its own scene), and the client
 * waits minutes for a video instead of tens of minutes for a provider.
 *
 * Sized from the MEASURED 54.7s per call (2026-11-02, 4s/720p/9:16): 5 minutes is
 * ~5x that, leaves room for the one retry plus the download, sits comfortably
 * inside the 12-minute span budget, and is below Veo's own 10-20 minute poll cap
 * so it fires FIRST - by design. The span ceiling is deliberately NOT raised:
 * a longer ceiling makes every video slower and fixes nothing.
 */
const VEO_WINDOW_DEADLINE_MS = 5 * 60 * 1000;
/** The per-window deadline in force. Overridable ONLY so the suite can drive the
 *  real worker through a hung window in milliseconds instead of five minutes;
 *  production reads the constant above. */
export function veoWindowDeadlineMs(): number {
  const raw = Number(process.env.VEO_WINDOW_DEADLINE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : VEO_WINDOW_DEADLINE_MS;
}
/** Per-scene provider deadline (unchanged from prior behaviour). */
const SCENE_DEADLINE_MS = 7 * 60 * 1000;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** Scale the number of scenes with the duration target: ~1 scene per 6s, 3..60 scenes. */
function targetSceneCount(durationTarget: number): number {
  return clamp(Math.round(durationTarget / SECONDS_PER_SCENE), MIN_SCENES, MAX_SCENES);
}

/** CONTENT HYGIENE (owner Sep 28): narration is FINISHED COPY ONLY. Plan-speak
 *  and prompt echoes must never reach GPT-Audio or the final video. This pure
 *  checker flags the arc-template labels and planner-echo phrases the owner saw
 *  in her Faceless video ("Opening — introducing", "The payoff:", "Call to action:",
 *  "we'll walk through", "in this video", scene refs, consultant/planner framing).
 *  Content-bearing lines that merely start with the same word (e.g. "Opening with
 *  the lavender palette...") are NOT flagged — only exact plan-speak shapes. */
export function isPlanSpeakNarration(narration: string | null | undefined): boolean {
  const t = String(narration || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/(?:^Opening[\u2014\u2013:\s]+introducing|^Getting started:|^Now it comes together\s*[\u2014\u2013:]|^The payoff:|^Call to action:|^Step [0-9]+(?: of [0-9]+)?:|^Scene[\u2014\u2013:\s]+[0-9]+)/i.test(t)) return true;
  if (/we(?:'|’|‘)ll (?:walk|talk) (?:you )?through|\bin this video\b|\bvisual prompt\b|\bnarration[\u2014\u2013:]/i.test(t)) return true;
  if (CONSULTANT_META_PATTERN.test(t)) return true;
  return /what niche should we dominate|describe the vibe|backgrounds, motion graphics|say hello to this upgrade|tap the wand to generate/i.test(t);
}
/**
 * Map `fn` over `items` with at most `limit` promises in-flight at once. Preserves
 * input order in the result. Prevents 30–60 concurrent provider calls on long videos.
 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      out[cur] = await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return out;
}

function parseNarrationRole(s: any): 'avatar-dialogue' | 'narrator' | undefined {
  const r = String(s?.narrationRole || s?.narration_role || '').toLowerCase();
  if (r === 'avatar-dialogue' || r === 'avatar' || r === 'talking-avatar') return 'avatar-dialogue';
  if (r === 'narrator' || r === 'voiceover') return 'narrator';
  return undefined;
}

/** Scenes that CANNOT be rendered as planned (owner, 23 Nov — "never basic"):
 *  a voiced scene with nothing to say, or any scene with nothing to show. This is
 *  a REFUSAL, never a fill: the pipeline used to pad exactly these slots from the
 *  deterministic template arc, which is how a line nobody planned reached a
 *  delivered video. Pure; used by the planning gate and by the $0 fixture. */
export function planScenesMissingCopy(
  script: SceneScript[],
  opts: {
    requireNarration: boolean;
    /** Scenes left silent ON PURPOSE because none of the client's whole sentences
     *  fitted them (owner, Dec 11 — run 2fc964d9). A scene that says nothing because
     *  the client's own copy ran out is not a copy gap: refusing the video for
     *  obeying her brief would be worse than no gate at all. */
    allowSilent?: number[] | null;
  },
): { missingNarration: number[]; missingVisual: number[] } {
  const missingNarration: number[] = [];
  const missingVisual: number[] = [];
  const silent = new Set(opts.allowSilent ?? []);
  for (const s of script) {
    if (opts.requireNarration && !String(s.narration ?? '').trim() && !silent.has(s.sceneNumber)) missingNarration.push(s.sceneNumber);
    if (!String(s.visualPrompt ?? '').trim()) missingVisual.push(s.sceneNumber);
  }
  return { missingNarration, missingVisual };
}

function parseScenes(raw: any, idea: string, durationTarget = 30): SceneScript[] {
  const count = targetSceneCount(durationTarget);
  const candidates = Array.isArray(raw) ? raw : (Array.isArray(raw?.scenes) ? raw.scenes : []);
  const base = Math.floor(durationTarget / count);
  const rem = durationTarget - base * count;
  // NO PLAN → NO INVENTED COPY (owner, 23 Nov — "never basic"). This function used
  // to build a deterministic template arc — a "Say hello to <subject>." hook plus
  // four claim-free filler beats and a stock "cinematic establishing shot" — and
  // pad every scene the planner under-delivered with it, so a video could ship
  // speaking a line nobody planned. The template is GONE: a scene carries the
  // planner's own copy or it carries nothing, and `planScenesMissingCopy` refuses
  // the video at the gate. The scene COUNT is kept so the plan shape stays stable
  // for QC and for the downstream sizing passes.
  //
  // IMPORTANT: do NOT clamp the candidate index to the last element — clamping made
  // every beyond-range slot a CLONE of the final scene (typically the CTA), which is
  // why longer videos repeated the same visuals.
  //
  // FALLBACK COST GUARD (D): honor an EXPLICIT visualType, but cap motion scenes to
  // AT MOST ONE (the most important block); every other scene becomes a 'still'
  // (gpt-image-2 + Ken Burns, ~free). So a malformed plan degrades to ≤1 Sora call.
  const wantMotion = candidates
    .map((c: any) => c?.visualType || c?.type || c?.sceneType)
    .map((t: any) => String(t || '').toLowerCase());
  let motionUsed = false;
  return Array.from({ length: count }, (_, i) => {
    const s = candidates[i];
    const askedMotion = wantMotion[i] === 'motion' || wantMotion[i] === 'sora';
    const keepMotion = askedMotion && !motionUsed;
    if (keepMotion) motionUsed = true;
    const duration = base + (i < rem ? 1 : 0);
    const spoken = sceneCopyOrFallback(s?.narration, duration, true);
    // Plan-speak / internal-brief echo / chat residue is NOT copy: the line is
    // BLANKED (never replaced by a stock line) and the gate refuses the plan.
    // Deliberate user LINE_CHANGE edits bypass this upstream via allowPlanSpeak.
    const narration = isPlanSpeakNarration(spoken) || isInternalBriefEcho(spoken) || isChatResidueText(spoken) ? '' : spoken;
    return {
      sceneNumber: i + 1,
      duration,
      visualType: keepMotion ? 'motion' : 'still',
      ...(keepMotion ? { soraBlock: 0 } : {}),
      narration,
      ...(parseNarrationRole(s) !== undefined ? { narrationRole: parseNarrationRole(s) } : {}),
      visualPrompt: sceneCopyOrFallback(s?.visualPrompt || s?.visual_prompt, duration, false),
    };
  });
}
/**
 * Pull the soraContent block prompts out of a raw planner payload: tolerates the
 * legacy single-OBJECT form (coerced to a 1-element array so no previously-valid
 * plan is rejected), filters empty prompts, and slices to the owner's duration-
 * scaled budget. Shared by parseScenePlan (prompt pairing) and the Scene MOTION
 * FLOOR so both see the identical, budget-capped block list.
 */
export function extractSoraBlockPrompts(raw: any, budget: number): string[] {
  const soraRaw = raw?.soraContent;
  const soraBlocks = Array.isArray(soraRaw) ? soraRaw : (soraRaw && typeof soraRaw === 'object' ? [soraRaw] : []);
  return (soraBlocks as any[])
    .filter((b: any) => b && typeof b === 'object' && String(b?.prompt || '').trim().length > 0)
    .map((b: any) => String(b.prompt))
    .slice(0, Math.max(0, budget));
}
/**
 * Parse the GPT 5.2 DIRECTOR output into the executable scene list.
 *
 * - FACELESS: legacy scene-script shape (scenes[] of {sceneNumber,duration,visualType,
 *   narration,visualPrompt}) → parseScenes() → stills forced downstream.
 * - SCENE (hybrid, owner-locked): the director emits a FULL-VIDEO PLAN with
 *   `soraContent` (ONE call budget since Sep 14: an ARRAY whose FIRST block's prompt
 *   rides the single 16s take; the legacy multi-block / single-OBJECT forms are
 *   tolerated and coerced to the 1-element slice so no previously-valid plan is
 *   rejected) + `scenes[]` where the director
 *   types up to `budget` scenes "sora" (the motion-worthy beats: hero open, mid
 *   transformation, payoff/CTA) and the rest "gpt-image" stills that FFmpeg animates
 *   with Ken Burns (mirroring Faceless). We read the scene list with per-scene
 *   type→visualType mapping, pair the soraContent block prompts to the sora scenes
 *   IN ORDER (scene #i "sora" ↔ soraContent[i]), cap motion scenes to the budget
 *   (any extra "sora" typed scenes are coerced to stills — Sora spend never exceeds
 *   the owner's duration-scaled budget), and append each block's consolidated prompt
 *   to its scene's visualPrompt so processScene knows it's the call to make.
 *
 * If the planner returns the legacy shape (or nothing), we fall back to parseScenes()
 * so Scene still renders (motion scenes stay Sora per scene — degraded but functional).
 */
export function parseScenePlan(raw: any, idea: string, durationTarget: number, mode: 'faceless' | 'scene'): SceneScript[] {
  if (mode === 'faceless') {
    // FACELESS MOTION (owner, Nov 10 — rev 192). What CHANGED: the old hard-lock
    // forced every scene to a still, which locked Faceless out of the Veo motion it
    // now carries. What did NOT change: the PLANNER never buys motion in Faceless —
    // soraContent blocks are never paired here, and the still/motion split is
    // decided deterministically downstream by planFacelessVeoSpans (hook + payoff,
    // two 8s calls = 16s), which overwrites whatever visualType the model asked for.
    return parseScenes(raw, idea, durationTarget).map(s => ({ ...s, soraBlock: undefined }));
  }
  const scenesRaw = Array.isArray(raw) ? raw : (Array.isArray(raw?.scenes) ? raw.scenes : []);
  const budget = soraCallBudget(durationTarget);
  const usableBlocks = extractSoraBlockPrompts(raw, budget);
  const hasSoraTyped = scenesRaw.some((s: any) => String(s?.type || s?.sceneType || '').toLowerCase() === 'sora');
  if (usableBlocks.length > 0 && scenesRaw.length >= 2 && hasSoraTyped) {
    const totalPlan = scenesRaw.reduce((a: number, s: any) => a + (Number.isFinite(Number(s?.duration)) ? Number(s.duration) : 0), 0);
    const scale = totalPlan > 0 ? durationTarget / totalPlan : 1;
    const base = Math.floor(durationTarget / Math.max(1, scenesRaw.length));
    const rem = durationTarget - base * scenesRaw.length;
    // Which scene indices keep motion: the FIRST `budget` sora-typed scenes, in
    // video order (deterministic — extra GPT "sora" scenes beyond the budget are
    // coerced to gpt-image stills so Sora spend is always capped by duration).
    const soraSceneIndices = scenesRaw
      .map((s: any, i: number) => (String(s?.type || s?.sceneType || '').toLowerCase() === 'sora' ? i : -1))
      .filter((i: number) => i >= 0);
    const motionIndices = new Set(soraSceneIndices.slice(0, budget));
    let blockIdx = 0;
    const scenes: SceneScript[] = scenesRaw.map((s: any, i: number): SceneScript => {
      const isMotion = motionIndices.has(i);
      const dur = Math.round((Number.isFinite(Number(s?.duration)) ? Number(s.duration) : 0) * scale);
      const blockIdxAtScene = blockIdx;
      const blockPrompt = isMotion ? (usableBlocks[blockIdxAtScene] ?? '') : '';
      if (isMotion && blockPrompt) blockIdx++;
      return {
        sceneNumber: i + 1,
        duration: dur > 0 ? dur : base + (i < rem ? 1 : 0),
        visualType: isMotion ? 'motion' : 'still',
        ...(isMotion ? { soraBlock: blockIdxAtScene } : {}),
        narration: s?.narration || '',
        ...(parseNarrationRole(s) !== undefined ? { narrationRole: parseNarrationRole(s) } : {}),
        visualPrompt: isMotion && blockPrompt ? `${s.visualPrompt || ''} — ${blockPrompt}`.trim() : (s?.visualPrompt || s?.visual_prompt || ''),
      };
    });
    // Normalize the sum to exactly durationTarget (rounding drift).
    const drift = durationTarget - scenes.reduce((a, s) => a + s.duration, 0);
    if (scenes.length) scenes[scenes.length - 1].duration = Math.max(1, scenes[scenes.length - 1].duration + drift);
    return scenes;
  }
  return parseScenes(raw, idea, durationTarget);
}
/** Midsize words never used for the motion-floor keyword scoring (keep the score
 *  deterministic and meaningful — matching on "the/with/into" is noise). */
const FLOOR_STOPWORDS = new Set(['about','after','also','and','are','before','between','can','each','for','from','has','into','its','just','more','not','only','other','over','same','show','some','than','that','their','them','then','the','this','through','very','was','when','where','which','while','who','will','with','you','your']);
const SPAN_TAKE_SECONDS = 16; // owner Sep 14: Scene takes NEVER request '20' — 16s cap ($1.60)
/** IMPORTANT-SECONDS WINDOWS (owner Sep 14, owner #2): each span motion scene's paid
 *  window is sized to its important beat — target ~4-6s, DEFAULT min(duration,5) so the
 *  owner's 3 scene beats sit at ~5s each = 15s ≤ 16 inside ONE take. Her $2.00 bill was
 *  3×6s=18s → the '20' tier; windows keep ALL THREE motion scenes but snap to '16'. */
export const MOTION_WINDOW_TARGET_SECONDS = 5;
export const MOTION_WINDOW_FLOOR_SECONDS = 4;
export interface MotionWindow { sceneNumber: number; motionStartSeconds: number; motionSeconds: number; }
/** Proposed window for ONE motion scene: the beat target (≤5s, ≥1s, never longer than
 *  the scene's own timeline duration). Pure + deterministic. */
export function proposedMotionWindowSeconds(scene: { duration: number }): number {
  const d = Number.isFinite(scene?.duration) ? Math.round(scene.duration) : MOTION_WINDOW_TARGET_SECONDS;
  return Math.min(MOTION_WINDOW_TARGET_SECONDS, Math.max(1, d));
}
/** IMPORTANT-SECONDS PLANNING (owner Sep 14, owner #2 — pure, deterministic, tested):
 *  size each span scene's motion WINDOW to its important beat and persist the exact
 *  take seconds — motionStartSeconds = cumulative start INSIDE the ONE take (s3:0s,
 *  s4:5s, s5:10s for 3×5s), motionSeconds = window length — so slicing + the take
 *  prompt both spend paid motion on the key windows, never full-scene filler.
 *  Targets: 3 scenes at ~5s each (15s ≤ 16) preferred over 2 scenes at 6s. If the
 *  combined beats exceed the 16s take, shrink the LEAST important window first
 *  (reverse span order — the span lead/hero stays longest), never below the 4s floor;
 *  a run that still overflows (5+ motion scenes) truncates from the END. */
export function planMotionWindows(run: SceneScript[]): MotionWindow[] {
  if (!run.length) return [];
  const windows = run.map(s => ({ sceneNumber: s.sceneNumber, sec: proposedMotionWindowSeconds(s) }));
  while (windows.reduce((a, w) => a + w.sec, 0) > SPAN_TAKE_SECONDS) {
    let shrunk = false;
    for (let i = windows.length - 1; i >= 0; i--) {
      if (windows[i].sec > MOTION_WINDOW_FLOOR_SECONDS) { windows[i].sec -= 1; shrunk = true; break; }
    }
    if (!shrunk) {
      // All at the 4s floor but still over 16s (a >4-scene motion run) — keep only the
      // longest prefix that fits (4 × 4s = 16s); the rest fall back to stills.
      windows.length = Math.max(1, Math.floor(SPAN_TAKE_SECONDS / MOTION_WINDOW_FLOOR_SECONDS));
      break;
    }
  }
  let acc = 0;
  return windows.map(w => {
    const out: MotionWindow = { sceneNumber: w.sceneNumber, motionStartSeconds: acc, motionSeconds: w.sec };
    acc += w.sec;
    return out;
  });
}
/** SCENE MOTION FLOOR → SPAN (owner directive, live re-test; 16s + important-seconds
 *  Sep 14): Scene-Based must NEVER render Sora-less, AND the ONE 16s take ($1.60) must
 *  cover MORE than one short scene's IMPORTANT-SECONDS window (the old floor promoted
 *  ONE scene, then renderClip trimmed a 20s take to that scene's ~6s window — discarding
 *  ~14s of paid motion; the 16s cap fixes the 3×6s=18s → '20' tier $2.00 bill). When a
 *  parsed SCENE plan has NO motion at all, deterministically promote the most-important
 *  beat (best keyword overlap with soraContent[0], else the MIDDLE/transformation scene)
 *  to a CONTIGUOUS SPAN of short scenes sharing ONE 16s take (soraBlock=0): K = the max
 *  forward run whose MOTION WINDOWS (proposedMotionWindowSeconds — ≤5s each) sum ≤
 *  SPAN_TAKE_SECONDS — her 5×6s=30s plan → scenes 3,4,5 (3 windows at 5s = 15s ≤ 16) all
 *  covered by one continuous shot at the '16' tier. If the hero is the LAST scene (no
 *  forward room), extend BACKWARD for the nearest contiguous best fit (K ≥ 2 whenever
 *  short scenes exist). The over-budget CAP is preserved (this only ever ADDS motion when
 *  there is none and never exceeds `budget`); budget 0 and plans that already carry motion
 *  are no-ops. Faceless (zero-Sora hard-lock) and Neural Twin never call this.
 */
export function applySceneMotionFloor(script: SceneScript[], soraBlocks: string[], budget: number): SceneScript[] {
  if (budget < 1 || !script.length) return script;
  if (script.some(s => s.visualType === 'motion')) return script;
  const next = script.map(s => ({ ...s }));
  const block = String(soraBlocks?.[0] || '');
  const blockPrompt = block.toLowerCase();
  const words = blockPrompt.split(/\s+/)
    .map(w => w.replace(/[^a-z0-9]/g, ''))
    .filter(w => w.length > 4 && !FLOOR_STOPWORDS.has(w));
  let best = -1;
  let bestHits = 0;
  if (words.length) {
    for (let i = 0; i < next.length; i++) {
      const hay = `${next[i].visualPrompt || ''} ${next[i].narration || ''}`.toLowerCase();
      const hits = words.reduce((a, w) => a + (hay.includes(w) ? 1 : 0), 0);
      if (hits > bestHits) { bestHits = hits; best = i; }
    }
  }
  // No usable block prompt (or no overlap) → the middle scene (the transformation
  // beat) is the deterministic "hero" fallback.
  if (best < 0 || bestHits === 0) best = Math.floor(next.length / 2);
  // SPAN: start AT the hero beat and extend FORWARD while the run's MOTION WINDOWS fit
  // inside ONE 16s take (owner Sep 14, important-seconds): K = the max contiguous run
  // whose proposed windows (3 × 5s = 15s ≤ 16) sum ≤ SPAN_TAKE_SECONDS — her 3×6s=18s
  // case stays on the '16' tier ($1.60) instead of the 18s→'20' ($2.00) bill.
  const windowSum = (i: number): number => proposedMotionWindowSeconds(next[i] || { duration: 0 });
  let lo = best;
  let hi = best;
  let sum = windowSum(best);
  while (hi + 1 < next.length && sum + windowSum(hi + 1) <= SPAN_TAKE_SECONDS) {
    hi += 1;
    sum += windowSum(hi);
  }
  // Nearest contiguous best fit: hero at the END of the plan (no forward room) →
  // extend BACKWARD so the run still captures K ≥ 2 short scenes when possible.
  if (hi === best && best > 0) {
    let sumB = windowSum(best);
    let loB = best;
    while (loB - 1 >= 0 && sumB + windowSum(loB - 1) <= SPAN_TAKE_SECONDS) {
      loB -= 1;
      sumB += windowSum(loB);
    }
    lo = loB;
  }
  const spanSceneNumbers: string[] = [];
  for (let i = lo; i <= hi; i++) {
    next[i].visualType = 'motion';
    next[i].soraBlock = 0;
    spanSceneNumbers.push(`${next[i].sceneNumber}`);
  }
  if (block) {
    // The span-LEAD scene carries the consolidated block prompt so buildSpanPrompt
    // flows the block's continuous-take instruction into the ONE Sora call that now
    // covers ALL K scenes — the take visually runs the whole spanned arc.
    const lead = next[lo];
    if (!`${lead.visualPrompt || ''}`.toLowerCase().includes(blockPrompt.slice(0, 32))) {
      lead.visualPrompt = `${lead.visualPrompt || ''} — ${block}`.trim();
    }
  }
  trace(`scene_motion_floor_span budget=${budget} scenes=[${spanSceneNumbers.join(',')}] sum=${sum}s`);
  return next;
}
/** Build the single consolidated prompt for ONE shared 16s Sora take that flows
 *  through the ENTIRE span (owner directive; important-seconds Sep 14): every scene
 *  beat in plan order plus the soraContent block prompt, so the take runs hook →
 *  transformation → … as ONE fluid unbroken movement (never a single scene's trimmed
 *  fragment). When windows are supplied the prompt names each scene's IMPORTANT
 *  window with explicit second markers ("motion at 0-5s scene 3 beat, 5-10s scene 4,
 *  10-15s scene 5 — ONE continuous take") so Sora spends paid motion on the beats the
 *  planner elected, never arbitrary full-scene-length filler. */
export function buildSpanPrompt(run: SceneScript[], blockPrompt?: string, windows?: MotionWindow[]): string {
  const total = windows && windows.length
    ? windows.reduce((a, w) => a + w.motionSeconds, 0)
    : run.reduce((a, s) => a + (Number.isFinite(s.duration) ? s.duration : 0), 0);
  const takeSeconds = Math.min(SPAN_TAKE_SECONDS, Math.max(1, Math.round(total)));
  const beats = run.map(s => String(s.visualPrompt || '').trim()).filter(Boolean);
  let flow: string;
  if (windows && windows.length) {
    const winDesc = windows.map((w, i) => `${w.motionStartSeconds}-${w.motionStartSeconds + w.motionSeconds}s scene ${w.sceneNumber}${beats[i] ? `: ${beats[i]}` : ''}`).join(', ');
    flow = `Render ONE continuous ${takeSeconds}-second single take. The important motion flows through these windows IN ORDER: ${winDesc} — no cuts, no scene changes, one fluid unbroken camera move, same subject throughout.`;
  } else if (beats.length > 0) {
    flow = `Render ONE continuous ${takeSeconds}-second single take that flows seamlessly through these beats IN ORDER as one fluid unbroken camera move — no cuts, no scene changes, no transitions, same subject throughout: ${beats.join(' THEN ')}.`;
  } else {
    flow = `Render ONE continuous ${takeSeconds}-second single take — no cuts, no scene changes, one fluid unbroken camera move.`;
  }
  return blockPrompt ? `${flow} ${blockPrompt}` : flow;
}
/** ONE WINDOW, ONE BEAT (defect A4). `buildSpanPrompt` describes the WHOLE span —
 *  "Render ONE continuous 16-second single take … 0-8s scene 1 … 8-16s scene 5" — and
 *  that same string used to be handed to EVERY window call while the call asked
 *  Vertex for `durationSeconds: 8` with a contradictory "…of this beat only" suffix.
 *  The model was told to render both beats inside each 8-second call: one call, two
 *  beats, neither of them the one that scene needed.
 *
 *  A window's prompt now describes ONLY its own beat and its OWN real length. The
 *  span prompt stays in metadata (it is still the plan's record); it is no longer
 *  what the provider is asked to render.
 *  Pure + deterministic. */
export function buildWindowPrompt(
  w: MotionWindow,
  scene?: { sceneNumber?: number; visualPrompt?: string } | null,
  blockPrompt?: string,
): string {
  const seconds = Number.isFinite(w.motionSeconds) && w.motionSeconds > 0 ? Math.round(w.motionSeconds) : VEO_CALL_SECONDS;
  // ONE MOMENT FOR THE TAKE TOO (owner, Nov 30): the Veo prompt embeds the scene's beat
  // verbatim, so a multi-beat beat reached Veo and it drew the before/after as a SPLIT
  // SCREEN. The same collapse the still path uses runs here, so one scene = one moment
  // on both providers.
  const beat = collapseToSingleMoment(String(scene?.visualPrompt || '')).prompt.trim();
  const head = beat
    ? `Render ONE ${seconds}-second single take of ONE beat: ${beat}`
    : `Render ONE ${seconds}-second single take of ONE beat`;
  const tail = 'No cuts, no scene changes, one fluid unbroken camera move, same subject throughout. ' + SINGLE_SHOT_CLAUSE;
  const block = String(blockPrompt || '').trim();
  return [head + '.', tail, block].filter(Boolean).join(' ');
}
/** Deterministically group every contiguous run of scenes that share a soraBlock into
 *  ONE SoraSpan. On-disk the span maps to EXACTLY ONE 16s Sora call ($1.60, owner Sep
 *  14); each span scene later slices its own IMPORTANT-SECONDS window
 *  [motionStartSeconds, +motionSeconds) out of that same take (t[0..5] → scene 3,
 *  t[5..10] → scene 4, t[10..15] → scene 5 for her 30s plan — 3×5s windows = 15s ≤ 16).
 *  Window sums are capped at SPAN_TAKE_SECONDS (16); trailing same-block scenes beyond
 *  the cap are left OUT of the span (processScene's legacy per-scene take is their
 *  fallback — the floor guarantees this cannot occur for budget-1 plans). Parser legacy
 *  multi-block plans keep ONE span per block: each 16s call may span its own run of
 *  short scenes with its own windows, never merged across blocks. */
export function planSoraSpans(script: SceneScript[], soraBlocks: string[] = []): SoraSpan[] {
  const spans: SoraSpan[] = [];
  let i = 0;
  while (i < script.length) {
    const blk = script[i].soraBlock;
    if (blk === undefined) { i += 1; continue; }
    let sum = 0;
    let j = i;
    while (j < script.length && script[j].soraBlock === blk) {
      const w = proposedMotionWindowSeconds(script[j]);
      if (sum + w > SPAN_TAKE_SECONDS) break;
      sum += w;
      j += 1;
    }
    let run = script.slice(i, j);
    const windows = planMotionWindows(run); // exact important-seconds windows (shrink least-important first)
    if (windows.length < run.length) run = run.slice(0, windows.length);
    if (run.length > 0) {
      const totalSeconds = windows.reduce((a, w) => a + w.motionSeconds, 0);
      spans.push({
        soraBlock: blk,
        sceneNumbers: windows.map(w => w.sceneNumber),
        totalSeconds,
        windows,
        prompt: buildSpanPrompt(run, soraBlocks[blk], windows),
      });
    }
    // Skip any trailing same-block scenes the 16s cap truncated out of this span.
    while (j < script.length && script[j].soraBlock === blk) j += 1;
    i = j;
  }
  return spans;
}
/** VEO WHOLE-VIDEO MOTION (owner, Nov 2 — "lets make the whole 30 seconds motion
 *  with Veo for scene based", "it needs to be 6 seconds calls", "needs to make sure
 *  that it makes the video as clients want").
 *
 *  This REPLACES the 12s / 2-window cap introduced in PR #89 (Sep 21). The rule now:
 *    - EVERY scene of a Scene video gets its OWN motion window. There is no
 *      "important windows only" election — if a scene is on screen, it moves.
 *    - Each window is ONE Veo call sized by nearestLegalVeoSeconds(scene duration):
 *      <6s → 4s, 6.0–6.9s → 6s, >=7s → 8s. A short beat never buys 6s it cannot
 *      use; a long beat is not squeezed into a take that is too short.
 *    - Total billed motion NEVER exceeds the video's own planned duration, and never
 *      exceeds VEO_MOTION_BUDGET_SECONDS (30s = 5 × 6s). A 5-scene 30s video is
 *      5 calls totalling 30s; a 3-scene 18s video is 3 calls totalling 18s.
 *  Pure + deterministic. Faceless and Twin never reach this (zero Veo spend).
 */
export function planVeoSceneWindows(script: SceneScript[]): MotionWindow[] {
  if (!script.length) return [];
  const plannedTotal = script.reduce((a, s) => a + (Number.isFinite(s.duration) ? s.duration : 0), 0);
  const sceneCount = Math.min(script.length, VEO_MAX_MOTION_WINDOWS);
  // THE OWNER'S PLAN (Nov 2): "we can do 4 6 seconds calls and 1 8 second call".
  // The ceiling is the video's own length plus the 2s join slack, and never more
  // than 32s of paid motion — the slack is the material the join folds away.
  const ceiling = Math.min(VEO_MOTION_PLAN_CEILING_SECONDS, Math.max(0, Math.ceil(plannedTotal) + 2));
  const durations = planVeoClipDurations(sceneCount);
  // WHICH SCENE GETS THE 8s CLIP: the one with the LONGEST planned narration window,
  // so the long take is TRIMMED to its slot instead of stretched. Ties go to the last
  // scene (the 8s clip is the last call in the default plan). The sum never changes.
  if (durations.length > 1) {
    let longIndex = durations.length - 1;
    let best = -1;
    for (let i = 0; i < sceneCount; i++) {
      const d = Number.isFinite(script[i].duration) ? script[i].duration : 0;
      if (d >= best) { best = d; longIndex = i; }
    }
    const eightAt = durations.indexOf(8);
    if (eightAt !== -1 && longIndex !== eightAt) {
      durations[eightAt] = 6;
      durations[longIndex] = 8;
    }
  }
  const windows: MotionWindow[] = [];
  let spent = 0;
  let offset = 0;
  for (let i = 0; i < durations.length; i++) {
    let seconds = durations[i];
    // Step down to the nearest legal duration that still fits the ceiling (only
    // reachable for a very short planned video; the 5-scene plan always fits 32s).
    while (seconds > 4 && spent + seconds > ceiling) seconds = seconds === 8 ? 6 : 4;
    if (spent + seconds > ceiling) break;
    windows.push({ sceneNumber: script[i].sceneNumber, motionStartSeconds: offset, motionSeconds: seconds });
    spent += seconds;
    offset += seconds;
  }
  return windows;
}
/** ONE span for the whole video: with per-scene windows the span is just the
 *  container that carries them (soraBlock 0), so the persisted `spans` metadata
 *  shape stays unchanged for every existing reader. */
export function planVeoSceneSpans(script: SceneScript[]): SoraSpan[] {
  const windows = planVeoSceneWindows(script);
  if (!windows.length) return [];
  const run = script.filter((s) => windows.some((w) => w.sceneNumber === s.sceneNumber));
  return [{
    soraBlock: 0,
    sceneNumbers: windows.map((w) => w.sceneNumber),
    totalSeconds: windows.reduce((a, w) => a + w.motionSeconds, 0),
    windows,
    prompt: buildSpanPrompt(run, undefined, windows),
  }];
}
/**
 * FACELESS MOTION WINDOWS — **THE OWNER'S DURATION TABLE** (owner, Nov 19):
 * *"a 10 second video gets 4 seconds of Veo, a 15 second video gets 6, a 30 second
 * video gets 16"* — total Veo seconds per video, not per call. So a 30s video is
 * two 8s calls, a 15s video one 6s call, a 10s video one 4s call; every length in
 * between is interpolated linearly, rounded down, and then rounded down again to
 * the largest legal take plan (4|6|8s, at most two calls) it can host.
 *
 * WHICH scenes move is ELECTED BY IMPORTANCE, from the plan's own words (owner
 * brief, Nov 30 — *"the AI breaks down the video, sending the most important 8
 * seconds to Veo, and the rest where it needs to go gpt image, pan/zoom"*). The old
 * election took the hook and the payoff by POSITION, so a 15-second video — which
 * buys exactly ONE take — always spent it on scene 1 and left the frame that sells
 * as a still. A scene now scores on what it says: payoff/CTA language highest, a
 * scene that names the product next, the hero product shot after that, and the hook
 * as a TIEBREAK only — so a plan with no signals at all still elects scene 1 exactly
 * as it does today.
 */
/** What a scene is worth as the one moving shot. The ORDER is the policy. */
export const VEO_SCENE_SCORE = {
  // A payoff scene must out-rank a scene that only names the product AND shows a
  // hero shot (30 + 20 = 50): the frame that sells wins, which is the owner's point.
  payoff: 60,
  product: 30,
  hero: 20,
  hook: 5,
} as const;
/** The smallest legal take (Veo's 4|6|8 enum): a scene shorter than this cannot
 *  hold motion at all, so it is never elected. */
export const VEO_SCENE_MIN_TAKE_SECONDS = 4;
/** Offer/CTA language — the frame that SELLS. `CTA_PATTERNS` (this file) carries the
 *  call-to-action wording; this adds the commercial wording around it. */
const OFFER_PATTERN = /\b(?:shop|order|buy|price|cart|checkout|sale|deal|bundle|discount|free shipping|limited|available|stock|get yours|link in bio|dm|comment|follow|subscribe|save this|sign up|tap|click|visit|come by|try it|try them)\b|\$\s?\d|\d{1,3}\s?%\s?off/i;
/** A close/hero product shot in the plan's own visual direction. */
const HERO_SHOT_PATTERN = /\bclose[-\s]?up|\bmacro\b|\bhero shot\b|\bhero product\b|\bproduct shot\b|\bdetail shot\b|\bflat lay\b|\bheld in (?:her |his |their )?hands?\b/i;
/** The product nouns a plan can name. Small and readable on purpose: this decides
 *  where a PAID take lands, so it is never an LLM's guess and never a paid call. */
const PRODUCT_NOUNS = [
  'bracelet','necklace','earring','pendant','ring','candle','mug','shirt','tee','hoodie','sweatshirt',
  'print','poster','sticker','tote','soap','balm','cream','serum','oil','book','journal','planner',
  'keychain','tumbler','vase','blanket','pillow','purse','wallet','dress','jacket','hat','socks','coaster',
  'resin','crochet','clay','jewelry','jewellery',
];
// Deliberately NOT in the list: 'bag', 'gift', 'bundle', 'kit', 'collection',
// 'product', 'piece'. They read as scenery in an ordinary sentence ("a paper bakery
// bag") and a false product hit would move a paid take off the frame that sells.
/** Capitalised words that name a platform or a day, never her product. */
const NON_PRODUCT_PROPER_NOUNS = new Set([
  'tiktok','instagram','youtube','etsy','shopify','facebook','pinterest','amazon','google','monday','tuesday',
  'wednesday','thursday','friday','saturday','sunday','january','february','march','april','june','july',
  'august','september','october','november','december','every','each','this','that','these','those','today',
  'tomorrow','tonight','and','but','so','then','when','while','because','if','it','you','your','we','our',
]);
/** THE PRODUCT/BRAND TOKENS THIS PLAN NAMES — read from the plan's own words: a
 *  word from `PRODUCT_NOUNS`, or a capitalised proper noun INSIDE a sentence (the
 *  first word of a sentence proves nothing). Pure + deterministic. */
export function facelessProductTokens(script: SceneScript[]): string[] {
  const tokens = new Set<string>();
  for (const scene of script) {
    const text = `${scene.narration || ''} ${scene.visualPrompt || ''}`;
    for (const sentence of text.split(/[.!?;:\n]+/)) {
      const words = sentence.trim().split(/\s+/).filter(Boolean);
      for (const w of words.slice(1)) {
        const clean = w.replace(/^[^A-Za-z]+/, '').replace(/[^A-Za-z'&-]+$/, '');
        if (!/^[A-Z][a-z]{2,}$/.test(clean)) continue;
        const lower = clean.toLowerCase();
        if (NON_PRODUCT_PROPER_NOUNS.has(lower)) continue;
        tokens.add(lower);
      }
    }
    for (const m of text.toLowerCase().matchAll(/[a-z]{3,}/g)) {
      const w = m[0];
      const singular = w.replace(/s$/, '');
      if (PRODUCT_NOUNS.includes(w)) tokens.add(w);
      else if (PRODUCT_NOUNS.includes(singular)) tokens.add(singular);
    }
  }
  return [...tokens].sort();
}
export interface SceneVeoImportance {
  scene: number;
  score: number;
  /** The words that earned the score — this is what the log line says. */
  reason: string;
}
/** Score ONE scene as the place a paid take should land. Deterministic from the
 *  scene's own narration + visual direction; position is the TIEBREAK, never the
 *  reason. */
export function sceneVeoImportance(
  scene: SceneScript,
  productTokens: string[],
  hookSceneNumber: number,
): SceneVeoImportance {
  const text = `${scene.narration || ''} ${scene.visualPrompt || ''}`;
  const reasons: string[] = [];
  let score = 0;
  const ctaPattern = CTA_PATTERNS.find((re) => re.test(text));
  const ctaWord = ctaPattern ? (text.match(ctaPattern)?.[0] ?? null) : null;
  const offerWord = text.match(OFFER_PATTERN)?.[0] ?? null;
  const payoffWord = ctaWord || offerWord;
  if (payoffWord) {
    score += VEO_SCENE_SCORE.payoff;
    reasons.push(`payoff:${payoffWord.trim().toLowerCase()}`);
  }
  const named = productTokens.find((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(text));
  if (named) {
    score += VEO_SCENE_SCORE.product;
    reasons.push(`names-product:${named}`);
  }
  const hero = text.match(HERO_SHOT_PATTERN);
  if (hero) {
    score += VEO_SCENE_SCORE.hero;
    reasons.push(`hero-shot:${hero[0].toLowerCase()}`);
  }
  if (scene.sceneNumber === hookSceneNumber) {
    score += VEO_SCENE_SCORE.hook;
    reasons.push('hook-tiebreak');
  }
  return { scene: scene.sceneNumber, score, reason: reasons.join('+') || 'no-signal' };
}
export interface FacelessVeoElection {
  /** The length the Veo budget was read from: THE CLIENT'S SELECTION when the
   *  caller passes it, otherwise the plan's own delivered length. */
  requestedSeconds: number;
  /** 'selection' = the length she picked; 'delivered' = the plan's own total. */
  budgetSource: 'selection' | 'delivered';
  budgetSeconds: number;
  /** The scenes that move, with the take each one hosts and the score it won with.
   *  `source` says WHOSE call it was: 'plan' = the scene the planner named as the one
   *  that should move, 'importance' = the scene the importance score elected. */
  elected: Array<{ scene: number; seconds: number; score: number; reason: string; source: 'plan' | 'importance' }>;
  /** The scene the PLAN said should move (owner, Nov 30), and whether it got its take. */
  planScene?: number;
  planSceneHonoured?: boolean;
  /** Why the plan's scene did not move, when it did not. */
  planSceneWhy?: string;
  /** Every scene that did NOT get a take, the score it lost with, and why. */
  passedOver: Array<{ scene: number; score: number; reason: string; why: string }>;
}
/** THE ONE ELECTION for Faceless motion: which scenes move, how many seconds each
 *  hosts, and why. `planFacelessVeoWindows` is built from this and the pipeline logs
 *  this same object, so the plan and the log can never disagree. Pure. */
export function electFacelessVeoScenes(
  script: SceneScript[],
  selectedSeconds?: number,
  /** THE PLAN'S OWN CHOICE (owner, Nov 30: "GPT should make it known … which scene goes
   *  to Veo"). Honoured when the scene can actually hold a take; the importance score
   *  still elects everything else, and the log always says which was which. */
  opts?: { planScene?: number },
): FacelessVeoElection {
  const selection = Number(selectedSeconds);
  const hasSelection = Number.isFinite(selection) && selection > 0;
  // THE CLIENT'S SELECTION IS THE CONTRACT (owner brief, Nov 30 — defect C): the
  // budget used to be read off `deliveredVideoDuration(script)` (15.4s today), so a
  // second of plan drift (14.4 → 14) dropped the same 15-second request from a 6s
  // take to a 4s one. The length she picked is what the table is read against.
  const requestedSeconds = hasSelection ? selection : deliveredVideoDuration(script);
  const empty: FacelessVeoElection = {
    requestedSeconds,
    budgetSource: hasSelection ? 'selection' : 'delivered',
    budgetSeconds: 0,
    elected: [],
    passedOver: [],
    ...(Number(opts?.planScene) > 0 ? { planScene: Number(opts?.planScene) } : {}),
  };
  if (!script.length) return empty;
  const dur = (s: SceneScript) => (Number.isFinite(s.duration) ? Number(s.duration) : 0);
  const plannedTotal = script.reduce((a, s) => a + dur(s), 0);
  const hookSceneNumber = script[0].sceneNumber;
  const productTokens = facelessProductTokens(script);
  const byScene = new Map(script.map((s) => [s.sceneNumber, s]));
  // Highest score first; a TIE goes to the earlier scene, so a plan with no signals
  // still elects scene 1 — behaviour is never worse than the position-only election.
  const ranked = script
    .map((s) => sceneVeoImportance(s, productTokens, hookSceneNumber))
    .sort((a, b) => (b.score - a.score) || (a.scene - b.scene));
  const unelectableWhy = (r: SceneVeoImportance): string | null => {
    const s = byScene.get(r.scene);
    if (!s) return 'unknown-scene';
    if (s.stillFailed === true) return 'still-not-rendered'; // no picture = no host
    if (dur(s) < VEO_SCENE_MIN_TAKE_SECONDS) return 'too-short-to-hold-a-take';
    return null;
  };
  const legal = ranked.filter((r) => unelectableWhy(r) === null);
  // THE PLAN'S SCENE GOES FIRST — when it can hold a take at all. A scene whose still
  // never rendered, or one too short for even a 4s clip, cannot: that is reported in
  // `planSceneWhy` (and traced), never quietly swapped for a different beat.
  const planScene = Number(opts?.planScene);
  let planSceneWhy: string | undefined;
  let ordered = legal;
  if (Number.isFinite(planScene) && planScene > 0) {
    const chosen = legal.find((r) => r.scene === planScene);
    if (chosen) {
      ordered = [chosen, ...legal.filter((r) => r.scene !== planScene)];
    } else {
      const inPlan = ranked.find((r) => r.scene === planScene);
      planSceneWhy = inPlan ? (unelectableWhy(inPlan) ?? 'lower-score') : 'not-in-plan';
    }
  }
  const candidates = ordered.slice(0, Math.max(0, Math.min(VEO_FACELESS_MOTION_CALLS, ordered.length)));
  const candidateScenes = new Set(candidates.map((c) => c.scene));
  const electedSet = new Set(candidateScenes);
  const slotSum = script.filter((s) => electedSet.has(s.sceneNumber)).reduce((a, s) => a + dur(s), 0);
  const stillSlack = script
    .filter((s) => !electedSet.has(s.sceneNumber))
    .reduce((a, s) => a + Math.max(0, dur(s) - MIN_STILL_SCENE_SECONDS), 0);
  // How much motion this plan can actually SHOW: the motion slots themselves plus
  // the stills' slack above their floor. Buying more grows the slots and the file
  // ships longer than she asked for.
  const hostable = Math.floor(slotSum + stillSlack);
  const modelSeconds = veoFacelessMotionBudgetSeconds(requestedSeconds);
  let budget = hostable >= modelSeconds - 1
    ? Math.min(modelSeconds, Math.floor(plannedTotal))
    : Math.min(modelSeconds, hostable);
  // A TAKE MUST FIT THE SLOT IT LANDS ON (owner, Dec 5: "15 seconds means 15").
  // `hostable` above credits EVERY candidate's slot as motion space, but only the
  // scenes that actually RECEIVE a take grow, and only out of the stills' slack
  // above their floor. When the elected take is longer than its own slot and the
  // stills already sit on that floor, the growth cannot be absorbed: the fit
  // reports the leftover and the file ships LONGER than she asked for — a 15s
  // request with a 6s take on a 5s CTA slot between two 6s stills came out 16.4s.
  // So step the budget down until the take plan it buys fits whole. Buying one
  // tier less motion is right; shipping a longer video than she picked is not.
  const baselineDelivered = deliveredVideoDuration(script);
  // The length she picked is a WHOLE second (10/15/30), and the plan's own total
  // carries the dissolve rounding (15.4 for a 15s request). Read the ceiling off
  // the whole second, so the plan's own fractional drift is never spent twice as
  // permission to grow the file a further second.
  const longestAcceptable = Math.round(requestedSeconds) + 1;
  let seconds: number[] = [];
  let leastGrowth: number[] = [];
  let leastUnabsorbed = Infinity;
  for (let b = budget; b >= VEO_SCENE_MIN_TAKE_SECONDS; b--) {
    const takePlan = candidates.length
      ? bestVeoTargetSum(b, Math.min(VEO_FACELESS_MOTION_CALLS, candidates.length))
      : [];
    if (!takePlan.length) continue;
    const hosts = candidates.slice(0, takePlan.length);
    const hostSet = new Set(hosts.map((c) => c.scene));
    const growth = hosts.reduce(
      (a, c, i) => a + Math.max(0, takePlan[i] - dur(byScene.get(c.scene)!)),
      0,
    );
    const slack = script
      .filter((s) => !hostSet.has(s.sceneNumber))
      .reduce((a, s) => a + Math.max(0, dur(s) - MIN_STILL_SCENE_SECONDS), 0);
    const unabsorbed = Math.max(0, growth - slack);
    if (unabsorbed < leastUnabsorbed) { leastGrowth = takePlan; leastUnabsorbed = unabsorbed; }
    if (baselineDelivered + unabsorbed <= longestAcceptable) { seconds = takePlan; budget = b; break; }
  }
  // Never leave a video with no motion at all: if even the smallest take plan
  // overshoots, buy the smallest one and let the fit report what it could not absorb.
  if (!seconds.length) seconds = leastGrowth;
  const elected = candidates.slice(0, seconds.length).map((c, i) => ({
    scene: c.scene,
    seconds: seconds[i],
    score: c.score,
    reason: c.reason,
    source: (Number.isFinite(planScene) && planScene > 0 && c.scene === planScene ? 'plan' : 'importance') as 'plan' | 'importance',
  }));
  const electedScenes = new Set(elected.map((e) => e.scene));
  const passedOver = ranked
    .filter((r) => !electedScenes.has(r.scene))
    .map((r) => ({
      scene: r.scene,
      score: r.score,
      reason: r.reason,
      why: unelectableWhy(r)
        ?? (candidateScenes.has(r.scene) ? 'budget-spent' : 'lower-score'),
    }));
  return {
    requestedSeconds,
    budgetSource: hasSelection ? 'selection' : 'delivered',
    budgetSeconds: budget,
    elected,
    passedOver,
    ...(Number.isFinite(planScene) && planScene > 0
      ? { planScene, planSceneHonoured: elected.some((e) => e.scene === planScene), ...(planSceneWhy ? { planSceneWhy } : {}) }
      : {}),
  };
}
/** The largest legal (4|6|8) take plan that sums to AT MOST `budget` in at most
 *  `maxCalls` calls — i.e. the motion a plan of this length can actually show.
 *  [] when even a single 4s clip is more than the budget (a video too short for
 *  motion), which leaves the video on stills rather than buying motion it cannot
 *  display. Pure + deterministic. */
export function bestVeoTargetSum(budget: number, maxCalls: number): number[] {
  const ceiling = Math.floor(Number.isFinite(budget) ? Number(budget) : 0);
  for (let target = ceiling; target >= 4; target--) {
    const plan = planVeoTargetSumDurations(target, maxCalls);
    if (plan.length) return plan;
  }
  return [];
}
/** The Faceless motion windows for a plan. `selectedSeconds` is the length the
 *  CLIENT picked (what reached `createProject`); omit it only where no selection
 *  exists. */
export function planFacelessVeoWindows(script: SceneScript[], selectedSeconds?: number): MotionWindow[] {
  const election = electFacelessVeoScenes(script, selectedSeconds);
  if (!election.elected.length) return [];
  // The take SIZES were handed out by score; the offsets run in SCENE order because
  // the persisted span metadata is positional.
  const ordered = election.elected.slice().sort((a, b) => a.scene - b.scene);
  const windows: MotionWindow[] = [];
  let offset = 0;
  for (const e of ordered) {
    windows.push({ sceneNumber: e.scene, motionStartSeconds: offset, motionSeconds: e.seconds });
    offset += e.seconds;
  }
  return windows;
}
/** FACELESS FAIL-SOFT DECISION (owner, Nov 10) — the ONE place that decides whether
 *  a motion scene renders its STILL instead of failing.
 *
 *  Scene mode keeps its own policy: a missing motion take fails the scene, loudly.
 *  Faceless must not — the owner has already paid for the other window, so the video
 *  finishes with the still in that slot and the reason is recorded on the scene and
 *  the project. This is a STATED substitution, not the silent template swap the
 *  owner banned. */
export function shouldRenderStillInstead(
  scene: { visualType?: string },
  mode: 'faceless' | 'scene' | undefined,
  spanTakePath: string | undefined,
  fileExists: (p: string) => boolean = fs.existsSync,
): boolean {
  if (scene?.visualType === 'still') return true;
  if (mode !== 'faceless') return false; // Scene: a missing take still fails the scene
  return !(spanTakePath && fileExists(spanTakePath));
}
/** ONE span carrying the Faceless windows (soraBlock 0) so the persisted `spans`
 *  metadata shape is identical to Scene's and the worker's Veo pre-pass runs
 *  unchanged — the same proven transport, the same exactly-once operation keys,
 *  the same per-window cost ledger. */
export function planFacelessVeoSpans(script: SceneScript[], selectedSeconds?: number): SoraSpan[] {
  const windows = planFacelessVeoWindows(script, selectedSeconds);
  if (!windows.length) return [];
  const run = script.filter((s) => windows.some((w) => w.sceneNumber === s.sceneNumber));
  return [{
    soraBlock: 0,
    sceneNumbers: windows.map((w) => w.sceneNumber),
    totalSeconds: windows.reduce((a, w) => a + w.motionSeconds, 0),
    windows,
    prompt: buildSpanPrompt(run, undefined, windows),
  }];
}
export interface MotionSlotFit {
  /** Scenes whose slot was grown to the take they host (paid seconds that used to
   *  be trimmed away now have somewhere to land). */
  grown: Array<{ sceneNumber: number; from: number; to: number }>;
  /** Seconds handed to the motion slots out of the still scenes' slack. */
  borrowedSeconds: number;
  /** Seconds the stills could not give (the delivered video is this much longer
   *  than the client's target — stated, never hidden). */
  unabsorbedSeconds: number;
  /** The delivered length after the fit (after the xfade overlaps are folded). */
  deliveredSeconds: number;
}

/**
 * THE WINDOW DECIDES THE SLOT (owner outcome, Nov 11 — "every paid second of Veo
 * motion actually appears in the video, at normal speed").
 *
 * `planFacelessVeoSpans` buys two 8-second takes on the hook and the payoff, but a
 * 30s/5-scene plan's slots are ~7s and ~6s once the dissolves are compensated. The
 * old fit trimmed each paid take down to its slot: 16s bought, ~13s on screen, and
 * a paid second the client never saw. Growing the SLOT to the take instead is the
 * only fit that loses nothing and slows nothing:
 *
 *   - a motion scene's slot is never shorter than the take it hosts (growth only —
 *     a long scene is never shrunk, which would cut narration and shorten the video);
 *   - the extra time comes out of the STILL scenes' slack, largest first, never
 *     below MIN_STILL_SCENE_SECONDS (their narration is protected downstream by the
 *     measured-narration window growth, which can only grow a window);
 *   - whatever the stills cannot give is reported (`unabsorbedSeconds`), so a video
 *     that comes out longer than the client's target says so on the record.
 *
 * Pure + deterministic. Zero paid calls.
 */
export function fitMotionWindowsToSlots(
  script: SceneScript[],
  spans: SoraSpan[],
  opts: { minStillSeconds?: number } = {},
): { script: SceneScript[]; report: MotionSlotFit } {
  const takeByScene = new Map<number, number>();
  for (const span of spans) {
    for (const w of span.windows ?? []) {
      if (Number.isFinite(w.motionSeconds) && w.motionSeconds > 0) takeByScene.set(w.sceneNumber, w.motionSeconds);
    }
  }
  const minStill = Number.isFinite(opts.minStillSeconds)
    ? Math.max(1, Number(opts.minStillSeconds))
    : MIN_STILL_SCENE_SECONDS;
  const grown: Array<{ sceneNumber: number; from: number; to: number }> = [];
  const out: SceneScript[] = script.map((s) => {
    const take = takeByScene.get(s.sceneNumber);
    const have = Number.isFinite(s.duration) ? Number(s.duration) : 0;
    if (!take || have >= take) return { ...s };
    grown.push({ sceneNumber: s.sceneNumber, from: have, to: take });
    return { ...s, duration: take };
  });
  let extra = grown.reduce((a, g) => a + (g.to - g.from), 0);
  const needed = extra;
  // Largest still first, one second at a time: deterministic, and it spreads the
  // loss over the scenes that can best afford it instead of gutting one scene.
  while (extra > 0) {
    let bestIndex = -1;
    let bestDuration = -1;
    for (let i = 0; i < out.length; i++) {
      if (takeByScene.has(out[i].sceneNumber)) continue;
      const d = Number.isFinite(out[i].duration) ? Number(out[i].duration) : 0;
      if (d > minStill && d > bestDuration) { bestDuration = d; bestIndex = i; }
    }
    if (bestIndex === -1) break;
    out[bestIndex] = { ...out[bestIndex], duration: bestDuration - 1 };
    extra -= 1;
  }
  return {
    script: out,
    report: {
      grown,
      borrowedSeconds: needed - extra,
      unabsorbedSeconds: extra,
      deliveredSeconds: Math.round(deliveredVideoDuration(out) * 100) / 100,
    },
  };
}
/** Project the elected windows onto the plan: windowed scenes become `motion`
 *  (block 0), every other scene becomes a `still`. Keeps the persisted plan,
 *  the scene visualTypes and the worker's paid calls in exact agreement. */
export function applyVeoSceneMotion(script: SceneScript[], spans: SoraSpan[]): SceneScript[] {
  const motion = new Set<number>();
  for (const span of spans) for (const w of span.windows ?? []) motion.add(w.sceneNumber);
  return script.map((s) => motion.has(s.sceneNumber)
    ? { ...s, visualType: 'motion' as const, soraBlock: 0 }
    : { ...s, visualType: 'still' as const, soraBlock: undefined });
}
/** HARD CAP on paid motion: at most `maxWindows` windows AND at most
 *  `maxSeconds` of billed motion per video (default 4 × 6s + 1 × 8s = 32s — the
 *  30s motion budget plus the 2s join slack the owner's plan buys). Anything over
 *  is deterministically demoted back to a still — front windows first, matching
 *  planMotionWindows' least-important-tail semantics — so the persisted plan, the
 *  scene visualTypes and the worker's per-window takes always agree. */
export function capVeoMotionWindows(
  script: SceneScript[],
  spans: SoraSpan[],
  maxWindows: number = VEO_MAX_MOTION_WINDOWS,
  maxSeconds: number = VEO_MOTION_PLAN_CEILING_SECONDS,
): { script: SceneScript[]; spans: SoraSpan[] } {
  if (!spans.length) return { script, spans };
  const demoted = new Set<number>();
  let kept = 0;
  let spent = 0;
  const capped = spans
    .map((span) => {
      const windows = (span.windows ?? []).filter((w) => {
        const secs = Number.isFinite(w.motionSeconds) ? w.motionSeconds : VEO_CALL_SECONDS;
        if (kept < maxWindows && spent + secs <= maxSeconds) { kept += 1; spent += secs; return true; }
        demoted.add(w.sceneNumber);
        return false;
      });
      return {
        ...span,
        windows,
        sceneNumbers: windows.map((w) => w.sceneNumber),
        totalSeconds: windows.reduce((a, w) => a + (w.motionSeconds || 0), 0),
      };
    })
    .filter((span) => span.windows.length > 0);
  if (!demoted.size) return { script, spans: capped };
  const script2 = script.map((s) =>
    demoted.has(s.sceneNumber) ? { ...s, visualType: 'still' as const, soraBlock: undefined } : s,
  );
  return { script: script2, spans: capped };
}
/** True if a URL looks like a short video file (used to splice an uploaded clip as b-roll/opening). */
function isVideoUrl(url: string): boolean {
  const clean = (url.split('?')[0] || '').toLowerCase();
  return /\.(mp4|mov|webm|m4v|mkv|avi)$/.test(clean);
}
/** RENDER #7 (owner ADJUST #2): true when a still scene's (overridden) visualPrompt is a
 * direct image URL — http(s) and NOT a video URL. Such stills are used AS the scene's
 * actual still (pixel-exact download via ensureLocalFile; the owner's real onboarding/pay
 * screenshots). gpt-image is deliberately NEVER asked to redraw these: renderImage's
 * noText:true would actively STRIP the UI text (her bold name / $50 price). */
export function isDirectImageUrl(value: string): boolean {
  const s = String(value || '').trim();
  return isRemoteUrl(s) && !isVideoUrl(s);
}
/** Enrich a per-scene visual prompt so the user's uploaded image becomes the continuous subject. */
/** THE FINAL IMAGE PROMPT for a scene: the exact string handed to gpt-image-2 /
 *  Veo for that scene. Exported so a fixture can assert on the prompt that
 *  actually goes out (design principle 13) rather than on an intermediate. */
export function buildSceneImagePrompt(visualPrompt: string, sourceImage?: string, treatment?: SourceImageTreatment): string {
  // ONE FRAME, ONE MOMENT (owner, Nov 30): a planner-shaped multi-beat prompt ("…taps
  // generate, then a progress ring spins. Quick montage within the phone…") is reduced
  // to the single moment it is really about, and the call carries the single-frame
  // instruction — no collage, no panels, no split screen, no lettering.
  const single = collapseToSingleMoment(visualPrompt);
  return `${withSourceSubject(single.prompt, sourceImage, treatment)} — ${SINGLE_FRAME_CLAUSE}`;
}
function withSourceSubject(prompt: string, sourceImage?: string, treatment?: SourceImageTreatment): string {
  if (!sourceImage) return prompt;
  // THE BLURRED BACKDROP IS A DIFFERENT INSTRUCTION (owner Nov 11). The client is
  // told "your photo is the blurred background behind every scene", so the model
  // must NOT be told the photo is the hero: that rendered her backdrop photo as the
  // SUBJECT of every scene — the exact opposite of what she was promised.
  if (treatment === 'blurred-backdrop') {
    return `${prompt} — Use the user's uploaded reference image as a blurred BACKGROUND PLATE behind this scene: ${sourceImage}. Render it heavily out of focus and darkened, filling the whole frame as a soft backdrop, with the subject described above drawn sharp and fully in front of it. The reference image itself is never the scene's subject.`;
  }
  return `${prompt} — Use the user's uploaded reference image as the hero and continuous subject: ${sourceImage}. Keep this exact subject visible and consistent across every scene; do NOT swap it for a different subject.`;
}
/**
 * THE TREATMENT A SCENE'S REFERENCE IMAGE MUST BE RENDERED WITH (owner Nov 11).
 * `deriveSceneSourceImageMetadata` already records, per scene, whether the photo
 * IS the frame ('full-frame') or the plate BEHIND it ('backdrop') — that is the
 * placement's `treatment`, derived once at createProject and written on the scene
 * row. Both renderers (the still path and the Veo seed still) read it from here,
 * so the image instruction can never disagree with the sentence the client was
 * shown, and re-running a scene cannot quietly lose the treatment either.
 */
export function sourceImageTreatmentForScene(scene: any): SourceImageTreatment {
  return (scene?.metadata as any)?.sourceImage?.role === 'backdrop' ? 'blurred-backdrop' : 'full';
}
/**
 * THE FINAL PROMPT HANDED TO VEO FOR ONE MOTION WINDOW (owner Nov 11). This is the
 * exact string that reaches `veoVideoService.generateSceneVideo({prompt})`. It MUST
 * carry the scene's reference-image treatment: without it a `blurred-backdrop`
 * scene's seed still said "blurred background plate behind the subject" while its
 * motion clip said "the photo is the hero … do NOT swap it" — two contradictory
 * instructions inside ONE scene. Exported so a fixture asserts on the string that
 * actually goes out (design principle 13), never on the argument list.
 */
export function buildMotionWindowPrompt(w: MotionWindow, scene?: any, heroSource?: string): string {
  return withSourceSubject(buildWindowPrompt(w, scene), heroSource || undefined, sourceImageTreatmentForScene(scene));
}
/**
 * ─── UPLOADED-PHOTO PLACEMENT (owner Oct 30) ──────────────────────────────────
 * "Anything the client uploads or agrees to in chat must actually change the
 * output." The renderer used to hand the uploaded photo to EVERY still scene,
 * so a 5-scene video became 5 near-identical product shots.
 *
 * The contract itself — the persisted shape, the deterministic chat parser, the
 * strict route validator and the per-scene projection — now lives in ONE place:
 * `sourceImagePlacement.ts`. It is re-exported here so the renderer, the worker,
 * regeneration and the API routes all read the SAME rule, and so existing
 * importers keep working:
 *
 *   - 'scene'      → only the scenes it names (sceneNumbers, 1-based)
 *   - 'background' → the photo is the video's backdrop: every scene
 *   - 'none'       → no scene gets it
 *   - absent/null  → SCENE 1 only (the hook establishes the subject)
 */
import {
  DEFAULT_SOURCE_IMAGE_PLACEMENT,
  deriveSceneSourceImageMetadata,
  describeSourceImagePlacement,
  normalizeSourceImagePlacement,
  parseSourceImagePlacement,
  resolveProjectSourceImagePlacement,
  resolveSourceImagePlacementInput,
  scenesForSourceImagePlacement,
  sourceImageForScene,
  wholeScenesForSeconds,
} from './sourceImagePlacement.js';
export {
  DEFAULT_SOURCE_IMAGE_PLACEMENT,
  deriveSceneSourceImageMetadata,
  describeSourceImagePlacement,
  normalizeSourceImagePlacement,
  parseSourceImagePlacement,
  resolveProjectSourceImagePlacement,
  resolveSourceImagePlacementInput,
  scenesForSourceImagePlacement,
  sourceImageForScene,
  wholeScenesForSeconds,
};
import type {
  SceneSourceImageMetadata,
  SceneTiming,
  SourceImagePlacement,
  SourceImagePlacementContext,
  SourceImageTreatment,
} from './sourceImagePlacement.js';
export type {
  SceneSourceImageMetadata,
  SceneTiming,
  SourceImagePlacement,
  SourceImagePlacementContext,
  SourceImageTreatment,
};

/**
 * THE CLIENT'S OWN WORDS ARE THE PLACEMENT SPEC (owner Nov 11 — "make sure that
 * when a client uploads a photo it will be used how they want it used").
 *
 * The app has never sent `sourceImagePlacement`, and `createProject` never read her
 * sentence, so whatever she actually said — "use it as the background for the whole
 * video", "from scene 3 on", "don't use the photo" — was ignored and EVERY photo
 * project rendered as scene 1 only. This is the ONE place that turns what she said
 * into the spec that gets persisted, and it uses the ONE parser
 * (`parseSourceImagePlacement`) — never a second parser in the app, so the rule
 * holds for every client, not just this one.
 *
 * Precedence: an explicit spec always wins (an object, a JSON string, or a plain
 * placement sentence). The conversation/brief is only read when no explicit spec
 * was supplied. Anything the parser is not confident about returns `null` ⇒ the
 * caller keeps today's behaviour (scene 1 only) rather than guessing.
 */
export function resolveSourceImagePlacementSpec(
  explicit: unknown,
  clientWords: { idea?: string; conversation?: ConversationTurn[] },
  scenes: Array<{ duration?: number | null }>,
  durationSeconds?: number,
): SourceImagePlacement | null {
  const sceneSeconds = (scenes || [])
    .map((s) => Number(s?.duration))
    .filter((n) => Number.isFinite(n) && n > 0);
  const context: SourceImagePlacementContext = {
    sceneCount: (scenes || []).length,
    sceneSeconds,
    ...(Number.isFinite(Number(durationSeconds)) ? { durationSeconds: Number(durationSeconds) } : {}),
  };
  const stated = normalizeSourceImagePlacement(explicit);
  if (stated) return stated;
  if (typeof explicit === 'string' && explicit.trim()) {
    const fromSpec = parseSourceImagePlacement(explicit, context);
    if (fromSpec) return fromSpec;
  }
  const chat = [String(clientWords?.idea ?? ''), userConversationText(clientWords?.conversation)]
    .filter((t) => t.trim().length > 0)
    .join('\n');
  if (!chat.trim()) return null;
  return parseSourceImagePlacement(chat, context) ?? null;
}

/** Enrich the scene-script GPT prompt so the planner keeps the uploaded image as the subject. */
function sourceScriptHint(sourceImage?: string): string {
  if (!sourceImage) return '';
  return ` The user uploaded a reference image as the one continuous subject: ${sourceImage}. Scene 1 (the hook) MUST lead with, and clearly establish, this exact image/subject. Every later scene keeps the SAME subject (the uploaded image's subject) so the video feels coherent — never replace it with a different one.`;
}

/**
 * The consultant can hand the scene endpoint a transcript instead of a clean
 * creative brief. Keep the actual idea while removing known UI/consultant
 * framing so fallback scenes never narrate internal planning dialogue.
 */
function normalizeVideoIdea(rawIdea: string): string {
  let idea = String(rawIdea || '').replace(/\s+/g, ' ').trim();
  const ideaMarker = /here(?:\u2019|')s\s+my\s+video\s+idea\s*:/i;
  const markerMatch = idea.match(ideaMarker);
  if (markerMatch?.index !== undefined) idea = idea.slice(markerMatch.index + markerMatch[0].length).trim();

  const endMarkers = [
    /\bone\s+quick\s+detail\s+so\s+i\s+can\s+tailor\b/i,
    /\bwhat(?:\u2019|')s\s+the\s+platform\s+name\s+you\s+want\s+shown\b/i,
    /\bwhat\s+color\s+palette\s+should\b/i,
    /\bgreat,\s*tap\s+the\s+wand\s+to\s+generate!?/i,
  ];
  for (const marker of endMarkers) {
    const match = idea.match(marker);
    if (match?.index !== undefined) idea = idea.slice(0, match.index).trim();
  }

  // Remove a consultant hand-off left at the end of the extracted brief.
  idea = idea.replace(/\s+locked\s+in[.!]?\s*$/i, '').trim();
  return idea || String(rawIdea || '').trim().slice(0, 1000);
}

const CONSULTANT_META_PATTERN = /let(?:\u2019|')s\s+design\s+your\s+video|what\s+visuals\s+are\s+you\s+imagining|i(?:\u2019|')ll\s+refine\s+the\s+script|one\s+quick\s+detail|default\s+suggestion|tap\s+the\s+wand\s+to\s+generate|what(?:\u2019|')s\s+the\s+platform\s+name|what\s+color\s+palette\s+should/i;

function sceneCopyOrFallback(value: unknown, duration: number, narration: boolean): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  // NO FALLBACK COPY (owner, 23 Nov — "never basic"). This used to return the
  // deterministic template arc's line for the same beat whenever the planner's
  // value was empty or pure consultant/UI framing, which is how invented copy
  // reached a finished video. It now returns '' — a gap is a REFUSAL at the gate,
  // never a substitution. Everything the planner DID write is REAL scene copy and
  // MUST survive into the delivered plan (owner: every relayed component must
  // appear in the video). A six-second scene can only carry a short complete line,
  // so OVER-LENGTH text is TRUNCATED at the word cap — never discarded.
  if (!text || CONSULTANT_META_PATTERN.test(text)) return '';
  // NARRATION LENGTH CAP (task 316d1a2f): a ~6s scene slot carries at most
  // ~15 words / ~120 chars — word-boundary truncation, never mid-word.
  if (narration) return capNarrationForScene(text, duration);
  const maxWords = 90;
  if (text.split(/\s+/).length > maxWords) {
    return text.split(/\s+/).slice(0, maxWords).join(' ');
  }
  return text;
}
// ─── Planning-layer guarantee (owner directives, Sep 8) ─────────────────────
// A) every component the client relays in the conversation must appear in the
//    Scene-Based video; B) the ENTIRE story (hook → about → CTA) must fit
//    start-to-finish EXACTLY inside the chosen duration. These pure helpers
//    build the COMPONENTS INVENTORY + HARD TIME BUDGET for the planner prompt,
//    then QC the parsed plan deterministically (no paid renders) and drive ONE
//    auto-correct re-plan pass when something is missing.
export interface ComponentInventoryInput {
  components?: string[];
  cleanBrief: string;
  conversation?: ConversationTurn[];
}
export interface ArcFlags { hook: boolean; about: boolean; cta: boolean }
const INVENTORY_CAP = 14;               // bounded so the prompt stays focused
const COMPONENT_MAX_CHARS = 160;        // longest inventory item we emit
const COMPONENT_SENTENCE_MAX_CHARS = 400; // a WHOLE sentence of hers is never cut to fit

/* ─── DIRECTIVE vs CONTENT (owner Nov 5 — defect 1) ─────────────────────
 * The inventory is built from the client's OWN WORDS, and those words carry
 * INSTRUCTIONS as well as SUBJECTS. "make it look premium" is a note about how the
 * video should FEEL; "add a photo of my dog" names something that must be ON
 * SCREEN. Until this predicate existed the only defence was a blocklist of literal
 * chat phrases (stripInstructionResidue / isChatResidueText), so any instruction
 * nobody had listed became a "missing component" and was appended VERBATIM to a
 * scene's visualPrompt — painted into the still, then into the video. Classify by
 * grammatical MOOD, not by blocklist: an instruction is STYLE GUIDANCE for the
 * planner, a subject is CONTENT the video must contain. */
const STYLE_VOCAB = new Set<string>([
  // how it should feel / look
  'premium', 'cheap', 'expensive', 'luxury', 'luxurious', 'elegant', 'minimal', 'minimalist',
  'clean', 'modern', 'bold', 'playful', 'sleek', 'professional', 'polished', 'calm', 'cinematic',
  'dramatic', 'upbeat', 'energetic', 'energy', 'vibe', 'vibes', 'mood', 'tone', 'feel', 'feels',
  'feeling', 'style', 'styled', 'aesthetic', 'look', 'looks', 'cohesive', 'cohesion', 'consistent',
  'consistency', 'punchy', 'snappy', 'subtle', 'simple', 'brighter', 'darker', 'colorful',
  'colourful', 'warm', 'cool', 'crisp', 'smooth', 'natural', 'fun', 'funny', 'serious', 'friendly',
  'professional', 'polish', 'quality', 'high', 'low', 'soft', 'hard', 'loud', 'quiet',
  // pacing, structure and copy language
  'pace', 'pacing', 'tempo', 'fast', 'faster', 'slow', 'slower', 'shorter', 'longer', 'short',
  'long', 'tight', 'tighter', 'tighten', 'seconds', 'second', 'secs', 'minutes', 'duration',
  'length', 'intro', 'outro', 'hook', 'opening', 'ending', 'transition', 'transitions', 'captions',
  'caption', 'text', 'texts', 'narration', 'voiceover', 'voice', 'script', 'copy', 'wording',
  'word', 'words', 'phrase', 'phrases', 'line', 'lines', 'video', 'videos', 'scene', 'scenes',
  'story', 'edit', 'editing', 'edits', 'reel', 'reels',
  // palette language (the colour itself is captured as its own canonical token)
  'palette', 'colours', 'colors', 'colour', 'color', 'scheme', 'font', 'fonts',
]);
/** The instruction verb a directive opens with (stripped repeatedly, so "don't use
 *  the word cheap" loses both "don't" and "use" before the subject test). */
const DIRECTIVE_LEAD_RE = /^(?:please\s+|also\s+|and\s+|just\s+)?(?:make|ensure|keep|use|add|include|put|avoid|don'?t|do\s+not|never|always|remove|drop|change|swap|replace|try|let'?s|go\s+with|show|give|i\s+want|i'?d\s+like|i\s+need|we\s+want|more|less|it\s+should|should|must|needs?\s+to|tighten|shorten|speed\s+it|trim|write|say|speak|narrate|tell|stop|start|begin|end|finish|keep\s+it|make\s+it)\b/i;
/** Second-person / modal instruction framing ("you should…", "your video…"). */
const SECOND_PERSON_RE = /\byou\s+(?:should|need|must|have\s+to|can|could|want|gotta)\b|\byour\s+(?:video|videos|scenes?|narration|script|copy|audience|viewers?|content)\b|\bit\s+should\s+(?:feel|look|be|sound)\b|\bi\s+want\s+(?:it|the\s+video)\b|\b(?:the\s+)?video\s+should\b/i;
/** Grammar and filler — never evidence of a subject. */
const DIRECTIVE_STOPWORDS = new Set<string>([
  'a', 'an', 'the', 'it', 'its', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'their',
  'his', 'her', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'and', 'or', 'but', 'be', 'is', 'are',
  'was', 'were', 'do', 'does', 'did', 'so', 'very', 'really', 'just', 'like', 'as', 'if', 'then',
  'than', 'up', 'down', 'out', 'all', 'any', 'some', 'more', 'less', 'not', 'no', 'yes', 'please',
  'also', 'around', 'across', 'every', 'each', 'whole', 'bit', 'lot', 'little', 'quite', 'too',
  'much', 'many', 'one', 'two', 'three', 'should', 'must', 'will', 'would', 'can', 'could', 'need',
  'needs', 'have', 'has', 'there', 'them', 'they', 'we', 'us', 'you', 'me', 'i', 'from', 'about',
  'into', 'over', 'under', 'through', 'while', 'when', 'where', 'how', 'what', 'which', 'who',
  'use', 'add', 'make', 'keep', 'show', 'give', 'put', 'include', 'avoid', 'remove', 'drop',
  'change', 'swap', 'replace', 'try', 'go', 'get', 'let', 'want', 'need', 'ensure',
]);
/** True when a phrase INSTRUCTS the pipeline rather than naming something to show. */
export function isDirectiveInstruction(raw: string): boolean {
  return classifyInventoryIntent(raw) === 'directive';
}
/** 'directive' = style guidance for the planner, never painted into a scene;
 *  'content' = a concrete thing the video must actually contain. A directive that
 *  names a concrete subject ("add a photo of my dog") is CONTENT — the client named
 *  something and it must still reach the plan; only instructions with no subject of
 *  their own are routed to style guidance. */
export function classifyInventoryIntent(raw: string): 'directive' | 'content' {
  const text = normalizeComponent(raw).replace(/^[-–—•*\s]+/, '');
  if (!text) return 'content';
  if (!(DIRECTIVE_LEAD_RE.test(text) || SECOND_PERSON_RE.test(text))) return 'content';
  // Strip the instruction framing (repeatedly: "don't use the word cheap" carries
  // two leading verbs), then look for any word that is neither grammar, style
  // language, a colour token nor a number. One such word = a named subject.
  let body = text;
  for (let i = 0; i < 4 && DIRECTIVE_LEAD_RE.test(body); i++) body = body.replace(DIRECTIVE_LEAD_RE, ' ');
  const words = body.toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  for (const raw of words) {
    const word = raw.replace(/^['-]+|['-]+$/g, '');
    if (!word || word.length < 3) continue;
    if (DIRECTIVE_STOPWORDS.has(word)) continue;
    if (STYLE_VOCAB.has(word)) continue;
    if (COLOR_WORDS.includes(word)) continue;
    if (/^\d+$/.test(word)) continue;
    return 'content';
  }
  return 'directive';
}
const PLATFORM_PATTERNS: Array<{ re: RegExp; name: string }> = [
  { re: /\btiktok\b/i, name: 'TikTok' },
  { re: /\binstagram\b/i, name: 'Instagram' },
  { re: /\byoutube\b/i, name: 'YouTube' },
  { re: /\bfacebook\b/i, name: 'Facebook' },
  { re: /\bpinterest\b/i, name: 'Pinterest' },
  { re: /\betsy\b/i, name: 'Etsy' },
  { re: /\bshopify\b/i, name: 'Shopify' },
  { re: /\bamazon\b/i, name: 'Amazon' },
  { re: /\bthreads\b/i, name: 'Threads' },
  { re: /\bsnapchat\b/i, name: 'Snapchat' },
  { re: /\breels?/i, name: 'Reels' },
  { re: /\bshorts\b/i, name: 'Shorts' },
];
/** Generic format words, not a platform (owner, Dec 21): "reels" and "shorts" say
 *  nothing about WHERE the video is posted. */
const GENERIC_PLATFORM_NAMES = new Set(['reels', 'shorts']);
/** The platforms the client named in her OWN chat turns (owner, Dec 21): read off the
 *  user turns with PLATFORM_PATTERNS, generic format words excluded. */
export function platformsFromUserTurns(conversation?: Array<{ role?: string; content?: unknown }> | null): string[] {
  const out: string[] = [];
  for (const m of conversation ?? []) {
    if (!m || m.role !== 'user' || typeof m.content !== 'string') continue;
    for (const p of PLATFORM_PATTERNS) {
      if (GENERIC_PLATFORM_NAMES.has(p.name.toLowerCase())) continue;
      if (p.re.test(m.content) && !out.includes(p.name)) out.push(p.name);
    }
  }
  return out;
}
const COLOR_WORDS = ['red','blue','green','black','white','pink','orange','yellow','purple','brown','grey','gray','teal','magenta','pastel','neon','gold','silver','rose','navy','cream','beige','lavender','peach','coral','emerald','jade','burgundy','maroon','mustard','olive','charcoal','slate','ivory','blush','lilac','mint','sage','terracotta','cobalt','ruby','amber','turquoise','aqua','fuchsia','plum','indigo','violet','cyan','tangerine','apricot','sky blue','baby blue'];
/** True when an inventory candidate is nothing but a colour (one word, or a
 *  two-word colour name) — style guidance, never a spoken component. */
export function isColourOnlyComponent(raw: string): boolean {
  const v = normalizeComponent(raw).toLowerCase().replace(/[^a-z\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!v) return false;
  if (COLOR_WORDS.includes(v)) return true;
  const words = v.split(' ');
  return words.length === 1 && COLOR_WORDS.includes(words[0]);
}
const CTA_PATTERNS: RegExp[] = [
  /\bfollow\s+@?[a-z0-9_.]+/i,
  /\blink in bio\b/i,
  /\bsubscribe\b/i,
  /\bsave this\b/i,
  /\bshop now\b/i,
  /\bget yours\b/i,
  /\bact now\b/i,
  /\bdm us\b/i,
  /\bsend us a dm\b/i,
  /\bsign up\b/i,
  /\blearn more\b/i,
  /\bcomment\b(?: below)?/i,
];
const PRICE_RE = /\$\s?\d+(?:[.,]\d+)?/g;
const PCT_OFF_RE = /\b\d{1,3}\s?%\s?off\b/gi;
/** Normalize an inventory candidate for dedupe + comparison (fold curly quotes). */
function normalizeComponent(raw: string): string {
  // A stray capital "I" welded to her first word ("IAre you sick…") is not a word she
  // said and must never reach the planner as copy (owner, Dec 11 — run 2fc964d9).
  return stripWeldPrefix(String(raw || '').replace(/\u2019/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\s+/g, ' ').trim());
}
/** Dedupe key: case- and punctuation-insensitive, so "Teal palette." and
 *  "teal palette" are one statement. */
function componentKey(raw: string): string {
  return normalizeComponent(raw).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
/** How much of the LONGER statement the shorter one has to cover before the two
 *  count as the same statement. Below this the shorter one merely MENTIONS part of
 *  the longer one. */
const DEDUPE_COVERAGE = 0.7;
/**
 * ARE THESE TWO THE SAME STATEMENT? (owner Nov 27 - her brand was being eaten.)
 *
 * The Nov-18 dedupe removed near-identical restatements and the synthesised
 * "EmpireLaunchAi - the This platform is a must have..." splice, where the shorter
 * form covers essentially ALL of the longer one. It was implemented as a bare
 * substring test, so a 6-character canonical token inside a 58-character clause
 * ("TikTok" inside "Beadwick & Co sells handmade bracelets on TikTok for $9.99")
 * counted as a duplicate and the whole clause - her BRAND NAME and all - was
 * thrown away. A containment test is not an equality test.
 *
 * So containment is PROPORTIONAL: the shorter statement must cover the large
 * majority of the longer one's words and characters. A clause that merely mentions
 * a token is kept alongside it.
 */
function isSameStatement(a: string, b: string): boolean {
  const ka = componentKey(a);
  const kb = componentKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const [shorter, longer] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  if (!longer.includes(shorter)) return false;
  const wordCoverage = shorter.split(' ').length / longer.split(' ').length;
  const charCoverage = shorter.replace(/ /g, '').length / longer.replace(/ /g, '').length;
  return wordCoverage >= DEDUPE_COVERAGE || charCoverage >= DEDUPE_COVERAGE;
}
/** Deterministically split free text into the client's WHOLE sentences.
 *  A SENTENCE IS NEVER CUT IN HALF (owner, Dec 11 — run e23c62c9): this used to split
 *  long sentences on commas and truncate them at 100 characters, which turned her
 *  "Save time and money, get more done without doing a lot!" into the component
 *  "Save time and money." and "…paying for credits to get 1 thing done?" into
 *  "IAre you sick and tired of paying for." — and the planner spoke both as whole
 *  lines. A long sentence is now carried whole; the inventory's length ceiling decides
 *  whether an item is emitted, and nothing decides where her sentence stops but her. */
function chunkText(text: string): string[] {
  return splitClientSentences(text).filter((s) => s.length >= 3);
}
/**
 * Deterministic extraction of every concrete relayed component from (a) the
 * client's explicit `components` list, (b) the clean creative brief, and (c) the
 * USER turns of the consultant conversation (assistant/consultant framing is
 * stripped). Recognizes platform names, colors, prices/offers and CTA wording as
 * canonical tokens; everything else is carried as short sentence/clause chunks.
 * Deduped case-insensitively, capped at INVENTORY_CAP, deterministic ordering.
 */
/** THE CLIENT'S COPY, WHOLE (owner, Dec 11 — run e23c62c9): every whole sentence of her
 *  own copy, in her own order, from the brief and her chat turns — chat residue,
 *  internal talk-points and format asks filtered out. This is the ONE list the
 *  inventory and the narration scheduler both read, so a component can never be half
 *  of a sentence the video is able to speak whole. Pure. */
export function clientCopySentencesFor(input: {
  cleanBrief?: string;
  brief?: string;
  conversation?: ConversationTurn[] | null;
}): string[] {
  const raw = extractClientCopySentences(
    { brief: input.brief ?? input.cleanBrief ?? '', conversation: input.conversation ?? [] },
    { isResidue: (s) => isChatResidueText(s) || isInternalTalkPoint(s) || isClientAnswerInstruction(s) },
  );
  // A WELD IS NOT A SENTENCE: when one candidate only restates another
  // ("EmpireLaunchAi — the This platform is a must have cor content creation." beside
  // "This platform is a must have cor content creation."), her own shortest form is the
  // sentence — the same proportional rule the inventory's dedupe uses.
  const out: string[] = [];
  for (const s of raw) {
    const dup = out.findIndex((o) => isSameStatement(o, s));
    if (dup === -1) {
      out.push(s);
      continue;
    }
    if ((out[dup] as string).length > s.length) out[dup] = s;
  }
  return out;
}
export function buildComponentInventory(input: ComponentInventoryInput): string[] {
  const out: string[] = [];
  // HER WHOLE SENTENCES FIRST: a candidate that is only a PART of one of them is a
  // fragment and never becomes a component (owner, Dec 11 — run e23c62c9).
  const clientSentences = clientCopySentencesFor(input);
  const push = (raw: string, maxChars: number = COMPONENT_MAX_CHARS) => {
    const v = normalizeComponent(raw);
    if (!v || v.length < 3 || v.length > maxChars) return;
    // OWNER-OCT-8 GUARD: NEVER inventory chat-tone / instruction residue ("Yes
    // Make sure it's cohesive...", "Use a energetic mood across every scene and
    // the narration.", assistant chat replies). These leaked verbatim into
    // metadata.components and were injected into visualPrompts (abca11ed).
    if (isChatResidueText(v)) return;
    // DIRECTIVE GUARD (owner Nov 5 — defect 1): an INSTRUCTION is not a component.
    // "make it look premium" used to become an inventory item, fail the substring
    // check, and get appended verbatim to scene 1's visualPrompt — painted into the
    // still. It is routed to the planner as style guidance instead (buildStyleGuidance).
    if (isDirectiveInstruction(v)) return;
    // A COLOUR IS STYLE GUIDANCE, NOT A SPOKEN COMPONENT (owner Nov 18). It had
    // nowhere to live: buildPlannerComponentsSection demands every component be
    // SPOKEN while stripBenefitTextFromVisualPrompts strips every component out of
    // every visual prompt, so one word — "red" — could only ever block the render.
    // The same word now reaches the planner through buildStyleGuidance.
    if (isColourOnlyComponent(v)) return;
    // A FORMAT ASK IS NOT COPY (owner, Dec 11): "No captions except for
    // EmpireLaunchAi.com at the end of the video" is a rule about the video, not a
    // line to speak. It used to survive as a component (welded onto her last sentence)
    // and could be voiced.
    if (isFormatAskText(v)) return;
    // A REORDER INSTRUCTION IS NOT A COMPONENT (owner, Dec 21): "Switch scene 2 and 3"
    // is an instruction about the plan, never something to show or say.
    if (isSceneReorderInstruction(v)) return;
    // A COMPONENT IS NEVER HALF A CLIENT SENTENCE (owner, Dec 11 — run e23c62c9).
    // "Save time and money." is a comma-cut of "Save time and money, get more done
    // without doing a lot!"; the planner spoke the half. The whole sentence is
    // carried below instead, so the fragment is refused here.
    if (isFragmentOfClientSentence(v, clientSentences)) return;
    // CONTAINMENT DEDUPE (owner Nov 18): a candidate that is already INSIDE an
    // accepted item, or contains one, is the same statement. Keep the client's own
    // shortest form. This is what removes "This platform will be all you need"
    // (contained in the longer clause) and the synthesised "EmpireLaunchAi — the
    // This platform is a must have…" splice, which no plan could ever contain.
    // PROPORTIONAL, never bare substring (owner Nov 27): see isSameStatement.
    const dup = out.findIndex(o => isSameStatement(o, v));
    if (dup !== -1) {
      if (out[dup].length <= v.length) return;
      // Never swap her whole sentence for the half of it (owner, Dec 11): the shorter
      // form only wins when it is not a fragment of a client sentence.
      if (isFragmentOfClientSentence(v, clientSentences)) return;
      out[dup] = v;
      return;
    }
    out.push(v);
  };
  // (a) Explicit components — highest priority, keep client's order. A whole
  // sentence of hers is allowed its full length (never truncated to fit a cap).
  for (const c of input.components ?? []) push(c, COMPONENT_SENTENCE_MAX_CHARS);
  // (b)+user text → canonical tokens (platform / color / price / CTA).
  // EACH TURN IS ITS OWN TEXT (owner, Dec 11): joining her turns with a space welded
  // her last sentence onto her answers ("…go to EmpireLaunchAI.com B No captions
  // except…") into one fake 24-word "sentence".
  const userTurns = (input.conversation ?? [])
    .filter(m => m?.role === 'user' && typeof m?.content === 'string')
    .map(m => String(m.content));
  const userText = userTurns.join(' ').replace(/\s+/g, ' ').trim();
  const combined = `${input.cleanBrief ?? ''} ${userText}`;
  for (const p of PLATFORM_PATTERNS) if (p.re.test(combined)) push(p.name);
  for (const c of COLOR_WORDS) if (new RegExp(`\\b${c}\\b`, 'i').test(combined)) push(c);
  for (const m of combined.match(PRICE_RE) ?? []) push(m);
  for (const m of combined.match(PCT_OFF_RE) ?? []) push(m.charAt(0).toUpperCase() + m.slice(1).toLowerCase());
  for (const re of CTA_PATTERNS) { const m = combined.match(re); if (m && m[0]) push(m[0].charAt(0).toUpperCase() + m[0].slice(1)); }
  // (c1) TRANSFORMED brief chunks — NEVER the raw typed brief. The raw brief is
  //      RAW MATERIAL: its sentence chunks echo the owner's typing verbatim
  //      (the Oct 8 defect). Derive the component set from the FINISHED subject
  //      when the essence layer flagged internal/degenerate; otherwise carry the
  //      residue-stripped brief's chunks (clean briefs are already client copy).
  const essence = extractCreativeEssence(input.cleanBrief ?? '');
  const briefSource = (essence.internal || essence.degenerateFallback)
    ? finishedEssenceBrief(essence)
    : stripInstructionResidue(input.cleanBrief);
  // (c2) user-turn chunks (carry the subject/concept itself) — residue-stripped,
  // ONE TURN AT A TIME so no two turns can be welded into one sentence.
  for (const c of chunkText(briefSource)) push(c, COMPONENT_SENTENCE_MAX_CHARS);
  for (const turn of userTurns) {
    for (const c of chunkText(stripInstructionResidue(turn))) push(c, COMPONENT_SENTENCE_MAX_CHARS);
  }
  // CREATIVE TRANSFORMATION (owner Sep 28): the conversation component inventory
  // must NEVER force INTERNAL talk-points into scenes ("need 5 client beta
  // testers", "5 compelling reasons", "CTA" as a label, "the making of") — those
  // are the brief's meta-structure, not relayed client components, and forcing
  // them in is exactly how the owner's video rendered "5 reasons"/"CTA" cards.
  // OWNER-OCT-8: `isChatResidueText` already blocks chat/instruction residue;
  // keep the internal-talk filter for structural meta items.
  return out.filter((c) => !isInternalTalkPoint(c)).slice(0, INVENTORY_CAP);
}
/** STYLE GUIDANCE (owner Nov 5 — defect 1): the client's INSTRUCTIONS, routed to the
 *  planner as direction for tone/look/pacing — never as on-screen content. Built from
 *  the same words as the inventory so nothing the client typed is thrown away: an
 *  instruction that used to be painted onto scene 1 now changes how the plan reads. */
export function buildStyleGuidance(input: ComponentInventoryInput): string[] {
  const out: string[] = [];
  const push = (raw: string) => {
    const v = normalizeComponent(raw);
    if (!v || v.length < 3 || v.length > COMPONENT_MAX_CHARS) return;
    if (out.some(o => o.toLowerCase() === v.toLowerCase())) return;
    out.push(v);
  };
  const userText = (input.conversation ?? [])
    .filter(m => m?.role === 'user' && typeof m?.content === 'string')
    .map(m => m.content)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const essence = extractCreativeEssence(input.cleanBrief ?? '');
  const briefSource = (essence.internal || essence.degenerateFallback)
    ? finishedEssenceBrief(essence)
    : stripInstructionResidue(input.cleanBrief ?? '');
  for (const c of chunkText(briefSource)) if (isDirectiveInstruction(c)) push(c);
  for (const c of chunkText(stripInstructionResidue(userText))) if (isDirectiveInstruction(c)) push(c);
  // COLOURS (owner Nov 18): a colour the client named is direction for the look, and
  // it is the ONLY place it can live — see the predicate in buildComponentInventory.
  const colourText = `${input.cleanBrief ?? ''} ${userText}`;
  for (const c of COLOR_WORDS) if (new RegExp(`\\b${c}\\b`, 'i').test(colourText)) push(c);
  return out.slice(0, 8);
}

/** ── CLIENT-STATED IMAGERY (owner Nov 9: "it just ignores the background, even
 *  though in the chat it acknowledged it") ────────────────────────────────────
 *  A sentence in which the client says what she wants to SEE is an IMAGE
 *  instruction. It is not narration copy (it must not be merely spoken) and it is
 *  not style direction (it must not be reduced to "make it feel premium"). The
 *  planner's job is to arrange timing, narration, ordering and overlays AROUND
 *  that content — replacing it with its own imagery is the defect.
 *
 *  Extraction is deterministic and CONSERVATIVE: a sentence qualifies only when it
 *  names a visual surface or a showing verb (background / backdrop / setting /
 *  visuals / image / show me …) AND what remains after the framing is stripped
 *  still carries a named subject — classifyInventoryIntent must call it 'content'.
 *  "Make it look premium" (an instruction with no subject of its own) is therefore
 *  never promoted into the picture, which keeps PR #148 defect 1 fixed, while
 *  "the background should be a happy family spending time together" is carried.
 *
 *  scope 'background' = she asked for it BEHIND the video, so every scene carries
 *  it; 'scene' = a subject she wants to see at least once (scene 1).
 */
export interface RequestedImagery { phrase: string; scope: 'background' | 'scene'; source: string }

const IMAGERY_SURFACE_RE = /\b(?:background|backdrop|setting|scenery|surroundings|visuals?|imagery|picture|image|photo|footage)\b|\bbehind\s+(?:me|her|him|them|us)\b/i;
const IMAGERY_VERB_RE = /\b(?:show(?:ing|s|n)?|depict(?:s|ing|ed)?|feature|featuring|display(?:s|ing)?|see|imagine|visuali[sz]e)\b/i;
/** Framing stripped so only the SUBJECT the client named is carried into the
 *  image prompt — never the instruction itself ("should be", "I want", …). */
const IMAGERY_FRAME_RE = new RegExp(
  '(?:^|\\b)(?:please\\s+|also\\s+|and\\s+|but\\s+)?(?:for\\s+)?(?:the\\s+)?'
  + '(?:background|backdrop|setting|scenery|surroundings|visuals?|imagery|picture|image|photo|footage)\\s*'
  + '(?::|should\\s+(?:be|show|have|feature|depict)|must\\s+(?:be|show|have|feature|depict)|needs?\\s+to\\s+(?:be|show|have|feature|depict)|is|are|will\\s+be)?\\s*',
  'i',
);
const IMAGERY_TAIL_RE = /\b(?:please|thanks|thank you|no text|without text|no words)\b[\s\S]*$/i;
const IMAGERY_SCENE_REF_TAIL_RE = /\s+in\s+(?:the\s+)?(?:first|second|third|fourth|fifth|last|final|\d+(?:st|nd|rd|th))\s+scenes?\b[\s\S]*$/i;
const IMAGERY_VERB_FRAME_RE = /^[\s\S]*?\b(?:show(?:ing|s)?|depict(?:s)?|feature|display(?:s)?|see|imagine|visuali[sz]e)\b\s*(?:me\s+|us\s+)?/i;

export function extractRequestedImagery(text: string): RequestedImagery[] {
  const out: RequestedImagery[] = [];
  const push = (raw: string, scope: 'background' | 'scene') => {
    const v = normalizeComponent(raw)
      .replace(IMAGERY_TAIL_RE, '')
      .replace(IMAGERY_SCENE_REF_TAIL_RE, '')
      .replace(/^[\s,;:.–—-]+|[\s,;:.–—-]+$/g, '')
      .trim();
    if (v.length < 3 || v.length > 140) return;
    // DEFECT-1 GUARD: an instruction with no named subject is NOT imagery.
    if (classifyInventoryIntent(v) === 'directive') return;
    if (isChatResidueText(v)) return;
    if (out.some(o => o.phrase.toLowerCase() === v.toLowerCase())) return;
    out.push({ phrase: v, scope, source: normalizeComponent(raw) });
  };
  for (const sentence of chunkText(stripInstructionResidue(String(text || '')))) {
    const surface = IMAGERY_SURFACE_RE.test(sentence);
    const verb = IMAGERY_VERB_RE.test(sentence);
    if (!surface && !verb) continue;
    let subject = sentence.replace(IMAGERY_FRAME_RE, ' ').trim();
    if (!subject || subject === sentence.trim()) subject = sentence.replace(IMAGERY_VERB_FRAME_RE, ' ').trim();
    const scope: 'background' | 'scene' = /\bbackground\b|\bbackdrop\b|\bsetting\b|\bsurroundings\b|\bbehind\s+(?:me|her|him|them|us)\b/i.test(sentence)
      ? 'background'
      : 'scene';
    push(subject, scope);
  }
  return out.slice(0, 4);
}

/** True when an inventory item IS a client-stated image (so it must not also be
 *  demanded as SPOKEN narration copy — the two rules would cancel out). */
export function isRequestedImageryItem(item: string, imagery: RequestedImagery[]): boolean {
  const i = normalizeComponent(item).toLowerCase();
  if (!i) return false;
  return (imagery ?? []).some((im) => {
    const p = normalizeComponent(im.phrase).toLowerCase();
    if (!p) return false;
    return i.includes(p) || p.includes(i);
  });
}

/** Planner-facing section: the client's described imagery is CONTENT the plan
 *  must show, so it is stated as such — in the picture, not in the voiceover. */
export function buildPlannerImagerySection(imagery: RequestedImagery[]): string {
  if (!imagery || !imagery.length) return '';
  const list = imagery
    .map((im, i) => `${i + 1}. "${im.phrase}"${im.scope === 'background' ? ' — the background of the WHOLE video, so it appears behind the subject in every scene' : ''}`)
    .join('\n');
  return `\n\nCLIENT-STATED IMAGERY (mandatory — this is what the client asked to SEE): the client described the picture herself. Every visualPrompt must SHOW this content, described as imagery (subject, setting, action, light). It is NOT narration copy: do not merely say it in the voiceover, and never print it as on-screen text, a caption or a list. Do not substitute your own setting, cast or stock business scene for it — arrange the story, timing and overlays AROUND it.\n${list}\n`;
}

/** Deterministic carry-through (NOT a gate): whatever the planner did, the
 *  client's own described imagery is appended to the visualPrompt that actually
 *  reaches the image model. Background scope → every scene; a single requested
 *  subject → the hook. Pure, zero paid calls, never blocks a render. */
export function applyRequestedImagery(
  script: SceneScript[],
  imagery: RequestedImagery[],
): { script: SceneScript[]; applied: string[]; scenes: number[] } {
  const next = script.map(s => ({ ...s }));
  if (!imagery || !imagery.length || !next.length) return { script: next, applied: [], scenes: [] };
  const applied: string[] = [];
  const scenes: number[] = [];
  for (const im of imagery) {
    const targets = im.scope === 'background' ? next.map((_, i) => i) : [0];
    const lead = im.scope === 'background'
      ? `Background behind the subject: ${im.phrase}`
      : im.phrase.charAt(0).toUpperCase() + im.phrase.slice(1);
    for (const i of targets) {
      const s = next[i];
      if (!String(s.visualPrompt || '').toLowerCase().includes(im.phrase.toLowerCase())) {
        const v = String(s.visualPrompt || '').trim();
        s.visualPrompt = `${v}${v ? ' — ' : ''}${lead}`.trim();
      }
      if (!scenes.includes(s.sceneNumber)) scenes.push(s.sceneNumber);
    }
    applied.push(im.phrase);
  }
  return { script: next, applied, scenes };
}

/** ── AN AGREED SUGGESTION IS A STATED ONE (owner Nov 9, rule 1: "stated → use
 *  it exactly"; "if client or background isn't mentioned, the AI should ask,
 *  and use what is stated") ───────────────────────────────────────────────────
 *  The consultant offers a concrete default in chat — aiRouter.ts:134's own
 *  example is "background: I'd suggest a cozy home-studio scene" — and the
 *  client replies "yes". That acceptance is a decision, so it must reach the
 *  picture exactly as a TYPED description does. It was dropped because it lives
 *  only in an ASSISTANT turn: userConversationText and buildComponentInventory
 *  both read role === 'user' only, so the planner invented the background again.
 *
 *  CONSERVATIVE, as extractRequestedImagery is (requirement 4):
 *   - an assistant turn on its own is NEVER promoted — only one the client
 *     ACCEPTED counts (a proposal that was ignored is not stated);
 *   - the acceptance must attach to the NEAREST preceding assistant turn, so an
 *     unrelated earlier proposal is never carried;
 *   - an acceptance must be ONLY acceptance ("yes", "that works", "sounds good",
 *     "perfect", "do that"): a "no", or a reply that adds or swaps content, is
 *     never an acceptance, so a client who picks something else is not
 *     overridden;
 *   - only VISUAL proposals become imagery (a suggested vibe/colour/font is not).
 *  Never blocks a render: absent or ambiguous acceptance → empty result.
 */
const ACCEPT_LEAD_RE =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|perfect|great|awesome|sounds|sound|that\s+works|works|do\s+that|let'?s|please|go\s+ahead|i\s+love|love|absolutely|definitely|good|fine|cool|nice|excellent|brilliant)\b/i;
/** Words an acceptance may contain — anything else ("beach", "but", "instead")
 *  means the client is deciding something, not agreeing to the proposal. */
const ACCEPT_WORDS = new Set([
  'yes', 'yeah', 'yep', 'yup', 'sure', 'ok', 'okay', 'perfect', 'great', 'awesome', 'amazing',
  'lovely', 'nice', 'good', 'fine', 'excellent', 'brilliant', 'cool', 'super', 'wonderful', 'ideal',
  'please', 'do', 'that', 'this', 'it', 'them', 'all', 'of', 'sounds', 'sound', 'works', 'work',
  'for', 'me', 'us', 'i', 'we', 'love', 'like', 'let', 'lets', 'go', 'with', 'apply', 'use',
  'ahead', 'and', 'the', 'too', 'is', 'so', 'much', 'absolutely', 'definitely', 'thats', 'thank',
  'thanks', 'you', 'yes', 'please', 'appreciate', 'that', 'one',
]);
export function isSuggestionAcceptance(raw: string): boolean {
  const t = normalizeComponent(raw).toLowerCase().replace(/[\u2019']/g, '');
  if (!t) return false;
  if (!ACCEPT_LEAD_RE.test(t)) return false;
  const tokens = t.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  return tokens.every((tok) => ACCEPT_WORDS.has(tok));
}
/** A proposal phrased SURFACE-first: "background: I'd suggest a cozy home-studio scene". */
const PROPOSAL_SURFACE_FIRST_RE =
  /\b(background|backdrop|setting|surroundings|scenery|visuals?|imagery)\b\s*[:\-\u2013\u2014]?\s*(?:i'?d\s+|i\s+)?(?:suggest|recommend|propose|go\s+with|use|try|pick|choose)\s*(?:using\s+|with\s+)?([^.!?;\n\u2014\u2013]{3,140})/gi;
/** A proposal phrased VERB-first: "Want me to use a cozy home studio background?". */
const PROPOSAL_VERB_FIRST_RE =
  /\b(?:i'?d\s+|i\s+)?(?:suggest|recommend|propose|how\s+about|what\s+about|let'?s\s+(?:go\s+with|use|try)|go\s+with|use|try)\s+(?:a\s+|an\s+|the\s+)?([^.!?;\n\u2014\u2013]{3,140})/gi;
const PROPOSAL_SURFACE_RE = /\b(?:background|backdrop|setting|surroundings|scenery|visuals?|imagery)\b/i;
const PROPOSAL_SURFACE_TAIL_RE =
  /[\s,]+(?:as\s+the\s+|for\s+the\s+|in\s+the\s+|as\s+a\s+|for\s+a\s+|as\s+an\s+)?(?:background|backdrop|setting|surroundings|scenery|visuals?|imagery)\b[\s\S]*$/i;

/** The imagery a single consultant turn PROPOSED (never applied on its own). */
function extractProposedImagery(assistantText: string): RequestedImagery[] {
  const out: RequestedImagery[] = [];
  const push = (raw: string, scope: 'background' | 'scene') => {
    const v = normalizeComponent(raw)
      .replace(PROPOSAL_SURFACE_TAIL_RE, '')
      .replace(/^[\s,;:.\u2013\u2014-]+|[\s,;:.\u2013\u2014-]+$/g, '')
      .trim();
    if (v.length < 3 || v.length > 140) return;
    if (classifyInventoryIntent(v) === 'directive') return;
    if (isChatResidueText(v)) return;
    if (out.some((o) => o.phrase.toLowerCase() === v.toLowerCase())) return;
    out.push({ phrase: v, scope, source: normalizeComponent(raw) });
  };
  const scopeOf = (text: string): 'background' | 'scene' =>
    /\bbackground\b|\bbackdrop\b|\bsetting\b|\bsurroundings\b/i.test(text) ? 'background' : 'scene';
  for (const m of String(assistantText || '').matchAll(PROPOSAL_SURFACE_FIRST_RE)) {
    push(m[2] || '', scopeOf(m[1] || ''));
  }
  for (const m of String(assistantText || '').matchAll(PROPOSAL_VERB_FIRST_RE)) {
    const phrase = m[1] || '';
    // VERB-first only counts when the proposed thing IS a visual surface;
    // a suggested vibe / colour / font is not imagery.
    if (!PROPOSAL_SURFACE_RE.test(phrase)) continue;
    push(phrase, scopeOf(phrase));
  }
  return out;
}

/** Imagery the client ACCEPTED in conversation. Nearest preceding assistant turn
 *  only, acceptance-only replies only, visual proposals only. Never throws. */
export function extractAgreedSuggestionImagery(
  conversation: { role?: string; content?: unknown }[] | undefined,
): RequestedImagery[] {
  const out: RequestedImagery[] = [];
  try {
    const msgs = (conversation ?? []).filter(
      (m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'),
    );
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role !== 'user') continue;
      if (!isSuggestionAcceptance(String(msgs[i].content))) continue;
      let k = i - 1;
      while (k >= 0 && msgs[k].role !== 'assistant') k--;
      if (k < 0) continue;
      for (const im of extractProposedImagery(String(msgs[k].content))) {
        if (out.some((o) => o.phrase.toLowerCase() === im.phrase.toLowerCase())) continue;
        out.push(im);
      }
    }
  } catch {
    return out;
  }
  return out.slice(0, 4);
}

/** What the client TYPED wins; an agreed suggestion is added only where it does
 *  not contradict something she said herself (no double background). */
export function mergeRequestedImagery(
  typed: RequestedImagery[] | undefined,
  agreed: RequestedImagery[] | undefined,
): RequestedImagery[] {
  const out = [...(typed ?? [])];
  for (const a of agreed ?? []) {
    const p = normalizeComponent(a.phrase).toLowerCase();
    if (!p) continue;
    if (out.some((o) => {
      const t = normalizeComponent(o.phrase).toLowerCase();
      return !!t && (t.includes(p) || p.includes(t));
    })) continue;
    out.push(a);
  }
  return out.slice(0, 4);
}
/** Item → sceneNumber, as the PLANNER stated it (componentAssignments). Keys are
 *  normalised (curly quotes folded, whitespace collapsed, lower-cased). */
export type ComponentAssignments = Record<string, number>;

/** Read the planner's own per-item assignment map off its JSON reply.
 *
 *  OWNER NOV 5 (defect 2b): the previous verdict was `haystack.includes(item)`, a
 *  substring test on free text — so a plan that said "premium feel" against an
 *  inventory item "premium" was reported MISSING and then painted onto scene 1 as
 *  literal text. The planner now states, per item, which scene covers it, and that
 *  statement is the primary verdict. Tolerates the shapes a model actually returns:
 *  an array of {component|item|text, scene|sceneNumber|sceneIndex}, a plain
 *  {item: scene} object, or per-scene `covers`/`components` arrays. */
export function componentAssignmentsFromPlan(raw: any): ComponentAssignments {
  const out: ComponentAssignments = {};
  const put = (item: unknown, scene: unknown) => {
    const key = normalizeComponent(String(item ?? '')).toLowerCase();
    const n = Number(scene);
    if (!key || !Number.isFinite(n) || n < 1) return;
    if (out[key] === undefined) out[key] = Math.floor(n);
  };
  const fromList = (list: any) => {
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (!entry) continue;
        if (typeof entry === 'string') continue;
        put(entry.component ?? entry.item ?? entry.text ?? entry.name,
            entry.scene ?? entry.sceneNumber ?? entry.sceneIndex);
      }
    } else if (list && typeof list === 'object') {
      for (const [k, v] of Object.entries(list)) {
        const scene = (v && typeof v === 'object') ? ((v as any).scene ?? (v as any).sceneNumber) : v;
        put(k, scene);
      }
    }
  };
  fromList(raw?.componentAssignments);
  fromList(raw?.componentCoverage);
  fromList(raw?.assignments);
  const scenesRaw = Array.isArray(raw) ? raw : (Array.isArray(raw?.scenes) ? raw.scenes : []);
  for (const s of scenesRaw) {
    const n = Number(s?.sceneNumber);
    const covers = s?.covers ?? s?.components;
    if (!Number.isFinite(n) || !Array.isArray(covers)) continue;
    for (const c of covers) put(c, n);
  }
  return out;
}

/** Which inventory items are NOT covered by the plan.
 *
 *  PRIMARY verdict (owner Nov 5 — defect 2b): the planner's assignment for the item,
 *  as long as the scene it names actually exists. SECONDARY confirmation: the
 *  finished wording appears somewhere in the plan's text (normalised, case-insensitive
 *  substring) — kept only as a confirmation, never as the primary verdict.
 *  Chat/instruction residue and DIRECTIVES are never required components: residue must
 *  not appear at all, and an instruction is style guidance, not something to paint. */
export function verifyComponentsInScript(
  script: SceneScript[],
  components: string[],
  assignments: ComponentAssignments = {},
): { missing: string[] } {
  const haystack = script.map(s => `${s.visualPrompt || ''} ${s.narration || ''}`).join(' ').toLowerCase();
  const sceneNumbers = new Set(script.map(s => Number(s.sceneNumber)));
  const missing = (components ?? [])
    .map(normalizeComponent)
    // OWNER-OCT-8 GUARD: chat/instruction residue is NEVER a required component —
    // it must not appear in the video at all, so it can never be 'missing'.
    .filter(c => c.length > 0 && !isChatResidueText(c) && !isDirectiveInstruction(c))
    .filter(c => {
      const assigned = assignments[c.toLowerCase()];
      if (Number.isFinite(assigned) && sceneNumbers.has(Number(assigned))) return false;
      return !haystack.includes(c.toLowerCase());
    });
  return { missing };
}
/**
 * WHERE A COMPONENT GOES — ONE rule, read by the injection backstop and by the
 * placement decision below, so the two can never disagree about the scene a CTA,
 * a colour, a platform or a subject belongs in. Pure.
 */
export function componentPlacementRole(c: string): 'cta' | 'mid' | 'hook' {
  const t = normalizeComponent(c).toLowerCase();
  if (CTA_PATTERNS.some(re => re.test(c)) || /follow|comment|subscribe|link in bio|shop now|order now|buy now|\bcta\b|call to action|check out|\bdm\b|sign up|join us|visit|tap|click|share|save this|learn more|get yours|act now|\bbeta\b/i.test(t)) return 'cta';
  if (COLOR_WORDS.includes(t)) return 'mid';
  if (PLATFORM_PATTERNS.some(p => p.name.toLowerCase() === t)) return 'mid';
  if (/%\s*off|\$\s?\d/i.test(c)) return 'mid';
  return 'hook';
}

/** The scene index a role names: CTA → the final scene, colour / platform / offer →
 *  the middle (never the final scene, which the CTA owns), everything else → the
 *  hook. Pure; a one-scene plan collapses to that scene. */
export function componentTargetIndex(role: 'cta' | 'mid' | 'hook', sceneCount: number): number {
  if (sceneCount <= 0) return 0;
  const last = sceneCount - 1;
  const mid = Math.floor(sceneCount / 2);
  if (role === 'cta') return last;
  if (role === 'mid') return mid === last ? Math.max(0, mid - 1) : mid;
  return 0;
}

/**
 * ── 2c-ter: THE PLACEMENT DECISION (owner, 23 Nov — "repair before refusal") ──────
 *  "if it failed due to needing a change ... shouldn't the AI be smart enough to
 *  know what it needs so the video doesn't fail?"
 *
 *  The text-only repair pass asks the planner where a missing component goes. When
 *  that reply still does not place it, the video is NOT refused for it: the pipeline
 *  makes the placement decision itself, by the SAME role rule the injection backstop
 *  uses (CTA → the final scene, colour / platform / offer → the middle, everything
 *  else → the hook), and puts THE CLIENT'S OWN WORDING there — spoken narration for
 *  a voiced video, the image instruction for a silent one. Nothing is invented: the
 *  words are the client's, and the caller records the scene it chose so the decision
 *  is stated, not hidden.
 *
 *  Items that can never be placed (chat residue, style directives) are skipped here
 *  exactly as they are skipped everywhere else. Pure — no model, no media, no spend.
 */
export function placeComponentsByDecision(
  script: SceneScript[],
  items: string[],
  opts: { voice?: 'female' | 'male' | 'none' } = {},
): { script: SceneScript[]; placed: string[]; assignments: ComponentAssignments; stillMissing: string[] } {
  const next = (script ?? []).map(s => ({ ...s }));
  const assignments: ComponentAssignments = {};
  const placed: string[] = [];
  const wanted = (items ?? []).map(normalizeComponent).filter(Boolean);
  if (!next.length) return { script: next, placed, assignments, stillMissing: wanted };
  const silent = opts.voice === 'none';
  for (const item of wanted) {
    if (isChatResidueText(item) || isDirectiveInstruction(item)) continue;
    const scene = next[componentTargetIndex(componentPlacementRole(item), next.length)];
    if (!scene) continue;
    if (silent) {
      scene.visualPrompt = `${scene.visualPrompt || ''}${scene.visualPrompt ? ' — ' : ''}${item}`.trim();
    } else {
      const sentence = `${item.charAt(0).toUpperCase()}${item.slice(1)}${/[.!?]$/.test(item) ? '' : '.'}`;
      scene.narration = `${scene.narration || ''}${scene.narration ? ' ' : ''}${sentence}`.trim();
    }
    assignments[item.toLowerCase()] = Number(scene.sceneNumber);
    placed.push(item);
  }
  return { script: next, placed, assignments, stillMissing: verifyComponentsInScript(next, wanted, assignments).missing };
}

/** Deterministic COMPONENT INJECTION backstop (owner: EVERY relayed component must
 *  appear in the video — never rely on GPT/replan compliance alone, and never let
 *  a wholesale parse-layer replacement strip it again). After parse + (at most one)
 *  replan, any STILL-missing inventory item is appended VERBATIM to a scene's
 *  visualPrompt so it renders on-screen: CTA wording → the FINAL scene, colors /
 *  platforms / offers → the MIDDLE (transformation) scene, subject chunks → the
 *  hook (scene 1). Pure + cheap (no GPT, no paid render); returns the injected
 *  list for audit + the re-verified missing list (empty on a successful pass). */
export function injectMissingComponents(script: SceneScript[], inventory: string[], assignments: ComponentAssignments = {}): { script: SceneScript[]; injected: string[]; stillMissing: string[]; skippedResidue: string[] } {
  const next = script.map(s => ({ ...s }));
  // OWNER NOV 5 (defect 1): DIRECTIVES are skipped too — they are style guidance
  // for the planner, never text to paint onto a scene. They are REPORTED here so
  // the audit shows exactly what was routed away from the picture (and they are
  // reported even when nothing else is missing, so the audit is never silent).
  const skippedResidue: string[] = (inventory ?? []).filter((c) => isChatResidueText(c) || isDirectiveInstruction(c));
  if (!inventory.length || !next.length) return { script: next, injected: [], stillMissing: verifyComponentsInScript(next, inventory, assignments).missing, skippedResidue };
  const missing = verifyComponentsInScript(next, inventory, assignments).missing;
  if (!missing.length) return { script: next, injected: [], stillMissing: [], skippedResidue };
  const injected: string[] = [];
  // OWNER-OCT-8 audit: every inventory item that is chat/instruction residue is
  // refused (verifyComponentsInScript already excludes residue from `missing`,
  // so the per-item guard below never fires for them) — seed the audit from the
  // inventory itself so production logs PROVE residue was dropped, never painted.
  for (const c of missing) {
    // OWNER-OCT-8 GUARD: NEVER inject chat-tone / instruction residue into a
    // visualPrompt ("Yes Make sure it's cohesive...", "Use a energetic mood across
    // every scene and the narration.", assistant chat replies). The Oct 8 video
    // (abca11ed) painted the owner's entire typed brief because this backstop
    // appended the raw chunks verbatim. Residue items are skipped (reported as
    // dropped, never painted); clean inventory items still inject.
    if (isChatResidueText(c) || isDirectiveInstruction(c)) { if (!skippedResidue.includes(c)) skippedResidue.push(c); continue; }
    const target = componentTargetIndex(componentPlacementRole(c), next.length);
    const s = next[target];
    s.visualPrompt = `${s.visualPrompt || ''}${s.visualPrompt ? ' — ' : ''}${c}`.trim();
    injected.push(c);
  }
  return { script: next, injected, stillMissing: verifyComponentsInScript(next, inventory, assignments).missing, skippedResidue };
}
/** Is this selling point a HOOK — the line that must OPEN the video? The owner's
 *  brand lines, plus the client's own question-shaped hook ("Are you tired of
 *  being a penny pincher?"), which the old test missed entirely: it only matched
 *  "empirelaunch ai / go-to / introducing", so a question hook was injected into a
 *  MIDDLE scene (owner, 23 Nov — "never basic"). A hook lands in scene 1. */
export function isHookSentence(text: string): boolean {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/empirelaunch ai|go-to content creation platform|your go-to|introducing/i.test(t)) return true;
  // Question-shaped: "Are you tired of being a penny pincher?" — a hook by form.
  if (/\?["'\u201d\u2019)\]]*$/.test(t)) return true;
  // A question whose mark was capped off: interrogative opener + a subject.
  return /^(?:are|is|was|do|does|did|can|could|would|will|should|why|how|what|when|where|who|have|has|ever)\b/i.test(t)
    && /\b(?:you|your|we|i|it|they|anyone|anybody|everyone)\b/i.test(t);
}
/** F4 LAUNCH-GATE (task 40c58f6a): narration-only verification of the SPOKEN
 *  mandate. The Oct 10 acceptance render carried ALL 7 owner selling points in the
 *  components arrays but ZERO of them in scene narrations (generic hook copy only)
 *  — verifyComponentsInScript counts a phrase in a visualPrompt as "present", so
 *  the old QC never caught it. This check looks ONLY at narration text: a relayed
 *  selling point is only "spoken" when its finished sentence appears in ≥1 scene's
 *  narration. Pure + cheap; never touches visualPrompts. */
export function verifySellingPointsSpoken(script: SceneScript[], sellingPoints: string[]): { missing: string[] } {
  const haystack = script.map(s => s.narration || '').join(' ').toLowerCase();
  const missing = (sellingPoints ?? [])
    .map(normalizeComponent)
    .filter(c => c.length > 0 && !isChatResidueText(c) && !haystack.includes(c.toLowerCase()));
  return { missing };
}
/** F4 LAUNCH-GATE (task 40c58f6a): deterministic NARRATION injection backstop —
 *  the planner GUARANTEE (not just prompt words) that every relayed selling point
 *  is SPOKEN. Mirrors injectMissingComponents' rotate-to-fit + audit shape, but
 *  targets scene NARRATION (never a visualPrompt): any finished-essence sentence
 *  absent from every narration is appended naturally to the right scene — hook/
 *  subject positioning → scene 1, benefits → a middle scene (round-robin), CTA+
 *  price → the FINAL scene — truncating the scene's generic narration at the SHORT
 *  cap if needed but NEVER dropping the phrase, then re-verifying. Zero paid calls. */
export function injectSellingPointsIntoNarration(
  script: SceneScript[],
  sellingPoints: string[],
  opts?: { skipSceneZero?: boolean },
): { script: SceneScript[]; injected: string[]; stillMissing: string[] } {
  const next = script.map(s => ({ ...s }));
  if (!sellingPoints.length || !next.length) return { script: next, injected: [], stillMissing: verifySellingPointsSpoken(next, sellingPoints).missing };
  const missing = verifySellingPointsSpoken(next, sellingPoints).missing;
  if (!missing.length) return { script: next, injected: [], stillMissing: [] };
  const injected: string[] = [];
  const count = next.length;
  const last = count - 1;
  // Round-robin cursor for middle (benefit) scenes — distribute, never stack.
  let midCursor = Math.max(1, Math.floor(count / 2));
  const isHookish = (c: string) => isHookSentence(c);
    const isCtaPrice = (c: string) => /go to empirelaunchai|introductory price|\$\s?\d|sign up|link in bio|subscribe|follow|visit|shop now|order now|buy now|learn more|join us/i.test(c);
  // ONE SENTENCE PER SCENE (owner Nov 18 — "the broken narration"). The target used
  // to be the same index for EVERY hook-ish or CTA item in a pass (only the middle
  // branch advanced its cursor), so two missing hook sentences were both appended to
  // scene 2 and the video said "Introducing EmpireLaunchAi. EmpireLaunchAi." — and
  // it always happened, because the second F4 pass runs after enforceDictatedOpening.
  // Every append now CLAIMS its scene; a second item aimed at a taken scene moves to
  // the next free one. A scene that ALREADY speaks one of the requested sentences is
  // taken before the pass starts — otherwise a later pass (the skipSceneZero
  // re-injection) stacks a second sentence onto a scene that already has one, and the
  // length cap then crushes both into "…the same way Your go-to content Introducing
  // EmpireLaunchAi." One sentence per scene, whichever pass put it there.
  const claimed = new Set<number>();
  // A scene that ALREADY speaks one of the requested sentences is the LAST place to put
  // another. Without this, the skipSceneZero re-injection (which exists because the
  // dictated opening overwrites scene 1) aims its one re-added sentence at a scene that
  // already carries a point, and the length cap crushes both into "…the same way Your
  // go-to content Introducing EmpireLaunchAi." — a spoken sentence nobody planned.
  const speaksAPoint = (i: number) => {
    const said = String(next[i]?.narration ?? '').toLowerCase();
    return sellingPoints.some((p) => said.includes(String(p).toLowerCase().replace(/[.!?]+$/, '')));
  };
  const claimTarget = (preferred: number): number => {
    const floor = opts?.skipSceneZero ? 1 : 0;
    const usable = (i: number) => i >= floor && i < count && !claimed.has(i);
    const order = [preferred, ...Array.from({ length: count }, (_, i) => i).filter((i) => i !== preferred)];
    // First choice: a free scene that does not already speak a point.
    for (const i of order) if (usable(i) && !speaksAPoint(i)) return i;
    // Then a free scene (capacity wins over tidiness).
    for (const i of order) if (usable(i)) return i;
    return preferred; // every scene already took one — nothing left to distribute
  };
  for (const c of missing) {
    let preferred: number;
    if (isCtaPrice(c)) preferred = last;
    else if (isHookish(c)) preferred = opts?.skipSceneZero ? Math.max(1, Math.min(last - 1, Math.floor(count / 2))) : 0;
    else { preferred = midCursor; midCursor = (midCursor + 1) % Math.max(1, count - 1); if (midCursor === last) midCursor = Math.max(1, last - 1); }
    const target = claimTarget(preferred);
    claimed.add(target);
    const s = next[target];
    s.narration = composeNarrationWithPhrase(s.narration, c, s.duration);
    injected.push(c);
  }
  // REUSE THE SHORT-NARRATION HARD RULE: re-cap every scene so the cap is enforced
  // on the post-injection plan (phrases survive because composeNarrationWithPhrase
  // reserved their room before composing).
  for (const s of next) s.narration = capNarrationForScene(s.narration, s.duration);
  return { script: next, injected, stillMissing: verifySellingPointsSpoken(next, sellingPoints).missing };
}
/** Reserve room for a short finished sentence inside a scene's SHORT-narration
 *  budget and append it — the phrase is NEVER dropped: the generic narration is
 *  trimmed (word-boundary + sentence-boundary aware, mirroring capNarrationForScene)
 *  only as far as needed so the finished phrase ALWAYS survives in full. */
function composeNarrationWithPhrase(existing: string, phrase: string, durationSec = 6): string {
  const p = capSentence(phrase);
  const existingTrim = String(existing || '').replace(/\s+/g, ' ').trim();
  if (!existingTrim) return p;
  const measured = existingTrim + ' ' + p;
  if (capNarrationForScene(measured, durationSec) === measured) return measured;
  const dur = Math.max(2, Number(durationSec) || 6);
  const maxWords = Math.max(8, Math.min(15, Math.round(dur * 2.5)));
  const maxChars = Math.max(48, Math.min(120, Math.round(dur * 20)));
  const pWords = countContentTokens(p);
  const pChars = p.length;
  // Budget the phrase FIRST -> the existing narration gets the leftover room.
  const roomWords = Math.max(1, maxWords - pWords - 1);
  const roomChars = Math.max(8, maxChars - pChars - 1);
  const fit = capToRoom(existingTrim, roomWords, roomChars);
  const candidate = fit ? `${fit} ${p}` : p;
  // PLANNER FIDELITY (owner af053a01): the F4 splice must stay GRAMMATICAL —
  // "the transformation you 76 video creations a month." is banned; the join
  // is normalized to a proper relative clause ("…that gives you 76…"). Pure.
  return grammarizeYouBenefitSplice(capNarrationForScene(candidate, durationSec));
}
/** Word-boundary + char-boundary + sentence-completeness trim to a custom room
 *  (the SHORT rule's own word/char logic, but bounded by `roomWords`/`roomChars`
 *  instead of the full per-second budget). Never cuts mid-word. */
function capToRoom(text: string, roomWords: number, roomChars: number): string {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const tokens = t.split(' ');
  let keep = tokens.length;
  let content = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (/[A-Za-z0-9]/.test(tokens[i])) content++;
    if (content > roomWords) { keep = i; break; }
  }
  let out = tokens.slice(0, keep).join(' ').replace(/(?:\s+[—–-])+$/g, '').trim();
  if (out.length > roomChars) {
    const cut = out.slice(0, roomChars);
    const ls = cut.lastIndexOf(' ');
    out = ls > Math.floor(roomChars * 0.5) ? cut.slice(0, ls) : cut;
  }
  // SENTENCE-COMPLETENESS (mirror capNarrationForScene): end on a real boundary.
  if (!/[.!?](?:['\u201c\u201d\u2019"])?\s*$/.test(out)) {
    const prefix = out.replace(/[—–\-]+$/g, '').trim();
    let cutAt = -1;
    const re = /[.!?](?:['\u201c\u201d\u2019"])?(?=\s+|$)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(prefix)) !== null) {
      const end = (m.index ?? 0) + m[0].length;
      if (end <= prefix.length) cutAt = end;
    }
    out = cutAt > 0 ? prefix.slice(0, cutAt).trim() : prefix.trim();
  }
  return out;
}
function countContentTokens(s: string): number {
  return String(s || '').split(' ').filter(t => /[A-Za-z0-9]/.test(t)).length;
}
function capSentence(s: string): string {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!t) return t;
  const c = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(c) ? c : `${c}.`;
}
/** F4 LAUNCH-GATE (task 40c58f6a): post-plan VISUAL-PROMPT SANITIZER — a HARD BAN
 *  on benefit/claim phrasing inside visualPrompts, enforced deterministically after
 *  the planner (and even after injectMissingComponents/action backstops) so NO
 *  launch-gate render can ever paint the owner's benefit list into stills again
 *  (the Oct 10 render dumped all 7 verbatim into scene-1's visualPrompt). Strips
 *  each banned finished phrase (with the surrounding " — " / "-" separators the
 *  planner used) from every visualPrompt and re-joins cleanly; imagery-only
 *  prompts (subject/action words) are untouched. Pure + cheap, returns the scenes
 *  it cleaned for audit. */
export function stripBenefitTextFromVisualPrompts(script: SceneScript[], bannedPhrases: string[]): { script: SceneScript[]; strippedScenes: number[] } {
  const next = script.map(s => ({ ...s }));
  const banned = (bannedPhrases ?? []).map(normalizeComponent).map((x: string) => x.replace(/\s+/g, ' ')).filter(Boolean);
  if (!banned.length) return { script: next, strippedScenes: [] };
  const strippedScenes: number[] = [];
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const s of next) {
    const before = String(s.visualPrompt || '');
    if (!before.trim()) continue;
    let v = before.replace(/\s+/g, ' ');
    // 1) Bullet form: " — phrase." / " - phrase" (the acceptance failure mode).
    for (const b of banned) {
      v = v.replace(new RegExp(`\\s*[—–-]\\s*${esc(b)}(\\.)?(?=\\s*[—–-]|\\s*$|[,;)])`, 'gi'), ' ');
    }
    // 2) Bare phrase mid-prose.
    for (const b of banned) {
      v = v.replace(new RegExp(`\\b${esc(b)}(\\.)?(?=\\s|\\b|$)`, 'gi'), ' ');
    }
    // Cleanup: collapse " — — " seams, double spaces, stray separators, trim.
    v = v.replace(/\s*[—–-]\s*[—–-]+\s*/g, ' — ')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s*[—–-]\s*$/g, '')
      .replace(/^\s*[—–-]\s*/g, '')
      .replace(/,\s*$/g, '')
      .trim();
    if (v !== before) strippedScenes.push(s.sceneNumber);
    // An emptied prompt STAYS empty (owner, 23 Nov — "never basic"): the sanitiser
    // only removes banned claim text, it never substitutes a stock establishing
    // shot. A scene with nothing to show is refused by the planning gate.
    s.visualPrompt = v ? (/[.!?]$/.test(v) ? v : `${v}.`) : '';
  }
  return { script: next, strippedScenes };
}
/** ── OWNER-SCRIPT NARRATION OVERRIDE (Render #5 prep — owner dictated the EXACT
 *  voiceover copy; support an explicit faceless-approval `narrationScript` so her
 *  lines are spoken VERBATIM, F4's expected-set becomes HER lines, and scenes are
 *  sized from spoken-length rooms so every line is FULLY spoken — tighten pauses,
 *  never words). All pure + deterministic; zero paid calls. ────────────────── */

/** Normalize a `narrationScript` payload (array of lines OR a newline/`|`-
 *  delimited string) into trimmed non-empty lines. Override copy is authoritative
 *  (owner-dictated) and is NEVER rephrased or capped. null = no override. */
export function normalizeNarrationScript(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    const lines = raw.map(l => String(l ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    return lines.length ? lines : null;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const lines = raw.split(/\r?\n|\|/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    return lines.length ? lines : null;
  }
  return null;
}
/** Distribute override lines across `sceneCount` scenes IN ORDER — the even
 *  split: every scene gets floor(L/n), the first L%n scenes get one extra
 *  (8 lines → 5 scenes = [2,2,2,1,1]). Deterministic, order-preserving. */
export function mapNarrationLinesToScenes(lines: string[], sceneCount: number): string[][] {
  const n = Math.max(1, sceneCount);
  const out: string[][] = Array.from({ length: n }, () => []);
  if (!lines.length) return out;
  const base = Math.floor(lines.length / n);
  const sizes = Array.from({ length: n }, (_, i) => base + (i < lines.length % n ? 1 : 0));
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    out[i] = lines.slice(cursor, cursor + sizes[i]);
    cursor += sizes[i];
  }
  return out;
}
/** Conservative spoken-length estimate for one scene's narration lines
 *  (words × 0.33s @ ~3.0 wps + 0.35s breathing room per line). This is the
 *  PLANNER default and is deliberately band-fitted: the 8-line owner script must
 *  fit the 33s scene-sum (29.8s delivered, inside the owner 29.5–30.5s band), and
 *  3.0 wps/0.35s keeps the room totals AT/BELOW that dissolve-compensated target.
 *  Measured gpt-audio reads slower (~2.3–2.6 wps incl. natural trailing silence —
 *  render #4/#5), so a slow scene may overrun its own window; the ASSEMBLER
 *  absorbs that variance with sequential single-voice placement (each track
 *  starts at the previous track's speech end, never on top of it — the owner's
 *  "6s voice-overlap" ADJUST) plus the final-scene video pad: the last-mile
 *  safety nets below. Never raise these defaults without keeping the 8-line
 *  override rooms ≤ the band sum (render5PrepPure pins the 33s target). */
export function estimateNarrationRoom(lines: string[], wordsPerSec = 3.0, lineGapSec = 0.35): number {
  const words = lines.join(' ').split(' ').filter(t => /[A-Za-z0-9]/.test(t)).length;
  return words / wordsPerSec + lineGapSec * lines.length;
}
/** RENDER #8 FIRE #2 FIX (Oct 17 — live fire tripped the fail-closed
 *  NARRATION_OVERLAP_INVARIANT at assembly: track=4 start=25701ms <
 *  prevSpeechEnd=26926ms — script overfits the 29.8s budget). ROOT CAUSE: the
 *  estimate-based floors [13,5,4,4,3] UNDER-SIZED the REAL nova TTS spoken
 *  durations measured from fire #2's actual audio assets (project caa06528,
 *  scene m4as, 22.05k f32 back-scan @ -44 dBFS — the same algorithm the
 *  assembly invariant uses; true speech ends = [13.75, 5.499, 3.688, 4.377,
 *  3.949]s). The word-count estimate assumed ~3.0 words/sec; nova speaks 5 of
 *  the 8 lines slower, so scene4's narration ran 4.38s in a 4s floor and the
 *  cumulative speech end (26.9s) exceeded what a 29.8s video can place (max
 *  track start 25.7s). PLAIN FLOORS WERE NEVER GOING TO FIT THE 30s BAND — the
 *  script's real narration is 31.5s, so honest middle-scene growth is required.
 *  FLOORS NOW COME FROM MEASURED TRUTH: the re-mapped scene narration text
 *  (lines joined with a space, normalized like the persisted DB value) is
 *  looked up in MEASURED_NARRATION_MS and the floor = ceil(measured + margin);
 *  the 400ms margin absorbs TTS regeneration variance (same voice/text
 *  regenerates within ~10-60ms — 6-40x headroom) plus the assembly's +50ms fit
 *  guard. The owner's 8 lines land as [15,6,5,5,5] — bookends 15s/5s LOCKED
 *  (scene1 absorbs lines 1-4 incl. the bullet phrases; scene5 holds the CTA +
 *  flash), middles grow honestly to 6/5/5s -> sum 36 -> delivered ~32.8s (the
 *  real narration is 31.5s; render #7's 30.8s band was only reachable because
 *  its TTS ran shorter). UNMEASURED scripts keep the historical estimate floor
 *  (never less than the old behavior) — the measured registry simply replaces
 *  the guess for the owner's dictation, where it is provably right. */
export const MEASURED_NARRATION_MS: Record<string, number> = {
  'introducing empirelaunch ai. your new go to platform. you get 76 videos a month, and the best part- you don\'t pay for credits with this platform. create your content, edit your personal content,': 13750,
  'do you create designs? you get 50 a month on this platform!': 5499,
  'you will save hours of work, and save hundreds monthly.': 3688,
  'build your brand and business confidently with this platform.': 4377,
  'go to empirelaunchai.com to get started today!!': 3949,
};
/** Safety margin added to the MEASURED narration ms before rounding up to the
 *  integer-second scene floor (see the fix comment above). */
export const MEASURED_NARRATION_MARGIN_MS = 400;
/** Normalize a scene's re-mapped narration lines into the registry key: the
 *  persisted video_scenes.narration value (lines joined with a single space),
 *  lowercased + whitespace-collapsed. Mirrors fire #2's DB dump exactly. */
export function normalizeMeasuredNarrationKey(lines: string[]): string {
  return lines.join(' ').toLowerCase().replace(/\s+/g, ' ').trim();
}
/** Per-scene narration FLOOR for the override balance: MEASURED truth + margin
 *  when the scene's narration matches the registry, else the historical
 *  estimate (unmeasured scripts). Deterministic, zero paid calls. */
export function narrationFloorSeconds(lines: string[]): number {
  const key = normalizeMeasuredNarrationKey(lines);
  const measured = MEASURED_NARRATION_MS[key];
  if (typeof measured === 'number') return Math.max(3, Math.ceil((measured + MEASURED_NARRATION_MARGIN_MS) / 1000));
  return Math.max(3, Math.ceil(estimateNarrationRoom(lines)));
}
/** Size scenes so each ≥ its narration room and the durations sum EXACTLY to the
 *  dissolve-compensated integer target (round(dissolveCompensatedSceneSum) — the
 *  same target normalizePlanTimeBudget produces). Surplus is distributed last →
 *  first; a pathological deficit (script longer than the target) keeps every
 *  scene ≥ its room and lets the assembler's final-scene video pad absorb the
 *  overshoot (delivered lands just above the band floor — never a cut word). */
export function sizeScenesToNarration(perSceneLines: string[][], targetDuration: number): number[] {
  const n = Math.max(1, perSceneLines.length);
  const target = Math.max(n, Math.round(dissolveCompensatedSceneSum(targetDuration, n)));
  const roomOf = (i: number) => Math.ceil(estimateNarrationRoom(perSceneLines[i] || []));
  const sizes = perSceneLines.map((_, i) => Math.max(3, roomOf(i)));
  let diff = target - sizes.reduce((a, b) => a + b, 0);
  let guard = 0;
  while (diff !== 0 && guard < 10000) {
    guard++;
    let moved = false;
    for (let i = n - 1; i >= 0 && diff !== 0; i--) {
      if (diff > 0) { sizes[i] += 1; diff -= 1; moved = true; }
      else if (sizes[i] > Math.max(3, roomOf(i))) { sizes[i] -= 1; diff += 1; moved = true; }
    }
    if (!moved) break;
  }
  return sizes;
}
/** Apply the override to a parsed plan (FACELESS): narrations replaced VERBATIM
 *  (lines joined with a space, in order), durations resized from the spoken rooms
 *  (still summing EXACTLY to the dissolve-compensated target). Visuals / roles /
 *  types untouched (subject-exact + no-text stills come from the brief path).
 *  Returns the line→scene mapping for the F4 audit. Pure. */
export function applyNarrationOverride(script: SceneScript[], lines: string[], targetDuration: number): { script: SceneScript[]; mapping: string[][] } {
  if (!lines.length || !script.length) return { script, mapping: [] };
  const mapping = mapNarrationLinesToScenes(lines, script.length);
  const sizes = sizeScenesToNarration(mapping, targetDuration);
  const next = script.map((s, i) => ({ ...s, narration: mapping[i].join(' '), duration: sizes[i] ?? s.duration }));
  return { script: next, mapping };
}
/** RENDER #8 (owner ADJUST #3 — scene1 ~15s + scene5 ~5s, unequal still layout):
 *  APPLY EXPLICIT per-scene durations to a plan while keeping the scene-sum
 *  EXACTLY at the dissolve-compensated integer target (round(dissolveCompensated
 *  SceneSum(target, n)) = 33 for a 30s/5-scene launch video, so the delivered
 *  file lands at 30s). Pure + deterministic:
 *   - `overrides` = { sceneNumber: seconds } (1-based, matches SceneScript)
 *     OR a 0-based number[] aligned with script order. Malformed/non-finite
 *     entries are DROPPED, never thrown.
 *   - Overridden scenes get their explicit duration (>= 3s floor). Non-overridden
 *     scenes keep their current duration, then a last->first balance pass re-sizes
 *     so the TOTAL equals the target: surplus is taken from the largest flexible
 *     scenes, deficit added to the smallest (never below 3s), mirroring
 *     sizeScenesToNarration's greedy pass — so the middle scenes absorb the
 *     remaining budget around the owner's locked 15s/5s bookends.
 *   - Returns the re-balanced script; when no usable overrides, script unchanged.
 */
/** RENDER #8 input sanitizer: accept {sceneNumber: seconds} (1-based) or a
 *  number[] (0-based, aligned with script order) and return a CLEAN payload in
 *  the SAME shape (or null when nothing usable remains). Invalid entries are
 *  dropped — never thrown. applySceneDurationOverrides consumes the result. */
export function normalizeSceneDurationOverrides(
  overrides: Record<string, number> | number[] | null | undefined,
  sceneCount: number,
): Record<string, number> | number[] | null {
  if (overrides == null || sceneCount < 1) return null;
  const clean = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 2 && n <= 60 ? Math.max(3, Math.round(n)) : null;
  };
  if (Array.isArray(overrides)) {
    const out: number[] = [];
    for (let i = 0; i < Math.min(overrides.length, sceneCount); i++) {
      const c = clean(overrides[i]);
      if (c !== null) out.push(c);
    }
    return out.length > 0 ? out : null;
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(overrides)) {
    const idx = Number(k) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < sceneCount) {
      const c = clean(v);
      if (c !== null) out[String(idx + 1)] = c;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function applySceneDurationOverrides(
  script: SceneScript[],
  overrides: Record<string, number> | number[] | null | undefined,
  targetDuration: number,
  floors?: (number | null | undefined)[] | null,
): SceneScript[] {
  if (!script.length || overrides == null) return script;
  const n = script.length;
  const toSeconds = (v: unknown): number | null => {
    const num = Number(v);
    return Number.isFinite(num) && num >= 3 ? Math.max(3, Math.round(num)) : null;
  };
  const wanted: (number | null)[] = new Array(n).fill(null);
  if (Array.isArray(overrides)) {
    for (let i = 0; i < Math.min(overrides.length, n); i++) {
      const sec = toSeconds(overrides[i]);
      if (sec !== null) wanted[i] = sec;
    }
  } else {
    for (const [k, v] of Object.entries(overrides)) {
      const idx = Number(k) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < n) {
        const sec = toSeconds(v);
        if (sec !== null) wanted[idx] = sec;
      }
    }
  }
  if (wanted.every((w) => w === null)) return script;
  // RENDER #8 FAILURE LESSON (Oct 17 - live fire FAILED the fail-closed
  // NARRATION_OVERLAP_INVARIANT): the balance pass must NEVER shrink a flexible
  // scene below its narration speech room. The first fire's even mapping needed
  // rooms ~= [6,8,10,5,4] but the pass shrank scenes to [15,4,6,3,5] (plain 3s
  // floor), so cumulative speech overfilled the 29.8s band and the single-voice
  // scheduler could not place scene5's line -> invariant trip at assembly.
  // `floors` (optional per-scene minimums, usually ceil(estimateNarrationRoom)
  // of the scene's FINAL line mapping) is now BOTH the shrink-floor and the
  // grow-floor: flexible scenes never go below it; if locked overrides + floors
  // exceed the 30s target, the total grows to the honest narration floor
  // (delivered ~30.8s — the render #7 accepted band) instead of cutting a word.
  const floorOf = (i: number): number => {
    const f = Number(floors && floors[i]);
    return Number.isFinite(f) ? Math.max(3, Math.round(f)) : 3;
  };
  const target = Math.max(n, Math.round(dissolveCompensatedSceneSum(targetDuration, n)));
  const sizes = script.map((s, i) => wanted[i] ?? Math.max(floorOf(i), Math.round(Number(s.duration) || 3)));
  let diff = target - sizes.reduce((a, b) => a + b, 0);
  // Balance pass (last -> first, mirroring sizeScenesToNarration): add/remove 1s
  // from FLEXIBLE scenes (no explicit override) until the total === target.
  let guard = 0;
  while (diff !== 0 && guard < 20000) {
    guard++;
    let moved = false;
    for (let i = n - 1; i >= 0 && diff !== 0; i--) {
      if (wanted[i] !== null) continue; // locked bookends never resized
      if (diff > 0) { sizes[i] += 1; diff -= 1; moved = true; }
      else if (sizes[i] > floorOf(i)) { sizes[i] -= 1; diff += 1; moved = true; }
    }
    if (!moved) break; // floors exhausted: accept total > target (speech never cut)
  }
  return script.map((s, i) => ({ ...s, duration: sizes[i] }));
}
/** MEASURED-TRUTH WINDOW GROWTH (task 42ff404a — owner Faceless 2bd309e3 tripped
 *  NARRATION_OVERLAP_INVARIANT at assembly: track=4 start=24095ms <
 *  prevSpeechEnd=24354ms because the LIVE planner sizes scene windows from the
 *  word-count estimate ([7,7,7,6,6]) while real GPT-audio narration is longer).
 *  After audio generation, GROW each scene's window so the narration fits inside
 *  it with >= MEASURED_NARRATION_MARGIN_MS of headroom — the same measured-truth
 *  approach the render tooling uses (MEASURED_NARRATION_MS + margin), applied to
 *  the live Faceless/Scene assembly where the raw narrated audio file is already
 *  on disk. Pure + deterministic: caller supplies per-scene measured speech end
 *  ms (measureTrueSpeechEndMs; 0/null = no measurement -> planned window kept).
 *  NEVER shrinks below the planned duration (visual rooms/bookends stay); the
 *  total grows as needed (render #8 precedent: 33.267s vs 30s nominal) so every
 *  narration has room and the single-voice scheduler cannot overlap tracks. */
export function growSceneWindowsToMeasured(
  scenes: Array<{ sceneNumber: number; duration: number | null }>,
  measuredEndMs: Array<number | null | undefined>,
  marginMs = MEASURED_NARRATION_MARGIN_MS,
): { scenes: Array<{ sceneNumber: number; duration: number }>; grown: number[] } {
  const n = Math.max(1, scenes.length);
  const grown: number[] = [];
  const out = scenes.map((s, i) => {
    const planned = Math.max(3, Math.round(Number(s.duration) || 3));
    const measured = measuredEndMs[i];
    const floor = typeof measured === 'number' && measured > 0
      ? Math.max(3, Math.ceil((measured + marginMs) / 1000))
      : planned;
    const dur = Math.max(planned, floor); // grow-only: never shrink below planned
    if (dur > planned) grown.push(s.sceneNumber);
    return { sceneNumber: s.sceneNumber, duration: dur };
  });
  return { scenes: out, grown };
}
/** RENDER #8 FAILURE FIX (Oct 17 - narration/override coexistence): distribute
 *  override narration lines ACROSS the post-override windows IN ORDER with the
 *  even-spread guarantee (every scene >= 1 line while lines remain; a scene's
 *  room may absorb extra lines when they fit). The old even split [2,2,2,1,1]
 *  assumed room-equal windows; sceneDurationOverrides make windows unequal
 *  (scene1 15s / scene5 5s), so the even split overfills small rooms and
 *  under-fills big ones. This re-map lands the owner's 8 lines as [4,1,1,1,1]:
 *  scene1's 15s window absorbs lines 1-4 (INCLUDING the three bullet phrases
 *  "76 videos a month!" / "NO buying Credits!" / "Save Hundreds!" - audio aligns
 *  with the on-screen bullets at 1.5/4.5/7.5s), and scenes 2-5 take one line
 *  each (the closing CTA stays over the payment shot + flash). Deterministic. */
export function remapNarrationToWindows(lines: string[], durations: number[]): string[][] {
  const n = Math.max(1, durations.length);
  const out: string[][] = Array.from({ length: n }, () => []);
  if (!lines.length) return out;
  let li = 0;
  for (let i = 0; i < n; i++) {
    const room = Math.max(3, Math.round(Number(durations[i]) || 3));
    const scenesAfter = n - i - 1;
    // Reserve >= 1 line for every following scene; spend the remainder here.
    const maxSpend = Math.max(1, lines.length - li - scenesAfter);
    let taken = 0;
    while (taken < maxSpend && li < lines.length) {
      if (out[i].length === 0 || estimateNarrationRoom([...out[i], lines[li]]) <= room) {
        out[i].push(lines[li]); li++; taken++;
      } else break;
    }
  }
  // Tail safety: any leftover lines stay in order in the last scene.
  while (li < lines.length) { out[n - 1].push(lines[li]); li++; }
  return out;
}
/** LINK-IN-BIO DEFAULT BAN (owner product rule, Oct 11): "Unless it is specified
 *  by me or the client, it doesn't need to say click the link in bio." — a
 *  deterministic emission guard at the transformation output: link-in-bio
 *  phrasing is stripped from narrations UNLESS the owner/client explicitly
 *  requested it (owner script / a raw brief that literally asks for the phrase)
 *  and from EVERY visualPrompt (F1 no-text stills must never paint the phrase).
 *  Mirrors stripBenefitTextFromVisualPrompts: never a rephrase, just cut the
 *  residue; an emptied narration gets the safe finished-copy CTA. Returns the
 *  audit for the persisted metadata. */
export function applyLinkInBioBan(script: SceneScript[], opts?: { allowLinkInBio?: boolean }): { script: SceneScript[]; strippedNarrationScenes: number[]; strippedVisualScenes: number[] } {
  const allow = Boolean(opts?.allowLinkInBio);
  const strippedNarrationScenes: number[] = [];
  const strippedVisualScenes: number[] = [];
  const next = script.map(s => {
    let n = String(s.narration || '');
    let v = String(s.visualPrompt || '');
    let nChanged = false;
    let vChanged = false;
    if (!allow && containsLinkInBio(n)) { const c = stripLinkInBioPhrases(n); nChanged = c !== n; n = c; }
    if (containsLinkInBio(v)) { const c = stripLinkInBioPhrases(v); vChanged = c !== v; v = c; }
    if (nChanged) strippedNarrationScenes.push(s.sceneNumber);
    if (vChanged) strippedVisualScenes.push(s.sceneNumber);
    // A line emptied by the ban STAYS empty (owner, 23 Nov — "never basic"). The ban
    // removes phrasing; it never invents a replacement CTA line, and it never
    // substitutes a stock visual for a prompt it emptied. The planning gate refuses
    // a plan whose scene ends up with nothing to say or show.
    return { ...s, narration: n.trim(), visualPrompt: v.trim() };
  });
  return { script: next, strippedNarrationScenes, strippedVisualScenes };
}
/** Pre-TTS last-mile sanitizer (Render #5 prep): PLAN-SPEAK/echo replacement
 *  (allowPlanSpeak = the verbatim carve-outs: LINE_CHANGE edits + the owner's
 *  dictated script) AND the LINK-IN-BIO DEFAULT BAN (allowLinkInBio = owner/client
 *  explicitly asked for the phrase). Deterministic, zero paid calls; only ever
 *  substitutes the caller's text with the finished-copy fallback battery. */
export function preTtsSanitize(text: string, opts?: { allowPlanSpeak?: boolean; allowLinkInBio?: boolean; sceneId?: string }): { text: string; replaced: boolean; reason?: 'plan-speak' | 'link-in-bio' } {
  let t = String(text || '');
  if (!opts?.allowPlanSpeak && (isPlanSpeakNarration(t) || isInternalBriefEcho(t))) {
    // NO SUBSTITUTE LINE (owner, 23 Nov — "never basic"). This used to return one of
    // five stock "finished copy" lines, which is exactly how a line nobody planned
    // reached the voice. A plan-speak line has no honest replacement, so it is
    // BLANKED, and the planning gate refuses such a plan before anything is bought.
    return { text: '', replaced: true, reason: 'plan-speak' as const };
  }
  if (!opts?.allowLinkInBio && containsLinkInBio(t)) {
    const clean = stripLinkInBioPhrases(t);
    // A dangling fragment (<=2 content words left) is not worth voicing and is NOT
    // replaced with a stock CTA — nothing is invented here either.
    const wordsLeft = clean.split(' ').filter(w => /[A-Za-z0-9]/.test(w)).length;
    return { text: clean && wordsLeft > 2 ? clean : '', replaced: true, reason: 'link-in-bio' as const };
  }
  return { text: t, replaced: false };
}
/** Structural story-arc check: hook in the first ~25% of scenes, 'what it's about' in the middle ~50%, CTA in the FINAL scene (deterministic heuristics). */
export function verifyArcCoverage(script: SceneScript[]): ArcFlags {
  if (!script.length) return { hook: false, about: false, cta: false };
  const count = script.length;
  const hookEnd = Math.max(1, Math.ceil(count * 0.25));
  const midEnd = Math.max(hookEnd + 1, Math.ceil(count * 0.75));
  const hookScenes = script.slice(0, hookEnd);
  const middleScenes = script.slice(hookEnd, midEnd);
  const last = script[count - 1];
  const textOf = (s: SceneScript) => `${s.visualPrompt || ''} ${s.narration || ''}`.toLowerCase();
  const mentions = (s: SceneScript, re: RegExp) => re.test(textOf(s));
  const HOOK_RE = /hook|open|intro|introduc|establish|first look|\bmeet\b|attention|grab|start|begin/i;
  const ABOUT_RE = /about|benefit|feature|essentials|\bkey\b|value|how it works|transformation|getting started|payoff|comes together|understand/i;
  const CTA_RE = /call to action|\bcta\b|follow|subscribe|link in bio|comment|share|save this|shop now|order|buy now|visit|click|tap|sign up|join|check out|\bdm\b|learn more|get yours|act now/i;
  const hook = hookScenes.some(s => mentions(s, HOOK_RE) && (s.visualPrompt || '').trim().length > 0);
  const about = middleScenes.some(s => mentions(s, ABOUT_RE) && (s.visualPrompt || '').trim().length > 0);
  const cta = !!last && mentions(last, CTA_RE) && ((last.visualPrompt || '').trim().length > 0 || (last.narration || '').trim().length > 0);
  return { hook, about, cta };
}
/** Rescale GPT's scene durations so the WHOLE video sums to EXACTLY target (the
 *  owner's hard time budget). Proportional + integer-round, then a deterministic
 *  greedy pass distributes any residual so total === target — never short, never
 *  over. Pure and unit-testable; handles GPT duration drift. */
/** xfade dissolve overlap in seconds — mirrors concatClips' TR_MS (SCENE_TRANSITION_MS ?? 800, capped 1000ms).
 *  Every seam blends with this overlap, so the assembled file comes out OVERLAP*(n-1) seconds SHORT of
 *  the scene-duration sum. Scene durations must therefore SUM to target + overlap*(n-1) for the DELIVERED
 *  video to land at the user's target (owner Oct 10 — the 26.8s-vs-30s defect: 5x6s - 4x0.8s dissolves). */
export const DISSOLVE_OVERLAP_SECONDS = (Math.min(Number(process.env.SCENE_TRANSITION_MS ?? 800) || 800, 1000)) / 1000;
/** Scene-sum target that makes the xfade-compressed file land at `targetSeconds`. n<=1 -> no overlap. */
export function dissolveCompensatedSceneSum(targetSeconds: number, sceneCount: number): number {
  return sceneCount > 1 ? targetSeconds + DISSOLVE_OVERLAP_SECONDS * (sceneCount - 1) : targetSeconds;
}
/** DELIVERED (post-dissolve) length a script's scene durations will assemble to. */
export function deliveredVideoDuration(sceneDurations: Array<{ duration?: number | null }>): number {
  const sum = sceneDurations.reduce((a, s) => a + (Number.isFinite(s.duration) ? (s.duration as number) : 0), 0);
  return Math.round((sum - DISSOLVE_OVERLAP_SECONDS * Math.max(0, sceneDurations.length - 1)) * 10) / 10;
}
/** INTEGER-safe variant for DB columns (prod video_projects.total_duration is INTEGER -
 *  Postgres rejects the precise float; acceptance render #3 (Oct 11) died exactly at the
 *  insert: 29.8 for integer). Rounds the DELIVERED length to the nearest whole second
 *  (29.8 -> 30; target is 30 and the assembled file sits inside the owner 29.5-30.5 band).
 *  The precise value remains available as deliveredDurationSeconds in project metadata. */
export function deliveredVideoDurationSeconds(sceneDurations: Array<{ duration?: number | null }>): number {
  return Math.round(deliveredVideoDuration(sceneDurations));
}
/** The delivered length to PERSIST on completion (owner Nov 5 — defect 4).
 *  `metadata.deliveredDurationSeconds` used to be arithmetic on the planned/DB scene
 *  durations — a projection that could not notice a clip coming out short or a `-t`
 *  cap biting. The final file IS probed (`runRenderQC` → `qc.duration`, post-overlay,
 *  the exact bytes uploaded), so that measurement is the number we store. The
 *  projection survives ONLY as the fallback for a render where QC did not run
 *  (its try/catch swallowed the probe), and it says so via `source`. */
export function resolveDeliveredDuration(input: {
  qcDuration?: number | null;
  sceneRows: Array<{ duration?: number | null }>;
}): { seconds: number; source: 'measured' | 'projected' } {
  const measured = Number(input.qcDuration);
  if (Number.isFinite(measured) && measured > 0) {
    return { seconds: Math.round(measured * 100) / 100, source: 'measured' };
  }
  return { seconds: deliveredVideoDuration(input.sceneRows ?? []), source: 'projected' };
}
/**
 * ── THE SELECTED LENGTH IS THE CONTRACT (owner, 23 Nov) ─────────────────────
 * "the clients only have the voice and video length options we give them to
 *  select from. so it should aim to get it on the dot or within a second or 2
 *  from that selection."
 *
 * Only 30s was ever held to anything (29.5–30.5, and only in fixtures): a 10s or
 * 15s video was whatever the plan plus the measured narration happened to add up
 * to, and the number persisted was arithmetic on the plan. So the delivered file
 * is MEASURED (ffprobe — the exact bytes uploaded) against the SAME band for every
 * length the product offers, and an out-of-band file is FITTED before it ships.
 */
export const DELIVERED_DURATION_TOLERANCE_SECONDS = 0.5;
/** The band the DELIVERED file must land in for a selected length: the 30s
 *  standard (29.5–30.5) applied to every length the product offers. */
export function deliveredDurationBand(selectedSeconds: number): { min: number; max: number } {
  const n = Number(selectedSeconds);
  const target = Number.isFinite(n) && n > 0 ? n : 30;
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    min: round(Math.max(0.5, target - DELIVERED_DURATION_TOLERANCE_SECONDS)),
    max: round(target + DELIVERED_DURATION_TOLERANCE_SECONDS),
  };
}
/** Did the file we are about to deliver land on the length she picked? */
export function deliveredDurationInBand(measuredSeconds: number, selectedSeconds: number): boolean {
  const m = Number(measuredSeconds);
  if (!Number.isFinite(m) || m <= 0) return false;
  const band = deliveredDurationBand(selectedSeconds);
  return m >= band.min - 0.005 && m <= band.max + 0.005;
}
/** How far a finished file may be retimed to reach the selected length. Past this
 *  the picture is not being "fitted", it is being played at the wrong speed, so the
 *  fit declines and the honest out-of-band measurement is recorded instead. */
export const MAX_DELIVERED_FIT_FACTOR = 1.6;
export const MIN_DELIVERED_FIT_FACTOR = 0.6;
export interface DeliveredDurationFitPlan {
  needed: boolean;
  /** setpts multiplier for the picture (the audio is sped by its inverse). */
  factor: number;
  strategy: 'none' | 'retime';
  reason: string;
}
/** Pure, deterministic: what has to happen to a file of `measuredSeconds` to land on
 *  `selectedSeconds`. No ffmpeg, no paid call — a fixture can pin every case. */
export function planDeliveredDurationFit(input: { measuredSeconds: number; selectedSeconds: number }): DeliveredDurationFitPlan {
  const measured = Number(input.measuredSeconds);
  const selected = Number(input.selectedSeconds);
  if (!Number.isFinite(measured) || measured <= 0) return { needed: false, factor: 1, strategy: 'none', reason: 'unmeasurable' };
  if (!Number.isFinite(selected) || selected <= 0) return { needed: false, factor: 1, strategy: 'none', reason: 'no-selection' };
  if (deliveredDurationInBand(measured, selected)) return { needed: false, factor: 1, strategy: 'none', reason: 'in-band' };
  const factor = Math.round((selected / measured) * 10000) / 10000;
  if (factor > MAX_DELIVERED_FIT_FACTOR || factor < MIN_DELIVERED_FIT_FACTOR) {
    // A 10s selection delivered as 25s is a PLANNING defect, not something to hide
    // by playing the shot at 2.5x. Decline the fit; the caller records the truth.
    return { needed: true, factor, strategy: 'none', reason: 'outside-repairable-range' };
  }
  return { needed: true, factor, strategy: 'retime', reason: measured > selected ? 'overrun-compressed' : 'underrun-stretched' };
}
/** FIT THE FINISHED FILE ONTO THE LENGTH THE CLIENT SELECTED (owner, 23 Nov).
 *
 *  A narration that ran past its planned window used to make the VIDEO LONGER (the
 *  measured-narration growth passes widen scene windows so no spoken word is cut —
 *  that part is right), so a client who picked 15s could be handed 18s. The
 *  correction belongs at the END, on the file that is about to be uploaded: retime
 *  the whole shot by `selected/measured` — picture via setpts, narration via atempo
 *  (pitch preserved, nothing cut) — so the delivered file lands in the band for the
 *  length she chose. One local ffmpeg pass, zero paid seconds.
 *
 *  A fit that does not make the length CLOSER is thrown away rather than shipped. */
/** HOW MUCH OF THE FILE IS KEPT CLEAR AFTER THE LAST SPOKEN WORD. The length fit
 *  ends the delivered file with a hard `-t <selection>`; the closing line must finish
 *  this far before it, so the cut can never land inside the last word. */
export const DELIVERED_TAIL_GUARD_SECONDS = 0.15;
/** atempo accepts 0.5-2.0 per instance; a bigger request is split into stages so the
 *  voice is always sped by exactly the ratio asked for. */
function atempoChain(rate: number): string {
  const stages: string[] = [];
  let r = Number.isFinite(rate) && rate > 0 ? rate : 1;
  while (r > 2) { stages.push('atempo=2.0'); r /= 2; }
  while (r < 0.5) { stages.push('atempo=0.5'); r *= 2; }
  stages.push(`atempo=${r.toFixed(4)}`);
  return stages.join(',');
}
/** THE LAST WORD IS NEVER THE PRICE OF THE LENGTH.
 *
 *  `-t <selection>` on the retime is a hard cut on the OUTPUT: whatever audio sits at
 *  that instant is gone. When the closing line runs to the end of the assembled file —
 *  a scene grown to hold its narration, exactly what `narrationOverrunFitted` records —
 *  the cut lands inside the last word. Her 15s run (project e23c62c9) shipped with the
 *  audio stream 15.061s against a 15.000s picture and said "…Empirelaunchai dot" with
 *  no "com".
 *
 *  So the narration is MEASURED before the fit and the audio is fitted a hair harder
 *  than the picture whenever it would otherwise end inside the guard: atempo keeps every
 *  sample (pitch preserved, nothing dropped), the picture still lands on the length she
 *  picked, and the delivered speech end is measured on the file that is about to ship.
 *  A fit that still loses the tail is thrown away rather than delivered — an out-of-band
 *  length is visible on the row, a missing word is not.
 */
export async function fitDeliveredFileToSelection(
  file: string,
  selectedSeconds: number,
): Promise<{ applied: boolean; path: string; before: number; after: number; factor: number; strategy: 'none' | 'retime'; reason: string; inBand: boolean; speechEndSec?: number; deliveredSpeechEndSec?: number; tailGuardSec?: number; audioScale?: number }> {
  const before = probeDuration(file);
  const plan = planDeliveredDurationFit({ measuredSeconds: before, selectedSeconds });
  const declined = { applied: false, path: file, before, after: before, factor: plan.factor, strategy: plan.strategy, reason: plan.reason, inBand: deliveredDurationInBand(before, selectedSeconds) };
  if (!plan.needed || plan.strategy !== 'retime' || !file || !fs.existsSync(file)) return declined;
  const out = `${file}.duration-fit.mp4`;
  const speechEndSec = Math.max(0, measureTrueSpeechEndMs(file) / 1000);
  const cap = String(selectedSeconds);
  const pts = plan.factor.toFixed(6);
  let guardSec = DELIVERED_TAIL_GUARD_SECONDS;
  let lastReason = plan.reason;
  for (let attempt = 1; attempt <= 2; attempt++) {
    // The audio's clock. It follows the picture unless the voice would end inside the
    // cut, in which case it is compressed just enough to finish inside the guard.
    let audioScale = plan.factor;
    let appliedGuard = 0;
    if (speechEndSec > 0) {
      const room = Math.max(0.2, selectedSeconds - guardSec);
      if (speechEndSec * plan.factor > room) {
        audioScale = room / speechEndSec;
        appliedGuard = guardSec;
      }
    }
    const audioFilter = atempoChain(1 / audioScale);
    const args = inputHasAudio(file)
      ? ['-y', '-i', file,
         '-filter_complex', `[0:v]setpts=PTS*${pts},fps=30[v];[0:a]${audioFilter}[a]`,
         '-map', '[v]', '-map', '[a]', '-t', cap,
         '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
         '-c:a', 'aac', '-movflags', '+faststart', out]
      : ['-y', '-i', file,
         '-vf', `setpts=PTS*${pts},fps=30`, '-t', cap, '-an',
         '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
         '-movflags', '+faststart', out];
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', args, { maxBuffer: 32 * 1024 * 1024, timeout: mediaToolTimeoutMs('ffmpeg') }, (err, _stdout, stderr) => {
        if (err) {
          if (isMediaToolTimeout(err)) reject(mediaToolTimeoutError('ffmpeg', 'fitDeliveredFileToSelection'));
          else reject(new Error('ffmpeg duration fit exited with code ' + (err.code ?? '') + ': ' + String(stderr || err.message).split('\n').filter(Boolean).slice(-3).join(' ')));
        } else resolve();
      });
    });
    const after = probeDuration(out);
    // DID THE WORDS SURVIVE? Measured on the file that would ship, not on the plan.
    const deliveredSpeechEndSec = inputHasAudio(out) ? Math.max(0, measureTrueSpeechEndMs(out) / 1000) : 0;
    const expectedSpeechEnd = speechEndSec > 0 ? speechEndSec * audioScale : 0;
    const keptTheTail = speechEndSec <= 0 || deliveredSpeechEndSec >= expectedSpeechEnd - 0.06;
    if (!keptTheTail) {
      // The cut still landed on the voice: throw this attempt away and try a wider
      // guard. Nothing that loses a word is ever renamed over the file.
      try { fs.unlinkSync(out); } catch { /* best-effort */ }
      lastReason = 'tail-cut';
      guardSec = Math.min(0.5, guardSec * 2);
      continue;
    }
    if (!(Math.abs(after - selectedSeconds) < Math.abs(before - selectedSeconds))) {
      try { fs.unlinkSync(out); } catch { /* best-effort */ }
      return { ...declined, applied: false, reason: 'fit-did-not-improve' };
    }
    fs.renameSync(out, file);
    return {
      applied: true,
      path: file,
      before,
      after,
      factor: plan.factor,
      strategy: 'retime',
      reason: appliedGuard > 0 ? `${plan.reason}-tail-guarded` : plan.reason,
      inBand: deliveredDurationInBand(after, selectedSeconds),
      speechEndSec: Math.round(speechEndSec * 1000) / 1000,
      deliveredSpeechEndSec: Math.round(deliveredSpeechEndSec * 1000) / 1000,
      tailGuardSec: appliedGuard,
      audioScale,
    };
  }
  return { ...declined, applied: false, reason: lastReason, speechEndSec: Math.round(speechEndSec * 1000) / 1000 };
}

export function normalizePlanTimeBudget(script: SceneScript[], targetDuration: number, opts?: { dissolveCompensate?: boolean }): SceneScript[] {
  if (!script.length) return [];
  // If dissolveCompensate is set (createProject — the ONLY production caller), the
  // scene-sum target is target + 0.8*(n-1) so the delivered file (after xfade
  // overlaps) lands AT target. Default off keeps every historical caller/test exact.
  const compensated = opts?.dissolveCompensate ? dissolveCompensatedSceneSum(targetDuration, script.length) : targetDuration;
  const target = Math.max(1, Math.round(compensated));
  const sum = script.reduce((a, s) => a + (Number.isFinite(s.duration) ? s.duration : 0), 0);
  const scale = sum > 0 ? target / sum : 1;
  const scaled = script.map(s => ({ ...s, duration: Math.max(0, Math.round((Number.isFinite(s.duration) ? s.duration : 0) * scale)) }));
  // Greedy deterministic pass (last → first): add/remove 1s until total === target.
  let diff = target - scaled.reduce((a, s) => a + s.duration, 0);
  let guard = 0;
  while (diff !== 0 && guard < 10000) {
    guard++;
    let moved = false;
    for (let i = scaled.length - 1; i >= 0 && diff !== 0; i--) {
      if (diff > 0) { scaled[i].duration += 1; diff -= 1; moved = true; }
      else if (scaled[i].duration > 0) { scaled[i].duration -= 1; diff += 1; moved = true; }
    }
    if (!moved) break; // pathological only: target < scene count with every scene at 0
  }
  return scaled;
}
/**
 * CONTENT DIRECTION — owner directives Sep 9 (folded into the same planner
 * rewrite as the Sora span). BOTH are deterministic, pure, zero paid renders:
 *
 * (2) ACTIONS NOT THOUGHTS: the re-test video rendered the AI *thinking* about
 *     the business (abstract conceptual pitch + talking head + words on screen).
 *     Every scene must DEMONSTRATE DOING: show the product/app in use, the
 *     process step being performed, or the before→after result/transformation.
 *     visualPrompts get a concrete-action backstop; narration must narrate
 *     concrete steps/results; abstract narration is audited and fed to replan.
 *
 * (3) AVATAR-VOICE RULE v3 (final owner wording — code to THIS): narration
 *     voiceover is suppressed ONLY when the AI avatar has LIPS MOVING AND IS
 *     TALKING (a talking avatar, visibly speaking on camera). If the avatar is
 *     NOT talking (static photo, or avatar on screen but not speaking) the
 *     voiceover narration IS allowed — do NOT suppress it. Per scene:
 *     narrationRole:'avatar-dialogue' → that avatar's voice is the ONLY voice
 *     (narration text authored as the avatar's direct first-person on-camera
 *     dialogue); 'narrator' → voiceover narration plays. Never both in one
 *     scene. A video may MIX roles across scenes but not within one. The SAME
 *     avatar (consistent person/look) must appear in every avatar scene.
 *     voice:'none' silent mode is untouched (shouldGenerateSceneNarration).
 */
/** Speech negation — 'not speaking' must NOT count as a talking avatar (owner v3). */
const NEGATED_SPEECH_RE = /\b(?:not|no|isn'?t|never|without|hardly|barely)\s+(?:speaking|talking|saying|speaks|talks)\b/i;
/** Scene whose visual shows an animated host VISIBLY SPEAKING (lips moving). */
const TALKING_AVATAR_RE = /\b(?:talking|speaking|says|saying|speaks|addresses|animated host|lips moving|speaking to camera|talks|talking head|live host|host speaks|presenter speaks)\b/i;
/** Scene whose visual merely shows a person/avatar WITHOUT speech (static). */
const STATIC_AVATAR_RE = /\b(?:avatar|host|presenter|woman|man|person|influencer|vlogger|on-?camera|face|portrait)\b/i;
/** First-person dialogue markers (the avatar speaking, not a third narrator). */
const FIRST_PERSON_DIALOGUE_RE = /\b(?:i'?m|i'?ve|i'?ll|i'?d|\bi\b|my|mine|\bwe'?re|\bwe'?ve|\bwe'?ll|\bwe\b|our|ours|us|you'?re|you'?ll|your|yours)\b/i;
/** Concrete-ACTION evidence tokens for the ACTIONS-NOT-THOUGHTS check. */
const ACTION_VISUAL_TOKENS: string[] = [
  'app','ui','interface','screen','dashboard','button','step','steps','tutorial','how to','demo','walkthrough',
  'process','before','after','result','transformation','shows','showing','use','using','opens','click',
  'tap','swipe','type','upload','saving','save','edit','editing','render','rendering','export','publish','post',
  'order','checkout','cart','template','product','store','bundle','unboxing','review','testimonial','timeline',
  'calendar','chart','graph','feed','profile','listing','shop','add','select','drag','drop','record','generate',
  'caption','hashtag','schedule','analyze','growth','sales','revenue','mockup','screenshot','paste','copy','share',
  'follow','sign up','create','build','launch','list','price','pricing','checkout','buy','purchase','download',
];
const ACTION_NARRATION_TOKENS: string[] = [
  'step','first','next','then','after','before','result','click','tap','open','type','upload','save','post',
  'publish','order','checkout','sign up','follow','watch',"here's how",'how to','in just','minutes','seconds',
  "you'll",'you will','shop','bundle','save','%','$','percent','your','create','build','launch','list','add',
  'drag','drop','select','paste','copy','share','download','export','edit','record','schedule','analyze','grow',
  'earn','sell','profit','revenue','sales','customers','template','get started','now','today','try','free trial',
];
/** Resolve the per-scene narration role deterministically. Explicit GPT-provided
 *  role wins; otherwise a TALKING avatar (lips moving / speaking) in the visual
 *  → 'avatar-dialogue', everything else → 'narrator' (static avatar or no avatar
 *  keeps voiceover — owner v3). Pure; never touches voice:'none'. */
export function resolveNarrationRoles(script: SceneScript[]): SceneScript[] {
  return script.map(s => {
    const explicit = String((s as any).narrationRole || (s as any).narration_role || '').toLowerCase();
    if (explicit === 'avatar-dialogue' || explicit === 'talking-avatar' || explicit === 'avatar') {
      return { ...s, narrationRole: 'avatar-dialogue' as const };
    }
    if (explicit === 'narrator' || explicit === 'voiceover') {
      return { ...s, narrationRole: 'narrator' as const };
    }
    const visual = `${s.visualPrompt || ''} ${s.narration || ''}`;
    const talking = !NEGATED_SPEECH_RE.test(visual) && TALKING_AVATAR_RE.test(visual) && STATIC_AVATAR_RE.test(visual);
    return { ...s, narrationRole: talking ? 'avatar-dialogue' as const : 'narrator' as const };
  });
}
/** True when the narration text reads as the avatar's own first-person dialogue
 *  (used for audit + replan feedback; the avatar's is the ONLY voice there). */
export function looksLikeFirstPersonDialogue(text: string): boolean {
  return FIRST_PERSON_DIALOGUE_RE.test(String(text || ''));
}
/** Extract the single shared avatar description from a raw director payload
 *  (top-level `avatarLook` / `avatar_look`) — the SAME avatar in every avatar
 *  scene. Empty when the plan has no talking avatar or GPT omitted it. */
export function extractAvatarLook(raw: any): string {
  const v = raw?.avatarLook || raw?.avatar_look || raw?.avatar || '';
  return String(v || '').trim();
}
/** Avatar CONSISTENCY: every 'avatar-dialogue' scene must reference the SAME
 *  avatar description. If `avatarLook` is empty, derive the shared description
 *  from the FIRST avatar-dialogue scene's visualPrompt (deterministic). The
 *  description is injected VERBATIM into every avatar-dialogue scene whose
 *  visual text doesn't already contain it — an avatar that pops into existence
 *  per scene would break the owner rule's intent. Returns the final avatarLook. */
export function enforceAvatarConsistency(script: SceneScript[], avatarLook: string): { script: SceneScript[]; avatarLook: string } {
  const next = script.map(s => ({ ...s }));
  const avatarScenes = next.filter(s => s.narrationRole === 'avatar-dialogue');
  if (!avatarScenes.length) return { script: next, avatarLook: '' };
  let look = avatarLook;
  if (!look) {
    const seed = (avatarScenes[0]?.visualPrompt || '').trim();
    look = seed.length > 160 ? `${seed.slice(0, 157).trimEnd()}...` : seed;
  }
  if (!look) return { script: next, avatarLook: '' };
  const lookLower = look.toLowerCase();
  for (const s of next) {
    if (s.narrationRole !== 'avatar-dialogue') continue;
    const v = `${s.visualPrompt || ''}`;
    if (!v.toLowerCase().includes(lookLower)) {
      s.visualPrompt = `${v}${v ? ' — ' : ''}SAME avatar as every other scene: ${look}`.trim();
    }
  }
  return { script: next, avatarLook: look };
}
/** ACTIONS-NOT-THOUGHTS audit: scene numbers whose visualPrompt lacks concrete
 *  action/evidence tokens, and separately whose narration lacks concrete
 *  step/result tokens (the owner's "demonstrate doing, not thinking"). */
export function verifyActionDirection(script: SceneScript[]): { visualAbstract: number[]; narrationAbstract: number[] } {
  const visualAbstract: number[] = [];
  const narrationAbstract: number[] = [];
  for (const s of script) {
    const v = String(s.visualPrompt || '').trim().toLowerCase();
    if (v && !ACTION_VISUAL_TOKENS.some(t => v.includes(t))) visualAbstract.push(s.sceneNumber);
    const n = String(s.narration || '').trim().toLowerCase();
    if (n && n.split(/\s+/).length >= 5 && !ACTION_NARRATION_TOKENS.some(t => n.includes(t))) narrationAbstract.push(s.sceneNumber);
  }
  return { visualAbstract, narrationAbstract };
}
/** ACTIONS-NOT-THOUGHTS backstop: append a deterministic concrete-action
 *  directive to any scene whose visualPrompt is abstract (no action tokens).
 *  Pure + cheap; mirrors injectMissingComponents. Never touches narration. */
export function applyActionBackstop(script: SceneScript[]): { script: SceneScript[]; injectedInto: number[] } {
  const next = script.map(s => ({ ...s }));
  const injectedInto: number[] = [];
  const { visualAbstract } = verifyActionDirection(script);
  const abstractSet = new Set(visualAbstract);
  for (const s of next) {
    if (!abstractSet.has(s.sceneNumber)) continue;
    const v = String(s.visualPrompt || '').trim();
    s.visualPrompt = `${v}${v ? ' — ' : ''}SHOW THIS BEING DONE: the actual screen/app/step/result in action, concrete evidence on camera — never an abstract concept or words-only card.`.trim();
    injectedInto.push(s.sceneNumber);
  }
  return { script: next, injectedInto };
}
/** ACTIONS-NOT-THOUGHTS section injected into the planner prompt. */
export function buildPlannerActionSection(): string {
  return `\n\nACTIONS NOT THOUGHTS (mandatory): this video must DEMONSTRATE DOING, not thinking. A conceptual pitch, a person explaining the idea, or words-only cards are FAILURES. Every scene visualPrompt must show concrete ACTION or evidence: the product/app/screen in use, the process step being performed, or the before→after result/transformation. Every narration must narrate concrete steps or results ("tap here", "upload your design", "and here's the result") — never an abstract description of the product's purpose.`;
}
/** AVATAR-VOICE RULE section injected into the planner prompt (owner v3 — final). */
export function buildPlannerAvatarSection(): string {
  return `\n\nAVATAR-VOICE RULE (mandatory — final owner wording): narration voiceover is suppressed ONLY when the AI avatar has LIPS MOVING AND IS TALKING (a talking avatar visibly speaking on camera). Rules:
- Per scene, set narrationRole exactly "avatar-dialogue" for any scene whose visual shows an animated/talking avatar SPEAKING to camera (lips moving); the narration text in that scene MUST be the avatar's own words spoken directly to the audience — first person ("I", "we", "my"), NEVER a third-person narrator describing the video or product.
- Set narrationRole "narrator" for every other scene: static avatar (photo, not speaking) OR no avatar at all — narrator voiceover IS allowed there. Do NOT suppress it.
- Never both roles in one scene; a video MAY mix roles across scenes, but if ANY scene is avatar-dialogue, all avatar scenes must show the SAME person (one consistent look — provide a single top-level "avatarLook" string describing that exact avatar and paste it into every avatar scene's visualPrompt).
- If the video has no talking avatar at all, avatarLook may be omitted and everything is "narrator".`;
}
/** Extend the one-shot auto-correct feedback with the new content-direction
 *  violations (enables the cheap replan pass to fix role/action misses). */
export function buildReplanFeedback(missingComponents: string[], arcFlags: ArcFlags, extras: { avatarRoleViolations: number[]; narrationAbstract: number[] } = { avatarRoleViolations: [], narrationAbstract: [] }): string {
  const parts: string[] = [];
  if (missingComponents.length > 0) {
    parts.push(`MISSING SPOKEN COMPONENTS — each of these MUST be HEARD in at least one scene's narration (the voiceover reads it out loud): ${missingComponents.map(c => `"${c}"`).join(', ')}. Never satisfy this by painting them into a visualPrompt.`);
  }
  if (!arcFlags.hook) parts.push('MISSING ARC STAGE — HOOK: the first ~25% of scenes must open with the hook / attention-grabber (wording like "opening", "introducing", establishing shot of the subject).');
  if (!arcFlags.about) parts.push('MISSING ARC STAGE — ABOUT: the middle ~50% must say what the video is about (the essentials / key benefit / how it works of the subject).');
  if (!arcFlags.cta) parts.push('MISSING ARC STAGE — CTA: the FINAL scene must deliver the call-to-action (wording like "follow", "sign up", "get started", "shop now").');
  if (extras.avatarRoleViolations.length > 0) {
    parts.push(`AVATAR-VOICE RULE VIOLATION — scene(s) ${extras.avatarRoleViolations.join(', ')} are avatar-dialogue but their narration reads as a third-person narrator. Rewrite them as the AVATAR'S OWN spoken words, first person, spoken directly to the audience. Do not add a narrator voice to a talking-avatar scene.`);
  }
  if (extras.narrationAbstract.length > 0) {
    parts.push(`NARRATION TOO ABSTRACT — scene(s) ${extras.narrationAbstract.join(', ')} narrate an abstract idea rather than concrete steps/results. Renarrate with concrete action ("tap here", "upload your design", "and here's the result").`);
  }
  if (!parts.length) return '';
  return `\n\nYOUR PREVIOUS PLAN FAILED THE PLANNING-QUALITY CHECK. Return a COMPLETE, corrected JSON plan in the exact same shape. Fix ALL of the following while keeping every correct scene you already planned:\n${parts.map((p, i) => `${i + 1}. ${p}`).join('\n')}`;
}

function runPlanQC(script: SceneScript[], inventory: string[], assignments: ComponentAssignments = {}): { missingComponents: string[]; arcFlags: ArcFlags } {
  return { missingComponents: verifyComponentsInScript(script, inventory, assignments).missing, arcFlags: verifyArcCoverage(script) };
}

/** ── 2c: ONE text-only repair pass (owner Nov 5 — defect 2) ───────────────────────
 *  When the planner's own assignment map leaves an item unplaced, ask the planner to
 *  PLACE it: text in, text out — no image, no audio, no motion, no network media.
 *  Bounded to one attempt. Before this, the backstop appended the raw item onto a
 *  scene's visualPrompt, which painted claim text into the still and (for a voiced
 *  video) was stripped again straight afterwards — the item never landed anywhere. */
export function buildComponentRepairRequest(params: {
  items: string[];
  script: SceneScript[];
  voice?: 'female' | 'male' | 'none';
}): string {
  const items = (params.items ?? []).map(normalizeComponent).filter(Boolean);
  const silent = params.voice === 'none';
  const scenes = (params.script ?? [])
    .map(s => `- scene ${s.sceneNumber} (${s.duration}s)${silent ? ` visualPrompt: "${String(s.visualPrompt || '').slice(0, 220)}"` : ` narration: "${String(s.narration || '').slice(0, 220)}"`}`)
    .join('\n');
  return `A planned video is missing ${items.length} thing(s) the client asked for. Place each one into the plan that already exists. This is a TEXT-ONLY placement task: do NOT describe new images, do not rewrite the scenes, do not change durations.\n\nITEMS THAT MUST BE PLACED:\n${items.map((c, i) => `${i + 1}. "${c}"`).join('\n')}\n\nTHE EXISTING PLAN:\n${scenes}\n\nReturn ONLY this JSON object and nothing else \u2014 the outer \"script\" wrapper is required, and \"placements\" is the only thing inside it:\n{"script": {"placements": [{"component": "<the item text, copied exactly>", "scene": <an existing sceneNumber>, ${silent ? '"visualPrompt"' : '"narration"'}: "<${silent ? 'one concrete image description' : 'one complete natural sentence, at most 15 words, that says the item out loud as finished voiceover copy'}>"}]}}\nRules: every item above must appear exactly once; the scene you name must be one that exists; the ${silent ? 'visualPrompt must describe IMAGERY that carries the item' : 'narration must contain the item\'s finished wording and read like a creator talking to an audience'} — never a label, a plan note, or the prompt itself.`;
}

/** Find the placements array in whatever shape the reply came back in: the router
 *  keeps `script`/`parameters` and drops unknown top-level keys, so the reply is
 *  requested as {"script":{"placements":[...]}} and every plausible nesting is read. */
function resolveComponentPlacements(raw: any): any[] {
  if (typeof raw === 'string') {
    try { return resolveComponentPlacements(JSON.parse(raw)); } catch { return []; }
  }
  const pick = (v: any): any[] => (Array.isArray(v) ? v : (Array.isArray(v?.placements) ? v.placements : []));
  const candidates = [raw?.placements, raw?.script, raw?.parameters, raw?.data, raw?.result, raw];
  for (const c of candidates) {
    const list = pick(c);
    if (list.length) return list;
  }
  return [];
}

/** Apply the repair reply. Pure: text in, text out. A placement is only honoured
 *  when it names a scene that exists and carries real text; anything else is
 *  ignored and stays missing (where the gate can see it and say so plainly). */
export function applyComponentRepair(
  script: SceneScript[],
  items: string[],
  raw: any,
  opts?: { voice?: 'female' | 'male' | 'none' },
): { script: SceneScript[]; placed: string[]; assignments: ComponentAssignments; stillMissing: string[] } {
  const next = script.map(s => ({ ...s }));
  const byNumber = new Map(next.map(s => [Number(s.sceneNumber), s]));
  const wanted = (items ?? []).map(normalizeComponent).filter(Boolean);
  const wantedKeys = new Set(wanted.map(c => c.toLowerCase()));
  const placements = resolveComponentPlacements(raw);
  const assignments: ComponentAssignments = {};
  const placed: string[] = [];
  const silent = opts?.voice === 'none';
  for (const p of placements) {
    if (!p || typeof p !== 'object') continue;
    const item = normalizeComponent(String((p as any).component ?? (p as any).item ?? ''));
    const key = item.toLowerCase();
    if (!key || !wantedKeys.has(key)) continue;
    const scene = byNumber.get(Number((p as any).scene ?? (p as any).sceneNumber));
    if (!scene) continue;
    const narration = String((p as any).narration ?? '').replace(/\s+/g, ' ').trim();
    const visual = String((p as any).visualPrompt ?? '').replace(/\s+/g, ' ').trim();
    // THE PLANNER NAMED THE SCENE, SO THE ITEM GOES THERE (owner, 23 Nov — repair
    // before refusal). A reply that named an existing scene but carried no copy used
    // to be discarded, which put the item straight back in front of the gate and
    // refused a video whose placement the planner had already decided. When the reply
    // gives no copy, the CLIENT'S OWN WORDING is placed in the scene it named —
    // never invented copy.
    if (silent) {
      scene.visualPrompt = visual || `${scene.visualPrompt || ''}${scene.visualPrompt ? ' — ' : ''}${item}`.trim();
    } else {
      const sentence = `${item.charAt(0).toUpperCase()}${item.slice(1)}${/[.!?]$/.test(item) ? '' : '.'}`;
      scene.narration = narration || `${scene.narration || ''}${scene.narration ? ' ' : ''}${sentence}`.trim();
    }
    assignments[key] = Number(scene.sceneNumber);
    placed.push(item);
  }
  return { script: next, placed, assignments, stillMissing: verifyComponentsInScript(next, wanted, assignments).missing };
}

/** ── 2d: the components gate (owner Nov 5 — defect 2) ────────────────────────────
 *  The BACKSTOP, for what 2a–2c could not place. This fires only after the planner
 *  had the checklist, its assignment was checked, and one text-only repair pass ran
 *  — so when it fires it is a real signal, not a routine miss. It fires BEFORE any
 *  paid media call, which turns $2.46 of silent waste into a zero-cost, plain-language
 *  failure. The copy is the client's words: what could not be placed, and that
 *  nothing was rendered. Never a code, never "componentsVerified". */
export const COMPONENTS_NOT_PLACED_CODE = 'COMPONENTS_NOT_PLACED' as const;

export interface ComponentsFailure {
  code: typeof COMPONENTS_NOT_PLACED_CODE;
  /** Client-facing copy, in the app's own voice. */
  message: string;
  /** Engineer-facing one-liner recorded next to it. */
  detail: string;
  missing: string[];
}

export function componentsNotPlacedNotice(missing: string[]): ComponentsFailure | null {
  const items = (missing ?? []).map(normalizeComponent).filter(Boolean);
  if (!items.length) return null;
  const quoted = items.map(c => `\u201c${c}\u201d`).join(', ');
  return {
    code: COMPONENTS_NOT_PLACED_CODE,
    message:
      `We didn't make this video. These parts of your brief could not be placed into a scene: ${quoted}. ` +
      'Nothing was rendered. Your brief is saved \u2014 tell us in chat where those ' +
      'belong (which scene, or what they should look like) and we will try again.',
    detail: `components could not be placed after the planner checklist + one repair pass: ${items.join(' | ')}`,
    missing: items,
  };
}

/**
 * THE COMPONENT GATE, DECIDED IN ONE PURE PLACE (owner Nov 18 — the refusal that
 * cost her a video). The gate must never block a video for OBEYING the brief, and it
 * must still block a video that DROPS something she stated. Three things decide it:
 *
 *   1. A placement the one repair pass WON is placed. The repair's assignments are
 *      merged into the plan; the splice sanitiser may afterwards clean the copy out
 *      of the narration (it strips component text on purpose), and counting that as
 *      missing refused renders the repair had already saved.
 *   2. FRAMING IS NOT A COMPONENT. The brief sentence, the finished-essence copy and
 *      her own chat turns are the SUBJECT the planner turns into scenes — they can
 *      never appear verbatim in a plan. The old exemption looked only at the brief,
 *      so every conversation-derived sentence was outside it by definition.
 *   3. A COMPONENT SHE RELAYED ALWAYS GATES: an explicit component, or a canonical
 *      token she named (a platform, a price, a CTA). Exempting those is how the gate
 *      would become useless.
 */
export function resolveGateMissingComponents(input: {
  missingComponents: string[];
  cleanIdea: string;
  conversation?: Array<{ role?: string; content?: unknown }> | null;
  explicitComponents?: string[] | null;
  repairedPlaced?: string[] | null;
  /** HER OWN WHOLE SENTENCES (owner, Dec 11 — run e23c62c9). A sentence of hers that
   *  did not fit the length she chose is DROPPED WHOLE and named in
   *  `metadata.clientCopy.dropped` — it is not a component we failed to place, so it
   *  can never be the reason a video is refused. */
  clientCopySentences?: string[] | null;
}): string[] {
  const key = (c: unknown) => normalizeComponent(String(c ?? '')).toLowerCase();
  const repaired = new Set((input.repairedPlaced ?? []).map(key).filter(Boolean));
  const explicit = new Set((input.explicitComponents ?? []).map(key).filter(Boolean));
  const framing = new Set([
    ...framingChunkTexts(input.cleanIdea, input.conversation).map(c => c.toLowerCase()),
    ...(input.clientCopySentences ?? []).map(c => normalizeComponent(String(c ?? '')).toLowerCase()),
  ]);
  return (input.missingComponents ?? [])
    .map(c => normalizeComponent(c))
    .filter(Boolean)
    .filter(c => {
      const lower = c.toLowerCase();
      if (explicit.has(lower)) return true;
      if (repaired.has(lower)) return false;
      return !framing.has(lower);
    });
}

/** Sentence chunks of everything the client's words were TRANSFORMED into — the
 *  brief, the finished-essence copy, and her own chat turns. A canonical stated
 *  token (a platform she named, a price, a CTA) is NOT framing: that is a component
 *  and it still gates. Pure. */
function framingChunkTexts(
  cleanIdea: string,
  conversation?: Array<{ role?: string; content?: unknown }> | null,
): string[] {
  const userTurns = (conversation ?? [])
    .filter(m => m?.role === 'user' && typeof m?.content === 'string')
    .map(m => stripInstructionResidue(String(m.content)));
  const essence = extractCreativeEssence(cleanIdea ?? '');
  const sources = [
    stripInstructionResidue(cleanIdea ?? ''),
    finishedEssenceBrief(essence),
    ...userTurns,
  ];
  return sources.flatMap(s => chunkText(s)).filter(c => !isCanonicalStatedToken(c));
}

/** A platform / price / CTA the client named — a component, never framing. */
function isCanonicalStatedToken(raw: string): boolean {
  const lower = normalizeComponent(raw).toLowerCase();
  if (!lower) return false;
  if (PLATFORM_PATTERNS.some(p => p.name.toLowerCase() === lower)) return true;
  if (new RegExp(`^${PRICE_RE.source}$`, 'i').test(lower)) return true;
  if (new RegExp(`^${PCT_OFF_RE.source}$`, 'i').test(lower)) return true;
  return CTA_PATTERNS.some(re => {
    const m = lower.match(new RegExp(re.source, 'i'));
    return !!m && m[0].trim().toLowerCase() === lower;
  });
}

/** Thrown by createProject when an item could not be placed, AFTER the failed row is
 *  written (mirrors PlanningFailedError so the route answers 422 in plain words). */
export class ComponentsNotPlacedError extends Error {
  readonly code = COMPONENTS_NOT_PLACED_CODE;
  readonly projectId: string;
  readonly clientMessage: string;
  readonly missing: string[];
  /** THE QUESTION THE CHAT NOW HOLDS (owner, 23 Nov): the repair ladder spent its one
   *  retry, so the client is asked what to do instead of being handed a sentence. */
  readonly chat: { turns: VideoChatTurn[]; awaitingAnswer: boolean; question?: unknown } | null;
  constructor(
    projectId: string,
    failure: ComponentsFailure,
    chat: { turns: VideoChatTurn[]; awaitingAnswer: boolean; question?: unknown } | null = null,
  ) {
    super(failure.message);
    this.name = 'ComponentsNotPlacedError';
    this.projectId = projectId;
    this.clientMessage = chat?.turns?.length ? String(chat.turns[chat.turns.length - 1].content) : failure.message;
    this.missing = failure.missing;
    this.chat = chat;
  }
}

/** Thrown by createProject when the FREE pre-flight refused the request, AFTER the
 *  failed row is written. Nothing was bought: no planner call, no image, no audio,
 *  no Veo — and no receipt is written on the Faceless route, so the client's weekly
 *  quota is untouched. Mirrors PlanningFailedError so the route answers 422 with
 *  the pre-flight's own words. */
export class CostPreflightFailedError extends Error {
  readonly code = COST_PREFLIGHT_FAILED_CODE;
  readonly projectId: string;
  readonly clientMessage: string;
  readonly check: string | undefined;
  /** THE TURN THE CHAT NOW HOLDS (owner, 23 Nov): the issue, "this video wasn't made",
   *  and the ONE question with its real options — so the refusal speaks in the video's
   *  chat instead of ending at a sentence. Absent only if the chat could not be built. */
  readonly chat: { turns: VideoChatTurn[]; awaitingAnswer: boolean; question?: unknown } | null;
  constructor(
    projectId: string,
    preflight: CostPreflightResult,
    chat: { turns: VideoChatTurn[]; awaitingAnswer: boolean; question?: unknown } | null = null,
  ) {
    super(preflight.reason || 'This video could not be made on this machine.');
    this.name = 'CostPreflightFailedError';
    this.projectId = projectId;
    this.check = preflight.check;
    this.chat = chat;
    // The chat turn is the client-facing message now; the sentence stays for the log.
    const asked = chat?.turns?.length ? String(chat.turns[chat.turns.length - 1].content) : '';
    this.clientMessage = asked || `${preflight.reason || 'This video could not be made on this machine.'} No video was made.`;
  }
}

/** The ONE decision that says whether a row starts a render. Pure, so the fixture can
 *  assert the gate without a database: a planning failure outranks a components
 *  failure, and either one writes the row as failed and starts NO render. */
export function resolveProjectCreationOutcome(input: {
  planningFailure: { code: string; message: string; detail: string } | null;
  componentsFailure: ComponentsFailure | null;
  missingComponents: string[];
}): {
  status: 'failed' | 'generating';
  startRender: boolean;
  failure: { code: string; message: string; detail: string } | null;
  componentsVerified: boolean;
  componentsMissing: string[];
} {
  const missingComponents = (input.missingComponents ?? []).slice();
  const failure = input.planningFailure ?? input.componentsFailure ?? null;
  return {
    status: failure ? 'failed' : 'generating',
    startRender: !failure,
    failure,
    componentsVerified: missingComponents.length === 0,
    componentsMissing: missingComponents,
  };
}
/** COMPONENTS INVENTORY section injected into the planner prompt. */
export function buildPlannerComponentsSection(inventory: string[], voice?: 'female' | 'male' | 'none'): string {
  if (!inventory.length) return '';
  const list = inventory.map((c, i) => `${i + 1}. "${c}"`).join('\n');
  const narrationRule = voice === 'none'
    ? ' There is NO voiceover (silent video), so every component MUST appear in a scene\'s visualPrompt — the narration field will NOT be spoken.'
    : ' F4 HARD RULE (owner launch-gate): every component MUST be SPOKEN — the viewer must HEAR it, so place the exact finished wording inside at least one scene\'s narration (the voiceover). NEVER put component/benefit/claim text into a visualPrompt — visualPrompts describe IMAGERY ONLY (no bullets, no painted lists, no claim captions in the stills).';
  return `\n\nCOMPONENTS INVENTORY (mandatory): these are the specific components the client/owner relayed in the conversation.${narrationRule} Distribute them across the scenes so the WHOLE video together includes ALL of them, and make sure the FINAL/CTA scene carries the relayed call-to-action wording (if the client gave one). Never invent or substitute components that contradict the brief — use exactly what the client said. OWNER-OCT-8: these items are ALREADY FINISHED client-facing copy — never quote the user's raw typed brief, never echo chat-tone filler ("Yes Make sure it's cohesive...", "Use a energetic mood across every scene..."), and never render any item as on-screen text; weave each one naturally into a scene's polished narration or visual concept. The full conversation was also read to build this list — do not drop any item.\n${list}\n\nASSIGNMENT CHECKLIST (mandatory — this is checked BEFORE anything renders): for EVERY numbered item above, state where it landed by returning an ADDITIONAL top-level key \"componentAssignments\": [{\"component\": \"<the item text, copied exactly as listed>\", \"scene\": <the sceneNumber that carries it>}]. Every item must appear in that list exactly once and the scene you name must genuinely contain it (in its narration for a voiced video, in its visualPrompt for a silent one). This key is ADDITIONAL to the JSON object you already return — every other key keeps its exact current shape. An item you cannot place must still be listed with the closest scene that carries it; never invent a scene number that does not exist.\n`;
}
/** HARD TIME BUDGET section injected into the planner prompt. */
export function buildPlannerTimeBudgetSection(duration: number, sceneCount: number): string {
  const sceneSum = dissolveCompensatedSceneSum(duration, sceneCount);
  const perScene = (sceneSum / Math.max(1, sceneCount)).toFixed(1);
  const overlapMs = Math.round(DISSOLVE_OVERLAP_SECONDS * 1000);
  return `\n\nHARD TIME BUDGET (mandatory): the ENTIRE video must complete start-to-finish inside EXACTLY ${duration} seconds — hook in the first ~25%, what the video is about in the middle ~50%, and the CTA in the final ~25%. Scene durations are DISSOLVE-COMPENSATED: every seam blends with a ${overlapMs}ms xfade that overlaps adjacent scenes, so all scene durations YOU return MUST sum to EXACTLY ${sceneSum.toFixed(1)}s (≈ ${perScene}s per scene) — the DELIVERED file then lands at EXACTLY ${duration}s. Do not plan scenes whose total deviates from ${sceneSum.toFixed(1)}s.`;
}
/** One-shot auto-correct feedback appended to the planner prompt when the first
 *  plan missed components and/or story-arc stages (cheap GPT 5.2 decision-only). */
/** Assemble the full planner request (brief + shape + arc + components + time
 *  budget + uniqueness). Factored out so the ONE re-plan pass reuses the exact
 *  same prompt with corrective feedback appended. */
export function buildPlannerRequest(params: {
  cleanIdea: string; duration: number; sceneCount: number; perScene: number;
  constrain: string; toneHint: string; moodHint: string; srcHint: string;
  componentsSection: string; styleSection?: string; timeBudgetSection: string; actionSection: string; avatarSection: string;
  dictation?: string;
  /** THE WHOLE CONVERSATION FOR THIS VIDEO (owner, 23 Nov): her brief, every earlier
   *  turn, the question we asked and her answer. Context the plan must obey — never
   *  text to speak. Empty for a first launch, so that prompt is unchanged. */
  conversationSection?: string;
  /** THE CAST SECTION (owner, Nov 30): the mandatory instruction that the plan names
   *  one or two people plus the room, and which scene's picture defines them. */
  castSection?: string;
  /** ONE FRAME PER SCENE (owner, Nov 30): a scene describes ONE moment. Multi-beat
   *  prompts are exactly what the image model drew as a storyboard collage. */
  frameSection?: string;
}): string {
  // CONTENT HYGIENE (owner Sep 28): narration is FINISHED COPY ONLY and
  // visualPrompts are IMAGERY ONLY. Shared by the Scene + Faceless planner so
  // both shapes carry the same anti-plan-speak directive.
  const finishedCopySection = '\n\nFINISHED COPY ONLY (mandatory): every narration value is the EXACT voiceover copy the viewer hears \u2014 polished, natural, customer-facing final copy. It must NEVER read like a plan or production note: no "Opening \u2014", no "Getting started:", no "Now it comes together", no "The payoff:", no "Call to action:", no "we\'ll walk you through", no "in this video", no "Scene N of M", no step-by-step recitals, no stage directions, no labels describing the video\'s own structure (hook/about/payoff/CTA), and never a transcript of the brief or conversation. Write the way a creator talks to an audience about the subject. Every narration value must be SHORT \u2014 at most ~15 words / ~120 characters, because each reads aloud in a ~6-second scene; never a multi-sentence paragraph. Every visualPrompt must describe IMAGERY ONLY \u2014 never ask the image model to render readable sentences, captions, plan text, or the prompt itself as on-screen text.' + buildTransformationPlannerRule();
  const { cleanIdea, duration, sceneCount, perScene, constrain, toneHint, moodHint, srcHint, componentsSection, styleSection = '', timeBudgetSection, actionSection, avatarSection, dictation = '', conversationSection = '', castSection = '', frameSection = '' } = params;
  return `Create a JSON scene script using ONLY this clean creative brief: ${cleanIdea}. Do not narrate consultant dialogue, planning notes, questions, UI instructions, or chat history.${finishedCopySection} The final video is ${duration} seconds long, planned as exactly ${sceneCount} short scenes of about ${perScene} seconds each (the whole scenes array must sum to EXACTLY ${dissolveCompensatedSceneSum(duration, sceneCount).toFixed(1)}s — the ${Math.round(DISSOLVE_OVERLAP_SECONDS*1000)}ms xfades at each seam overlap adjacent scenes, so the DELIVERED file lands at exactly ${duration}s).${constrain}${toneHint}${moodHint}${srcHint}${conversationSection}${castSection}${frameSection}\n\nSTORY ARC REQUIREMENT (mandatory)\n: because this is a longer video, the scenes MUST form a coherent multi-scene progression with ONE continuous subject (never random unrelated clips). Structure it as: the first ~25% establishes the hook/subject, the middle ~50% develops the subject and shows the transformation or key benefit, and the final ~25% delivers the payoff and a clear call-to-action. Each scene must ADVANCE the story from the previous one — do NOT repeat the opening scene multiple times. Keep the same subject, setting, and visual identity across every scene so the video feels continuous.${componentsSection}${styleSection}${timeBudgetSection}${actionSection}${avatarSection}\n\nUNIQUENESS REQUIREMENT (mandatory): every scene's visualPrompt must describe a DIFFERENT moment, action, camera angle, or stage of the story that moves it forward — a unique scene-specific visual. It is NOT acceptable to give multiple scenes the same visual with only a change of "variant"/"angle"/"color"; if scenes 1-3 look the same, you have failed. Each of the ${sceneCount} visualPrompt and narration values must be distinct from the others.${dictation}`;
}
/** A refusal from the plan-then-render split (owner, Dec 11). It names its cause and
 *  carries the sentence the client reads — never a sentence about money. */
export class PlanApprovalError extends Error {
  code: 'PROJECT_NOT_FOUND' | 'PLAN_NOT_APPROVED' | 'PLAN_CHANGED' | 'PLAN_ALREADY_RENDERING';
  clientMessage: string;
  constructor(code: PlanApprovalError['code'], clientMessage: string) {
    super(`${code}: ${clientMessage}`);
    this.name = 'PlanApprovalError';
    this.code = code;
    this.clientMessage = clientMessage;
  }
}
export class SceneVideoPipelineService {
  async createProject(input: VideoProjectInput): Promise<string> {
    // SCENE-BASED IS PARKED (owner Nov 9). The Studio box is hidden from client
    // accounts, but hiding is not closing: this is the ONE place every video
    // project is created, so the refusal is enforced here — before the planner,
    // before a single image, motion second or frame of audio is bought. Faceless
    // is unaffected, and owner accounts are unaffected. A request that omits
    // `mode` renders as Scene, so an omitted mode is refused too, not defaulted
    // into a paid Scene render.
    const mode: 'faceless' | 'scene' = resolveProjectMode(input.mode);
    // Only a Scene request is checked, so a Faceless render never pays for this
    // lookup. The decision itself is the pure rule in sceneAccess.
    const sceneAllowed = mode === 'scene' ? await isSceneAllowedForUser(input.userId) : true;
    if (sceneParkedForRequest(mode, sceneAllowed)) {
      throw new SceneUnavailableError();
    }
    trace(`project_create_start user=${input.userId}`);
    const projectId = uuidv4();
    // The consultant UI may send its transcript as `idea`; isolate the actual creative
    // brief before it reaches the planner or fallback arc.
    // HER OBVIOUS TYPOS ARE CORRECTED BEFORE ANYTHING READS THE BRIEF (owner decision,
    // Dec 11 — roadmap 108): one deterministic dictionary pass over her own words, so the
    // corrected words are the words previewed, spoken and captioned. Never a rewrite, and
    // never her site or brand name.
    const briefTypoPass = correctClientTypos(normalizeVideoIdea(input.idea));
    const cleanIdea = briefTypoPass.text;
    // ── A REFUSAL IS A CONVERSATION (owner, 23 Nov) ────────────────────────────────
    // "if the preflight check didn't clear, then the AI should go back in the video chat
    //  and state what the issue with the video is ... and ask the client how it wants it
    //  to be fixed, what the client responds in the AI chat needs to be carried through to
    //  the video with what was previously given as well"
    // The refused attempt stored its chat on the failed row (our one question included).
    // This attempt loads it, puts the WHOLE conversation together — her brief, every
    // earlier turn, our question, her answer — and applies the unambiguous parts of her
    // answer BEFORE the next pre-flight runs, so the answer changes the video instead of
    // riding along beside it.
    const priorChat = await this.loadPriorChat(input);
    const chat = assembleVideoChat({
      prior: priorChat?.turns,
      incoming: input.conversation,
      answer: input.answer,
      brief: priorChat ? cleanIdea : undefined,
    });
    if (priorChat?.selections) {
      // Her original selections still stand unless this request or her answer changes them.
      if (input.durationTarget === undefined && priorChat.selections.duration) input.durationTarget = priorChat.selections.duration;
      if (!input.voiceId && isCatalogueVoice(priorChat.selections.voiceId)) input.voiceId = priorChat.selections.voiceId;
      if (!input.tone && priorChat.selections.tone) input.tone = priorChat.selections.tone as VideoProjectInput['tone'];
      if (!input.mood && priorChat.selections.mood) input.mood = priorChat.selections.mood;
      if (!(input.sourceImages || []).length && (priorChat.selections.sourceImages || []).length) {
        input.sourceImages = priorChat.selections.sourceImages!.slice();
      }
    }
    if (chat.answer) {
      const answered = applyAnswerToSelections(chat.answer, {
        duration: input.durationTarget,
        voice: input.voice,
        voiceId: input.voiceId,
        tone: input.tone,
        mood: input.mood,
        sourceImages: input.sourceImages,
      });
      if (answered.applied.length) {
        if (answered.selections.duration !== undefined) input.durationTarget = answered.selections.duration;
        if (isCatalogueVoice(answered.selections.voiceId)) input.voiceId = answered.selections.voiceId;
        if (answered.selections.tone) input.tone = answered.selections.tone as VideoProjectInput['tone'];
        input.sourceImages = answered.selections.sourceImages;
        trace(`chat_answer_applied project=${projectId} applied=[${answered.applied.join(',')}] answer="${chat.answer.slice(0, 80)}"`);
      }
    }
    if (priorChat || chat.answered) {
      // The extraction layers (inventory, imagery, style) read the conversation too, so
      // the question and her answer reach them exactly as her own turns always have.
      input.conversation = chat.turns.filter((t) => t.kind !== 'brief').map((t) => ({ role: t.role, content: t.content }));
      trace(`video_chat project=${projectId} turns=${chat.turns.length} answered=${chat.answered} question=${chat.question ? 'asked' : 'none'}`);
    }
    // THE SAME PASS OVER HER CHAT TURNS: her copy reaches the planner and the caption
    // path from the conversation as well as the brief, so a typo corrected in one and
    // left in the other would ship a video that says both spellings. Our own turns are
    // never touched — they are not her words.
    const conversationTypoPass = correctClientTyposInTurns(input.conversation);
    input.conversation = conversationTypoPass.turns;
    const typoFixes = dedupeTypoFixes([...briefTypoPass.fixes, ...conversationTypoPass.fixes]);
    if (typoFixes.length) {
      trace(`typo_fixed project=${projectId} count=${typoFixes.length} fixes=[${typoFixes.map(f => `${f.from} -> ${f.to}`).join(' | ')}] — the corrected words are the words previewed, spoken and captioned`);
    }
    const chatSelections: VideoSelections = {
      duration: input.durationTarget,
      voice: input.voice,
      voiceId: input.voiceId,
      tone: input.tone,
      mood: input.mood,
      sourceImages: input.sourceImages,
    };
    // THE PLANNER READS THE WHOLE CONVERSATION (owner, 23 Nov — roadmap 68): her brief,
    // every earlier turn, our question and her answer, plus the selections that still
    // stand. Empty for a launch with nothing said, so that prompt is unchanged.
    const plannerChatSection = buildPlannerConversationSection(chat.turns, chatSelections, { answered: chat.answered });
    // COST PRE-FLIGHT (owner, 23 Nov) — NOTHING IS BOUGHT UNTIL THE VIDEO IS PROVABLY
    // PRODUCIBLE. Every check is free, and all of them run BEFORE the planner's first
    // paid call, so a request that could never come out as a video fails here with its
    // own reason instead of after a planner call, a still or a Veo window was bought.
    // What needs a PLAN to decide (component placement) still runs after the planner,
    // but it is no longer the first thing that can refuse.
    clearPaidFailure(projectId); // a new run starts with a clean spend ledger
    const preflight = await runCostPreflight({
      projectId,
      mode,
      durationTarget: input.durationTarget,
      voice: input.voice,
      tone: input.tone,
      sourceImages: input.sourceImages,
      // The SAME counter enforcement reads — read only, never a write.
      quotaRemaining: () => usageService.getDailyRemaining(input.userId, mode === 'faceless' ? 'faceless' : 'customize_video'),
    });
    if (!preflight.ok) {
      trace(`cost_preflight_failed project=${projectId} check=${preflight.check} reason=${preflight.reason} spent=0`);
      // A REFUSAL IS A TURN IN THE CHAT (owner, 23 Nov): the issue in plain words, "this
      // video wasn't made", and ONE question with the real options — or, for what she
      // cannot resolve (our machine, our credential), the reason and no question. No
      // sentence about money, ever: she pays one monthly subscription.
      const refusal = buildRefusalAsk({
        check: preflight.check,
        reason: preflight.reason,
        photoName: preflight.check === 'photo' && (input.sourceImages || [])[0] ? photoFileName(String((input.sourceImages || [])[0])) : undefined,
      });
      const chatTurns: VideoChatTurn[] = [...chat.turns, refusal.turn];
      await this.recordPreflightFailure(projectId, input, mode, preflight, chatTurns, chatSelections, refusal.ask.resolvable);
      throw new CostPreflightFailedError(projectId, preflight, {
        turns: chatTurns,
        awaitingAnswer: refusal.ask.resolvable,
        question: refusal.ask,
      });
    }
    trace(`cost_preflight_ok project=${projectId} mode=${mode} spent=0`);
    // A REPAIRED PHOTO IS THE PHOTO THE RENDER USES (owner, 23 Nov — repair before
    // refusal). The pre-flight re-signs a stale upload link and probes the fresh one;
    // if that pass merely passed the check, the render would still fetch the expired
    // URL and drop her photo. So the fresh URL replaces the stored one here, before
    // anything downstream reads it, and the repair is recorded so the client is told.
    const photoRepairs = preflight.photoRepairs ?? [];
    if (preflight.sourceImages?.length) {
      input.sourceImages = preflight.sourceImages;
      trace(`photo_url_refreshed project=${projectId} count=${photoRepairs.length}`);
    }
    // Planning-layer inventory (owner directives, Sep 8): every concrete component
    // the client relayed — explicit `components`, the clean brief, and the USER
    // turns of the consultant conversation — is extracted deterministically and
    // fed to the planner as a COMPONENTS INVENTORY (never invent components).
    const inventory = buildComponentInventory({ components: input.components, cleanBrief: cleanIdea, conversation: input.conversation });
    // STYLE GUIDANCE (owner Nov 5 — defect 1): the client's INSTRUCTIONS ("make it look
    // premium", "more energy") are routed to the planner as DIRECTION, not turned into
    // components. They used to become inventory items that were then painted verbatim
    // onto scene 1's visualPrompt.
    const styleGuidance = buildStyleGuidance({ components: input.components, cleanBrief: cleanIdea, conversation: input.conversation });
    // USER-REQUESTED ELEMENTS (task 08041dff — owner ADJUST #2 Oct 19): dictated
    // openings, on-screen bullets, the end-flash domain and a brief-given mood are
    // extracted DETERMINISTICALLY from the client's OWN text (brief + conversation
    // user turns) BEFORE any instruction-residue stripping, so they survive the
    // transformation -> planner -> overlay chain. Never invents: absent asks -> {}.
    const requested = extractRequestedVisuals(cleanIdea + ' ' + userConversationText(input.conversation));
    // THE CLIENT'S OWN SITE AND NAME (owner, Dec 11): when a client says "go to
    // <their site>" the video must SAY it and their business name must flash on
    // screen. Their domain (and the business name inside it) is extracted here
    // from their own words only, and handed to the defect-2 splice pass as
    // MUST-KEEP so no clean-up pass can ever strip it back out of narration.
    const clientIdentity = extractClientIdentity(
      [cleanIdea, userConversationText(input.conversation), ...(Array.isArray(input.components) ? input.components : [])]
        .filter(Boolean)
        .join(' '),
    );
    // CLIENT-STATED IMAGERY (owner Nov 9 — "it just ignores the background, even
    // though in the chat it acknowledged it"): what she said she wants to SEE is
    // the image instruction. Extracted deterministically here and carried into the
    // visualPrompt that reaches the image model (see applyRequestedImagery below).
    // AN AGREED BACKGROUND IS A STATED ONE (owner Nov 9, rule 1). The consultant
    // offers a default in chat and the client says "yes" — that acceptance lives
    // only in an assistant turn, so the user-only scans above never saw it and
    // the planner invented the background again. Merged into the SAME imagery
    // list, so it reaches the image prompt through applyRequestedImagery after
    // the F4 strip exactly as a typed description does. What she typed wins.
    const agreedImagery = extractAgreedSuggestionImagery(input.conversation);
    const requestedImagery = mergeRequestedImagery(
      extractRequestedImagery(cleanIdea + ' ' + userConversationText(input.conversation)),
      agreedImagery,
    );
    // An image is carried in its OWN planner section; listing it as a spoken
    // component too would re-route it to the voiceover (the F4 spoken rule).
    const inventoryForPlanner = inventory.filter((c) => !isRequestedImageryItem(c, requestedImagery));
    // Clamp to the 3-min cap (defense in depth — the route also rejects > MAX).
    const rawDuration = input.durationTarget && Number.isFinite(input.durationTarget) ? input.durationTarget : 30;
    const duration = clamp(Math.round(rawDuration), 1, MAX_SCENE_DURATION);
    // Duration-scaled Sora call budget (owner Sep 14): EXACTLY ONE 16s Sora call per
    // video at EVERY length — soraCallBudget(duration) === 1. The ONE take spans all
    // elected motion scenes' IMPORTANT-SECONDS windows (3 × ~5s = 15s ≤ 16) via the
    // span plan. Sora is ONLY used where GPT explicitly elects motion; everything
    // else renders as gpt-image-2 stills animated with slow FFmpeg Ken Burns.
    // Worst-case Sora spend ≈ $1.60/video — far inside the $50 subscription.
    const budget = soraCallBudget(duration);
    let generatedScript = input.script;
    // The planner's own per-item assignment map (defect 2b — the primary verdict
    // on whether a relayed item is really in the plan).
    let componentAssignments: ComponentAssignments = {};
    // PLANNER OUTCOME (owner Nov 2): the scene list's provenance is recorded on the
    // project. Before this, a template-arc plan was indistinguishable from a model
    // plan on the row, so a generic video shipped looking planned.
    let plannerOutcome: PlannerOutcome = suppliedScriptPlannerOutcome();
    let plannerDetail = '';
    let plannerAttempts = 0;
    let replanDiscarded = false;
    // THE LOOK THIS VIDEO RENDERS (owner decision, Dec 21 — BUILD the graphic look):
    // her own style, else the look the chat OFFERED and she delegated back to us
    // ("You pick…"), else the default clean tech UI + abstract gradient. Faceless
    // renders the graphic look — no person, no room, no cast. Scene mode keeps its look.
    const facelessLook: PlannedLook | null = mode === 'faceless'
      ? resolvePlannedLook({ style: input.style, conversation: input.conversation })
      : null;
    if (facelessLook) {
      trace(`look_resolved project=${projectId} family=${facelessLook.family} source=${facelessLook.source} text="${facelessLook.text.slice(0, 80)}"`);
    }
    if (!generatedScript) {
      trace(`gpt52_script_start project=${projectId}`);
      try {
        const toneHint = input.tone && input.tone !== 'auto' ? ` Use a ${input.tone} narration tone.` : '';
        const moodHint = input.mood ? ` Overall mood: ${input.mood} — apply it to the visual tone AND the narration of every scene.` : '';
        // Scale the number of scenes with the duration: ~1 short scene per 6s so every
        // scene stays a renderable single shot (a lone Sora clip cannot produce ~100s).
        const sceneCount = targetSceneCount(duration);
        const perScene = Math.max(1, Math.round(duration / sceneCount));
        const srcHint = sourceScriptHint(input.sourceImages?.[0]);
        const maxNarrationWords = Math.max(14, Math.round(perScene * 2.75));
        const importantBlock = Math.min(16, duration);
        const heroComponentHint = mode !== 'faceless' && inventory.length > 0
          ? ` soraContent[0]'s prompt MUST center the single most-important relayed component — "${inventory[0]}" — as the hero moment / key benefit / payoff of this video.`
          : '';
        // Hybrid Scene director (owner-locked; Sep 14): GPT 5.2 plans the WHOLE video
        // up front — which scenes' IMPORTANT-SECONDS beats need motion (ONE 16s Sora
        // call per video at EVERY length — soraCallBudget = 1), and the full scene
        // list/order/timings. Everything else renders as gpt-image-2 stills animated
        // with slow FFmpeg Ken Burns (mirroring Faceless). Sora is called EXACTLY
        // ONCE per video — never fragmented, never more than the 1-call budget.
        const hybridDirective = ` The final video is a HYBRID: Sora motion ONLY where you genuinely elect it — a duration-scaled budget of AT MOST ${budget} Sora call(s), each a ${importantBlock}s single take (continuous, no cuts, no scene changes). ALL other scenes are "gpt-image" stills (animated with slow Ken Burns pan/zoom). Return a JSON object with EXACTLY: a "avatarLook" string — the EXACT shared description of the avatar, included ONLY when any scene has a TALKING avatar (one consistent person/look, reused VERBATIM by every avatar scene); omit it entirely when there is no talking avatar —, a "soraContent" ARRAY of exactly ${budget} objects, each { duration: ${importantBlock}, prompt: ONE consolidated detailed prompt for that specific ${importantBlock}s block } — you decide WHICH ${importantBlock}s blocks are the motion-worthy beats (e.g. hero open, mid transformation, payoff/CTA) and list them in video order${heroComponentHint}, and
 a "scenes" array of exactly ${sceneCount} objects each { sceneNumber, duration (sum exactly ${dissolveCompensatedSceneSum(duration, sceneCount).toFixed(1)} — ${Math.round(DISSOLVE_OVERLAP_SECONDS*1000)}ms xfades overlap at every seam, so the DELIVERED file lands at exactly ${duration}s), type: "sora" | "gpt-image" (at most ${budget} type "sora" scenes — you decide how many genuinely need motion, each pairs in order with soraContent[i]; the rest are "gpt-image"), visualPrompt, narration (one complete natural sentence ≤ ${maxNarrationWords} words), narrationRole: "avatar-dialogue" only for scenes whose visual shows a TALKING avatar SPEAKING to camera (lips moving) — narration written as that avatar's own first-person spoken words — else "narrator" (static avatar or no avatar keeps voiceover; never both in one scene) }. Do NOT narrate consultant dialogue, planning notes, questions, UI instructions, or chat history. High quality, coherent single subject, distinct visuals per scene, story arc: hook → important sora beat(s) → payoff/CTA.
FEW-SHOT EXAMPLE (shape to return EXACTLY — do not copy the topic, only the structure): for a 60-second video with a 2-call budget this is the required JSON:
{"avatarLook": "the same friendly female AI host with teal hair and a studio desk, appears in every avatar scene", "soraContent": [{"duration": 16, "prompt": "One continuous ~16s cinematic take of the hero moment showing the product's key benefit in action, no cuts, fluid motion."}, {"duration": 16, "prompt": "One continuous ~16s cinematic take of the payoff: the final result in motion, closing on the call to action, no cuts."}], "scenes": [{"sceneNumber": 1, "duration": 8, "type": "gpt-image", "visualPrompt": "Close-up on the app home screen, finger tapping the upload button, hook intro", "narration": "Watch how this saves your time from day one.", "narrationRole": "narrator"}, {"sceneNumber": 2, "duration": 6, "type": "sora", "visualPrompt": "One continuous take: the host demonstrates the step live on camera, same teal-haired host from the other avatar scenes, talking directly to the audience while the app UI follows her taps", "narration": "I'm going to show you the exact steps I use — tap here, drop in your photo, and watch it do the work.", "narrationRole": "avatar-dialogue"}, {"sceneNumber": 3, "duration": 7, "type": "gpt-image", "visualPrompt": "Screen recording of the process step being performed: file upload, progress bar filling", "narration": "Step one is the upload — two seconds, and it's already processing.", "narrationRole": "narrator"}, {"sceneNumber": 4, "duration": 7, "type": "gpt-image", "visualPrompt": "Before/after split showing the transformation result side by side", "narration": "Here's the result before and after — unmistakable.", "narrationRole": "narrator"}, {"sceneNumber": 5, "duration": 6, "type": "sora", "visualPrompt": "One continuous take: the final result in motion, then the host (same teal-haired host) closes facing the camera", "narration": "That's the payoff you get in minutes — follow for more.", "narrationRole": "avatar-dialogue"}, {"sceneNumber": 6, "duration": 10, "type": "gpt-image", "visualPrompt": "The sign-up screen with the call-to-action button highlighted", "narration": "Ready to take the next step? Sign up and get started today.", "narrationRole": "narrator"}]}
Your response must be ONLY that JSON object (no markdown fences, no commentary).`;
        const sceneSumLock = dissolveCompensatedSceneSum(duration, sceneCount);
        const legacyConstrain = mode === 'faceless'
          ? ` Return a JSON object with a "scenes" array of ${sceneCount} objects, each with sceneNumber, duration (seconds: the whole scenes array must sum to EXACTLY ${sceneSumLock.toFixed(1)}s — about ${perScene}s each — because ${Math.round(DISSOLVE_OVERLAP_SECONDS*1000)}ms xfades overlap at every seam and the DELIVERED file must land at exactly ${duration}s), visualType ("motion" or "still"), narration, and visualPrompt.`
          : hybridDirective;
        const componentsSection = buildPlannerComponentsSection(inventoryForPlanner, input.voice)
          + buildPlannerImagerySection(requestedImagery)
          + (styleGuidance.length
            ? `\n\nSTYLE DIRECTION (mandatory, from the client's own words): these are INSTRUCTIONS about how the video should feel, sound and be paced — apply them to the tone, pacing and visual language of EVERY scene. They are NOT content: never put this wording in a narration, never ask for it as on-screen text, never describe it as a thing to look at.\n${styleGuidance.map((c, i) => `${i + 1}. "${c}"`).join('\n')}\n`
            : '');
        const timeBudgetSection = buildPlannerTimeBudgetSection(duration, sceneCount);
        const actionSection = buildPlannerActionSection();
        const avatarSection = buildPlannerAvatarSection();
        // CREATIVE TRANSFORMATION (owner Sep 28): the planner ingests the brief as
        // its creative subject. When the brief is INTERNAL-sounding (recruiting
        // testers / list-structure / CTA labels / meta talk) OR the degenerate-
        // output guard fired (raw brief echoed verbatim — task 316d1a2f), feed
        // the planner the FINISHED compact subject — never the raw fragment.
        // Clean briefs have any trailing instruction residue ('CTA- Get …', mood
        // hints) stripped so it can never be quoted into a scene.
        const plannerEssence = extractCreativeEssence(cleanIdea);
        const plannerBrief = (plannerEssence.internal || plannerEssence.degenerateFallback)
          ? finishedEssenceBrief(plannerEssence)
          : stripInstructionResidue(cleanIdea);
        const request = buildPlannerRequest({ cleanIdea: plannerBrief, duration, sceneCount, perScene, constrain: legacyConstrain, toneHint, moodHint, srcHint, componentsSection, timeBudgetSection, actionSection, avatarSection, dictation: buildDictationSection(requested, sceneCount), conversationSection: plannerChatSection, styleSection: facelessLook ? buildPlannerLookSection(facelessLook) : '', castSection: buildPlannerCastSection(facelessLook), frameSection: buildPlannerSingleFrameSection() });
        // FIRST DOOR + SECOND DOOR. The planning call shares one model with the
        // router, whose system prompt asks for a classification object. Production
        // evidence (2026-10-11 a02014a3) shows the model answering with
        // {"classification":"ai_assistant","prompt":"Generate a single JSON scene script…"}
        // — no scenes — which used to fall through to the template arc with nothing
        // but `generated=false` in the logs. runPlanningAttempts asks once more with
        // the contract restated (decision-only: no image, no narration, no motion).
        const planning = await runPlanningAttempts({
          sceneCount,
          // THE PLANNER IS A PAID CALL: every attempt goes through the one gate, so a
          // second attempt can never be bought after the first one failed.
          call: (attempt, instruction) => paidCall({ projectId, kind: 'planner' }, () => aiRouter.route({ userId: input.userId, request: request + instruction, mode: 'generate', purpose: 'planner' })),
          trace: (message) => trace(`${message} project=${projectId}`),
        });
        plannerAttempts = planning.attempts;
        plannerDetail = planning.detail;
        generatedScript = planning.payload ?? undefined;
        componentAssignments = componentAssignmentsFromPlan(generatedScript);
        if (Object.keys(componentAssignments).length) {
          trace(`component_assignments project=${projectId} items=${Object.keys(componentAssignments).length} scenes=[${Object.values(componentAssignments).join(',')}]`);
        }
        // Planning-layer QC (deterministic, NO paid renders): every relayed component
        // must appear somewhere in the plan and the arc must cover hook → about → CTA.
        // If the first plan misses any of it, run ONE auto-correct re-plan pass that
        // emphasizes exactly what failed (cheap GPT 5.2 decision-only call, not a
        // media render, so this respects the paid-render QA policy).
        const firstPlan = parseScenePlan(generatedScript || {}, cleanIdea, duration, mode);
        const firstQc = runPlanQC(firstPlan, inventory, componentAssignments);
        // CONTENT DIRECTION QC (owner Sep 9): avatar-dialogue scenes whose narration
        // reads as a third-person narrator violate the avatar-voice rule (v3 — only a
        // TALKING avatar suppresses narration, and that scene's ONLY voice is the
        // avatar's own first-person words); abstract narrations violate ACTIONS-NOT-
        // THOUGHTS. Role violations TRIGGER the one replan; abstract-narration misses
        // ride along in the feedback whenever a replan is already needed.
        const firstRoles = resolveNarrationRoles(firstPlan);
        const avatarRoleViolations = firstRoles
          .filter(s => s.narrationRole === 'avatar-dialogue' && !looksLikeFirstPersonDialogue(s.narration))
          .map(s => s.sceneNumber);
        const firstNarrationAbstract = verifyActionDirection(firstRoles).narrationAbstract;
        const needsReplan = firstQc.missingComponents.length > 0 || !firstQc.arcFlags.hook || !firstQc.arcFlags.about || !firstQc.arcFlags.cta || avatarRoleViolations.length > 0;
        if (needsReplan) {
          trace(`gpt52_replan_start project=${projectId} missing=[${firstQc.missingComponents.join(' | ')}] arc=${JSON.stringify(firstQc.arcFlags)} avatarRoles=[${avatarRoleViolations.join(',')}]`);
          const replan = await paidCall({ projectId, kind: 'planner' }, () => aiRouter.route({ userId: input.userId, request: request + buildReplanFeedback(firstQc.missingComponents, firstQc.arcFlags, { avatarRoleViolations, narrationAbstract: firstNarrationAbstract }), mode: 'generate', purpose: 'planner' }));
          // A FAILED REPLAN MUST NOT DESTROY A USABLE FIRST PLAN (production evidence
          // 2026-10-11: the replan answered with a router decision, `generated=false`,
          // and the good first plan was overwritten with undefined → template arc).
          const replanPayload = planPayloadFromDecision(replan);
          if (replanPayload) {
            generatedScript = replanPayload;
            trace(`gpt52_replan_end project=${projectId} replanned=true scenes=${usableSceneCount(replanPayload)}`);
          } else {
            replanDiscarded = true;
            trace(`gpt52_replan_discarded project=${projectId} keeping=first-plan got=${describeNonPlanResponse(replan)}`);
          }
        }
      } catch (error: any) {
        // A FAILED PLANNER ENDS THE SPENDING FOR THIS VIDEO (item 2). Recorded here so
        // the replan / component-repair calls below can never be bought.
        notePaidFailure(projectId, 'planner', error?.message || String(error));
        plannerDetail = error instanceof PaidCallBlockedError
          ? `planner call skipped — ${error.reason}`
          : `planner call failed: ${error?.message || error}`;
        trace(`gpt52_script_failed project=${projectId} error=${error.message}`);
      }
      plannerOutcome = classifyPlannerOutcome({
        payload: generatedScript,
        attempts: plannerAttempts,
        detail: plannerDetail,
        sceneCount: targetSceneCount(duration),
        replanDiscarded,
      });
      trace(`gpt52_script_end project=${projectId} generated=${!!generatedScript} source=${plannerOutcome.source} reason=${plannerOutcome.reason ?? 'none'} plannerScenes=${plannerOutcome.plannerScenes}/${targetSceneCount(duration)}${plannerOutcome.detail ? ` detail=${plannerOutcome.detail}` : ''}`);
      // NO PLAN → NO MORE SPENDING. The project fails at the gate below, so the paid
      // component-repair call and the whole media stage must not be bought.
      if (!plannerOutcome.planned) {
        notePaidFailure(projectId, 'planner', String(plannerOutcome.detail || plannerOutcome.reason || 'the planning step did not return a usable shot list'));
      }
    }
const scriptBeforeFloor = parseScenePlan(generatedScript || {}, cleanIdea, duration, mode);
    // TEMPLATE-FILL AUDIT (owner Nov 2): parseScenes pads a short plan with the
    // deterministic arc, so a 3-of-5 plan silently ships two invented scenes. Those
    // scenes are a planner bypass too, and are named as such.
    plannerOutcome = applyTemplateFill(plannerOutcome, usableSceneCount(generatedScript), targetSceneCount(duration));
    if (plannerOutcome.templateScenes > 0) {
      trace(`planner_template_fill project=${projectId} scenes=${plannerOutcome.templateScenes}/${targetSceneCount(duration)} source=${plannerOutcome.source}`);
    }
    // FACELESS MOTION (owner, Nov 10 — rev 192): the old force-to-still is GONE.
    // Faceless is the one live mode and it carries motion; the still/motion split is
    // elected deterministically from the narration further down
    // (planFacelessVeoSpans: hook + payoff, two 8s calls = 16s). The PLANNER still
    // never buys motion in Faceless — soraContent is not paired and the election
    // overwrites any visualType the model asked for.
    // HARD TIME BUDGET runs FIRST so the motion-floor SPAN election below sees the
    // EXACT durations the assembly will render (rounding drift can't push a span over
    // the 16s single-take cap after the fact; durations still sum EXACTLY to `duration`).
    const timeExact = normalizePlanTimeBudget(scriptBeforeFloor, duration, { dissolveCompensate: true });
    // SCENE MOTION FLOOR → SPAN (owner directive, live re-test; 16s Sep 14): a Scene
    // plan that elected ZERO sora scenes renders Sora-less. Deterministically promote
    // the most-important beat to a CONTIGUOUS SPAN of short scenes sharing ONE 16s
    // take (soraBlock=0 — K = the max forward run whose MOTION WINDOWS sum ≤ 16s: her
    // 5 scene ~6s-each 30s video gets 3 of 5 scenes covered by one continuous shot via
    // 3 × 5s windows). Never exceeds the budget; Faceless (zero-Sora hard-lock) skips
    // this by mode.
    const script = mode === 'scene'
      ? applySceneMotionFloor(timeExact, extractSoraBlockPrompts(generatedScript || {}, budget), budget)
      : timeExact;
    const planned = script;
    // HER COPY IS SPOKEN IN WHOLE SENTENCES (owner, Dec 11 — run e23c62c9). The plan
    // that spoke "IAre you sick and tired of paying for." / "Save time and money." /
    // "…plus Go to…" was speaking the HALVES of her own sentences, because the
    // inventory had cut them there. This pass schedules her WHOLE sentences, in her
    // order, into the room each scene actually has, and NAMES what did not fit instead
    // of halving it. A plan that already speaks whole sentences comes back untouched;
    // a dictated opening / end-flash line is never rewritten. Zero LLM, zero paid calls.
    let clientCopySentences: string[] = [];
    let clientCopy: { spoken: string[]; dropped: string[]; rewrittenScenes: number[]; unassignedScenes: number[]; silentScenes: number[] } | null = null;
    // TRUE once the pass above has established that THIS plan speaks her copy. From
    // then on the Faceless script may only ever say her whole sentences: a scene
    // speaks one of hers or nothing (owner, Dec 11 — run 2fc964d9).
    let clientCopyIsHerScript = false;
    let clientCopySilentScenes: number[] = [];
    let clientCopyRemovedLines: Array<{ scene: number; narration: string }> = [];
    /** Her copy that did not fit the whole-sentence pass — the trigger for CONDENSE TO FIT. */
    let clientCopyDidNotFit = false;
    /** The shortened script that passed the guards AND the quality pass, or null. */
    let condensedFit: { lines: string[]; original: string[]; qualityVerdict?: string; attempts: number; trimmedClauses?: Array<{ scene: number; removed: string }> } | null = null;
    if (!input.script && !input.narrationScript) {
      clientCopySentences = clientCopySentencesFor({ cleanBrief: cleanIdea, conversation: input.conversation });
      if (clientCopySentences.length) {
        // FACELESS ONLY: her copy IS the script, so the whole-sentence pass runs STRICT
        // and UNCONDITIONALLY — it does not wait for the plan to be "derived" from her
        // copy. A plan whose every line is the planner's own (no overlap with her copy)
        // used to return triggered:false, so clientCopyIsHerScript stayed false and the
        // strict pass never ran — the planner's lines were spoken. Scene keeps the
        // derived/triggered gate exactly as it was.
        const herScriptUnconditional = mode === 'faceless';
        const whole = enforceWholeClientSentences(planned, clientCopySentences, {
          protect: [requested.dictatedOpening, requested.endFlash?.text],
          ...clientCopyPassOptions(mode),
        });
        if (whole.changedScenes.length) {
          planned.splice(0, planned.length, ...whole.script);
          trace(`client_copy_whole project=${projectId} scenes=[${whole.changedScenes.join(',')}] spoken=[${whole.spoken.join(' | ')}]`);
        }
        if (whole.reserved?.cta) {
          trace(`client_copy_cta_reserved project=${projectId} cta="${whole.reserved.cta}" — her closing line is given its room FIRST and is never one of the dropped sentences`);
        }
        if (whole.reserved?.offer) {
          trace(`client_copy_offer_reserved project=${projectId} offer="${whole.reserved.offer}" — her offer is given its room before any other middle sentence and is never dropped`);
        }
        if (whole.dropped.length) {
          trace(`client_copy_dropped project=${projectId} count=${whole.dropped.length} dropped=[${whole.dropped.join(' | ')}] — these do not fit ${duration}s and were dropped WHOLE, never halved`);
        }
        // HER COPY DOES NOT FIT THE LENGTH SHE PICKED (owner, Dec 18): the shorter script is
        // written further down (CONDENSE TO FIT) instead of leaving her offer out.
        if (whole.dropped.length || whole.silentScenes.length) clientCopyDidNotFit = true;
        if (whole.unassignedScenes.length) {
          trace(`client_copy_unassigned project=${projectId} scenes=[${whole.unassignedScenes.join(',')}] — nothing of hers fitted, the plan's own line stands`);
        }
        if (whole.triggered || herScriptUnconditional) {
          clientCopyIsHerScript = true;
          clientCopy = {
            spoken: whole.spoken,
            dropped: whole.dropped,
            rewrittenScenes: whole.changedScenes,
            unassignedScenes: whole.unassignedScenes,
            silentScenes: whole.silentScenes,
          };
        }
      }
    }
    // ── OWNER-SCRIPT NARRATION OVERRIDE (Render #5 prep — owner dictated the
    //    EXACT voiceover copy; carry an explicit faceless-approval
    //    `narrationScript`: her lines are spoken VERBATIM, F4's expected-set
    //    becomes HER lines (8/8), and scenes are sized from spoken rooms so
    //    every line is FULLY spoken (tighten pauses, never words). Visuals stay
    //    brief-derived (subject exact / no-text / portrait) — untouched here. ──
    // ── SUPPLIED-SCRIPT AUTHORITY (owner Nov 4 — her launch render) ──────────
    // When the caller supplies a `script`, the plan below IS that script, so its
    // per-scene narration is the copy that must be spoken. Everything downstream
    // that rewrites narration from the CHAT transcript (dictatedOpening, the
    // bullets/F4 injectors, the component-splice sanitizer) is gated on this flag:
    // on the launch render those passes replaced her opening with "This is my
    // launch video for EmpireLaunchAI", dropped two of her three points and
    // truncated a third — all before a single word was voiced.
    const suppliedNarration = input.script
      ? planned.map((sc) => String(sc.narration || '').trim()).filter(Boolean)
      : [];
    const narrationAuthoritative = suppliedNarration.length > 0;
    if (narrationAuthoritative) {
      const conflict = detectSuppliedScriptConflict({
        narration: suppliedNarration,
        dictatedOpening: requested.dictatedOpening,
      });
      if (conflict) {
        const err: any = new Error(`SCRIPT_CONVERSATION_CONFLICT ${conflict}`);
        err.code = 'SCRIPT_CONFLICT';
        err.clientMessage = conflict;
        throw err;
      }
      trace(`script_authoritative project=${projectId} lines=${suppliedNarration.length} — chat extractors may not rewrite narration`);
    }
    const narrationOverride = normalizeNarrationScript(input.narrationScript) ?? (narrationAuthoritative ? suppliedNarration : null);
    // LINK-IN-BIO DEFAULT BAN carve-out: an explicit request in the client's own
    // raw input (brief/components) or the owner's dictated script counts.
    const linkInBioAllowed = containsLinkInBio([cleanIdea, ...(Array.isArray(input.components) ? input.components : [])].filter(Boolean).join('\n')) || narrationOverride !== null;
    // A supplied script already carries its own line→scene assignment; re-mapping
    // it through applyNarrationOverride would move her words to different scenes.
    const overridePlan = narrationOverride && !narrationAuthoritative
      ? applyNarrationOverride(planned, narrationOverride, duration)
      : null;
    if (overridePlan) {
      planned.splice(0, planned.length, ...overridePlan.script);
      trace(`narration_override project=${projectId} lines=${narrationOverride!.length} mapping=[${overridePlan.mapping.map(m => m.length).join(',')}] sizes=[${overridePlan.script.map(s => s.duration).join(',')}] delivered=${deliveredVideoDuration(overridePlan.script)}`);
    }
    // RENDER #8 (owner ADJUST #3 — scene1 ~15s + scene5 ~5s, unequal stills):
    // explicit per-scene durations override the narration-sized plan and the
    // non-overridden middle scenes absorb the remaining dissolve-compensated
    // budget. Sum stays EXACTLY at the integer target (33 → delivered 30s).
    const sceneDurationOverrides = normalizeSceneDurationOverrides(input.sceneDurationOverrides, planned.length);
    if (sceneDurationOverrides) {
      const before = planned.map(s => s.duration);
      if (narrationOverride && overridePlan) {
        // RENDER #8 FIX (Oct 17 live-fire NARRATION_OVERLAP_INVARIANT failure):
        // re-map the dictated lines onto the OVERRIDE windows (scene1 15s absorbs
        // lines 1-4 incl. the three bullet phrases -> [4,1,1,1,1]) and balance the
        // flexible scenes against narration floors (never below speech rooms), so
        // the scheduled voice tracks can never overfill the delivered band.
        const wantedAt = (i: number): number | null => {
          if (Array.isArray(sceneDurationOverrides)) {
            const v = Number(sceneDurationOverrides[i]);
            return Number.isFinite(v) && v >= 3 ? Math.max(3, Math.round(v)) : null;
          }
          const v = Number((sceneDurationOverrides as Record<string, number>)[String(i + 1)]);
          return Number.isFinite(v) && v >= 3 ? Math.max(3, Math.round(v)) : null;
        };
        const prelim = planned.map((s, i) => wantedAt(i) ?? s.duration);
        const remapped = remapNarrationToWindows(narrationOverride, prelim);
        // RENDER #8 FIRE #2 FIX (Oct 17): floors from MEASURED truth (the owner's
        // dictated lines have real per-scene spoken durations measured from
        // fire #2's audio assets) + 400ms margin; unmeasured scripts fall back
        // to the historical estimate. See narrationFloorSeconds for the full
        // root-cause writeup.
        const floors = remapped.map((m) => narrationFloorSeconds(m));
        const resized = applySceneDurationOverrides(planned, sceneDurationOverrides, duration, floors);
        overridePlan.mapping = remapped;
        planned.splice(0, planned.length, ...resized.map((s, i) => ({ ...s, duration: resized[i].duration, narration: (remapped[i] || []).join(' ') })));
        trace(`scene_duration_override project=${projectId} before=[${before.join(',')}] after=[${resized.map(s => s.duration).join(',')}] mapping=[${remapped.map(m => m.length).join(',')}] delivered=${deliveredVideoDuration(resized)}`);
      } else {
        const resized = applySceneDurationOverrides(planned, sceneDurationOverrides, duration);
        planned.splice(0, planned.length, ...resized);
        trace(`scene_duration_override project=${projectId} before=[${before.join(',')}] after=[${resized.map(s => s.duration).join(',')}] delivered=${deliveredVideoDuration(resized)}`);
      }
    }
    // ── CONDENSE TO FIT (owner, Dec 18 — CONDENSE-TO-FIT.md) ─────────────────────────
    // Her copy is longer than the length she picked. Before this, the sentences that did
    // not fit were DROPPED WHOLE — and on her own brief at 10s and 15s that dropped THE
    // OFFER ("EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of
    // your own videos."), so the video pitched the pain and the CTA and never said what she
    // sells. Now the pipeline WRITES A SHORTER SCRIPT that keeps her hook, her offer and
    // her closing line verbatim-last, invents nothing, and leaves no silent scene. One
    // model call writes it, deterministic guards reject anything that invents or trails
    // off, one quality pass judges it against her original, and ONLY a script that passes
    // both is put in the plan. If nothing passes, her whole sentences stand exactly as
    // before (dropped sentences named). The scene count and durations are NOT changed, so
    // the exact time budget and the motion windows already elected above still hold.
    if (mode === 'faceless' && !input.script && !input.narrationScript && clientCopyIsHerScript && clientCopyDidNotFit && clientCopySentences.length >= 2) {
      const durations = planned.map((sc) => Number(sc.duration) || 0);
      try {
        const res = await condenseScriptToFit({
          sentences: clientCopySentences,
          durations,
          durationSeconds: duration,
          callModel: (request) => paidCall({ projectId, kind: 'planner' }, () => aiRouter.route({ userId: input.userId, request, mode: 'generate', purpose: 'condense' })),
        });
        if (res.ok && res.lines && res.lines.length === planned.length) {
          condensedFit = { lines: res.lines.slice(), original: res.original.slice(), qualityVerdict: res.qualityVerdict, attempts: res.attempts, ...(res.trimmedClauses?.length ? { trimmedClauses: res.trimmedClauses } : {}) };
          planned.forEach((sc, i) => { sc.narration = res.lines![i] as string; });
          trace(`condensed_to_fit project=${projectId} scenes=${res.lines.length} attempts=${res.attempts} verdict=${res.qualityVerdict} lines=[${res.lines.join(' | ')}]${res.trimmedClauses?.length ? ` trimmed=[${res.trimmedClauses.map((t) => `scene ${t.scene} cut "${t.removed}"`).join('; ')}]` : ''} — her copy was longer than ${duration}s, so the script was shortened to fit; nothing invented`);
        } else {
          trace(`condensed_to_fit_failed project=${projectId} reason=${res.reason} failures=[${(res.failures || []).join('; ')}] — her whole sentences stand and what did not fit stays named`);
        }
      } catch (condErr: any) {
        trace(`condensed_to_fit_error project=${projectId} error=${condErr?.message} — her whole sentences stand`);
      }
    }
    // F4 LAUNCH-GATE (task 40c58f6a): every relayed selling point from the FINISHED
    // ESSENCE BRIEF must be SPOKEN in the scene narrations — the Oct 10 acceptance
    // render carried 0/7 (generic hook copy) while dumping all 7 verbatim into
    // scene-1's visualPrompt. Deterministic verify-and-inject backstop BEFORE QC so
    // the persisted plan always voices the owner's claims (voice !== 'none' — silent
    // videos keep their visual-only channel by design). SHORT-narration cap is
    // re-applied inside the injector (phrases survive; filler is trimmed).
    const f4SellingPoints = (narrationOverride ?? finishedEssenceSentences(extractCreativeEssence(cleanIdea)))
      .filter(c => {
        // LINK-IN-BIO DEFAULT BAN (owner product rule): a selling point that IS a
        // link-in-bio phrase is dropped from the F4 expected-set when not explicitly
        // requested — the deterministic backstop must never re-inject banned phrasing.
        if (linkInBioAllowed || !containsLinkInBio(c)) return true;
        trace(`link_in_bio_f4_dropped project=${projectId} phrase="${String(c).slice(0, 60)}"`);
        return false;
      });
    const f4Voice = (input.voice ?? '') !== 'none';
    // SUPPLIED-SCRIPT AUTHORITY: with a script, F4 only VERIFIES that every line is
    // spoken — it may not splice anything into narration the client wrote.
    const f4Narr = f4Voice && !narrationAuthoritative
      ? injectSellingPointsIntoNarration(planned, f4SellingPoints)
      : { script: planned, injected: [], stillMissing: verifySellingPointsSpoken(planned, f4SellingPoints).missing };
    if (f4Narr.script !== planned) planned.splice(0, planned.length, ...f4Narr.script);
    if (f4Narr.injected.length) trace(`f4_narration_injected project=${projectId} count=${f4Narr.injected.length} injected=[${f4Narr.injected.join(' | ')}] stillMissing=[${f4Narr.stillMissing.join(' | ')}]`);
    // Final auditable QC of the plan we actually persist (components → componentsVerified
    // / componentsMissing, arc → arcFlags). Never blocks; missing items are recorded so
    // the owner can audit that every relayed component was planned in.
    let qc = runPlanQC(planned, inventory, componentAssignments);
    // 2c — ONE TEXT-ONLY REPAIR PASS (owner Nov 5, defect 2): an item the planner's
    // assignment map leaves unplaced is PLACED, by asking the planner where it goes.
    // Text in, text out — no image, no audio, no Veo, bounded to one attempt. This
    // replaces the old behaviour of gluing the raw item onto a visualPrompt (which
    // painted claim text into the still and was stripped straight back out again for
    // any voiced video, so the item never landed anywhere).
    let componentRepair: { attempted: string[]; placed: string[]; stillMissing: string[]; placedByDecision: Array<{ component: string; scene: number }> } =
      { attempted: [], placed: [], stillMissing: [], placedByDecision: [] };
    // The pass is a STEP, not a one-shot: it runs here for the items the planner's own
    // assignment map left out, and again below for anything the sanitisers removed
    // afterwards — because the gate may never be the first thing to see a missing item
    // (owner, 23 Nov: repair before refusal). Bounded: an item already attempted is
    // never asked about twice.
    const runComponentRepairPass = async (items: string[]): Promise<void> => {
      const attempted = items.map(normalizeComponent).filter(Boolean);
      if (!attempted.length) return;
      for (const c of attempted) {
        if (!componentRepair.attempted.some(a => a.toLowerCase() === c.toLowerCase())) componentRepair.attempted.push(c);
      }
      try {
        const repairReply = await paidCall({ projectId, kind: 'planner' }, () => aiRouter.route({ userId: input.userId, request: buildComponentRepairRequest({ items: attempted, script: planned, voice: input.voice }), mode: 'generate', purpose: 'planner' }));
        const repaired = applyComponentRepair(planned, attempted, repairReply, { voice: input.voice });
        if (repaired.placed.length) planned.splice(0, planned.length, ...repaired.script);
        componentAssignments = { ...componentAssignments, ...repaired.assignments };
        qc = runPlanQC(planned, inventory, componentAssignments);
        for (const c of repaired.placed) {
          if (!componentRepair.placed.some(p => p.toLowerCase() === c.toLowerCase())) componentRepair.placed.push(c);
        }
        componentRepair.stillMissing = qc.missingComponents.slice();
        trace(`component_repair project=${projectId} attempted=${attempted.length} placed=${repaired.placed.length} stillMissing=[${qc.missingComponents.join(' | ')}]`);
      } catch (repairErr: any) {
        componentRepair.stillMissing = qc.missingComponents.slice();
        trace(`component_repair_failed project=${projectId} error=${repairErr?.message}`);
      }
    };
    if (qc.missingComponents.length > 0) await runComponentRepairPass(qc.missingComponents.slice());
    // COMPONENT INJECTION BACKSTOP (owner: every relayed component MUST actually flow
    // into the delivered plan — GPT (and even the one auto-correct replan) is not
    // guaranteed to comply, and the old parse layer could strip long component-bearing
    // copy). When components are still missing after parse + replan, append them
    // VERBATIM to scene visualPrompts (CTA→final, colors/platforms/offers→middle,
    // subject chunks→hook). Deterministic, zero paid renders.
    const injected: string[] = [];
    if (qc.missingComponents.length > 0) {
      const inj = injectMissingComponents(planned, inventory, componentAssignments);
      const afterInjection = inj.script;
      injected.push(...inj.injected);
      qc = runPlanQC(afterInjection, inventory, componentAssignments);
      trace(`components_injected project=${projectId} count=${inj.injected.length} stillMissing=[${inj.stillMissing.join(' | ')}]`);
      // Durations are untouched by injection (text only) — the exact time budget holds.
      planned.splice(0, planned.length, ...afterInjection);
    }
    // SORA SPAN PLANNING (owner directive, live re-test; 16s cap + important-seconds
    // Sep 14): every motion scene pairs with ONE shared 16s take per soraBlock.
    // Contiguous scenes of a block slice their IMPORTANT-SECONDS windows
    // [motionStartSeconds, +motionSeconds) out of the SAME take (one paid call, the
    // full 16s flowing across the scene beats) — 3×5s windows = 15s ≤ 16 ('16', $1.60)
    // vs the old 3×6s=18s → '20' ($2.00) bill. Pure + deterministic; persisted for
    // audit + the worker's take pre-pass.
    // VEO MOTION BUDGET (owner Sep 18 — Sora -> Veo Lite): the span/window election
    // above is Sora-shaped (ONE contiguous <=16s take per block). Veo Lite caps every
    // call at 6s (enum 4|6|8), so each motion WINDOW becomes its OWN Veo call and total
    // paid motion is budget-capped at VEO_MOTION_BUDGET_SECONDS (12s = 2x6s calls ~=
    // $0.60 for a 30s video — the owner-approved canonical Scene bill). Windows beyond
    // the budget are deterministically demoted back to stills (front-first, matching
    // planMotionWindows' least-important-tail semantics) so the persisted plan, span
    // metadata and the worker's per-window Veo takes all agree. Faceless (zero-video-API
    // hard lock) and Twin never reach this step.
    // WHOLE-VIDEO MOTION (owner Nov 2): every scene gets its own Veo window, and the
    // motion budget is the whole video (capped at 30s). The old Sora-shaped span
    // election (ONE contiguous <=16s take per block, "important windows only") is no
    // longer used for Scene mode: a scene that is on screen always moves.
    // THE CLIENT'S SELECTION IS THE BUDGET'S SOURCE (owner brief, Nov 30 — defect
    // C): `duration` is the length she picked, already rounded to the second the
    // duration table is written in. The plan's own dissolve-compensated total is
    // NOT the contract — 15.4s and 14.4s are both "15 seconds" to her.
    // THE CAST, DECIDED BY THE PLAN (owner, Nov 30 2026 — "GPT should make it known the
    // one or 2 people need to be the same … which scene goes to Veo"). The plan names
    // the person(s) and the room and marks the scene whose picture DEFINES them; the
    // worker draws that scene first and hands its picture to every other scene's image
    // call and to the Veo call. A plan that SHOWS a person but names no cast is refused
    // here at $0 — a video whose person changes between scenes is the exact defect this
    // is for, and words alone cannot hold a face.
    const castPlan = parseCastPlan(generatedScript || {});
    const castResolution = resolveCastForPlan(castPlan, planned);
    const cast: SceneCast | null = castResolution.cast;
    const planShowsAPerson = planNamesAPerson(planned, facelessLook?.family === 'graphic' ? { visibleOnly: true } : undefined);
    if (!cast && plannerOutcome.source === 'planner' && planShowsAPerson) {
      plannerOutcome = {
        ...plannerOutcome,
        planned: false,
        reason: 'planner-cast-missing',
        detail: `the plan shows a person but ${castResolution.reason || 'named no cast'} — the same person has to be in every scene, and the plan has to say who that person is`,
      };
      trace(`planner_cast_missing project=${projectId} reason=${castResolution.reason || 'none'}`);
    } else if (cast) {
      trace(`cast_planned project=${projectId} characters=${cast.characters.length} anchor=${cast.anchorScene} motion=${cast.motionScene ?? 'none'} room="${cast.room.slice(0, 60)}"`);
    }
    const facelessElection = mode === 'faceless'
      ? electFacelessVeoScenes(planned, duration, cast?.motionScene ? { planScene: cast.motionScene } : undefined)
      : null;
    let spanPlans = mode === 'scene'
      ? capVeoMotionWindows(planned, planVeoSceneSpans(planned)).spans
      : planFacelessVeoSpans(planned, duration);
    planned.splice(0, planned.length, ...applyVeoSceneMotion(planned, spanPlans));
    // THE WINDOW DECIDES THE SLOT (Faceless, Nov 11). The takes are fixed by the
    // owner's duration table (8+8 for 30s, one 6 for 15s, one 4 for 10s); the SCENE
    // SLOTS are what was wrong. A slot
    // shorter than its take trimmed paid motion off the end (16s bought, ~13s on
    // screen). Grow the slot to the take, pay for the difference out of the stills'
    // slack, and every paid second lands at normal speed.
    const slotFit = mode === 'faceless'
      ? fitMotionWindowsToSlots(planned, spanPlans)
      : { script: planned, report: undefined as MotionSlotFit | undefined };
    if (slotFit.report && slotFit.report.grown.length) {
      planned.splice(0, planned.length, ...slotFit.script);
      trace(`faceless_motion_slots project=${projectId} grown=[${slotFit.report.grown.map((g) => `${g.sceneNumber}:${g.from}->${g.to}`).join(',')}] borrowed=${slotFit.report.borrowedSeconds}s unabsorbed=${slotFit.report.unabsorbedSeconds}s delivered=${slotFit.report.deliveredSeconds}s`);
    }
    const motionSeconds = spanPlans.reduce((a, sp) => a + sp.windows.reduce((b, w) => b + w.motionSeconds, 0), 0);
    trace(`${mode === 'scene' ? 'veo_whole_video_motion' : 'faceless_veo_motion'} project=${projectId} windows=${spanPlans.reduce((a, sp) => a + sp.windows.length, 0)} motionSeconds=${motionSeconds} stillScenes=${planned.filter((s) => s.visualType !== 'motion').length} usd=${veoCostUsd(motionSeconds)}`);
    // WHY THE MOVING SECONDS LANDED WHERE THEY DID (owner brief, Nov 30 — defect A):
    // one line per elected scene, naming the words that won it, plus the scenes it
    // beat and why they lost. A silent election is a lie of omission.
    if (facelessElection) {
      for (const e of facelessElection.elected) {
        trace(`veo_election scene=${e.scene} seconds=${e.seconds} score=${e.score} source=${e.source} reason=${e.reason}`);
      }
      if (facelessElection.planScene !== undefined) {
        trace(`veo_election_plan project=${projectId} scene=${facelessElection.planScene} honoured=${facelessElection.planSceneHonoured === true}${facelessElection.planSceneWhy ? ` why=${facelessElection.planSceneWhy}` : ''} reason="${(cast?.motionReason || '').slice(0, 120)}"`);
      }
      trace(`veo_election_lost project=${projectId} requested=${facelessElection.requestedSeconds}s source=${facelessElection.budgetSource} budget=${facelessElection.budgetSeconds}s scenes=[${facelessElection.passedOver.map((p) => `${p.scene}:${p.score}:${p.why}:${p.reason}`).join(' | ')}]`);
    }
    const motionWindowByScene = new Map<number, MotionWindow>();
    for (const span of spanPlans) for (const w of span.windows) motionWindowByScene.set(w.sceneNumber, w);
    // CONTENT DIRECTION (owner Sep 9 — folded into this planner rewrite): resolve
    // the per-scene narration role deterministically (AVATAR-VOICE RULE v3: only a
    // TALKING avatar w/ lips moving suppresses narration; that scene's ONLY voice
    // is the avatar's own first-person dialogue; 'narrator' everywhere else — static
    // avatar or no avatar keeps voiceover), enforce SAME-avatar consistency across
    // all avatar scenes (one shared avatarLook description, never a per-scene avatar),
    // and apply the ACTIONS-NOT-THOUGHTS backstop (abstract visualPrompts get a
    // deterministic 'SHOW THIS BEING DONE' directive). Pure + cheap; narration text
    // is never rewritten (voice:'none' untouched). Audited in metadata for the owner.
    const withRoles = resolveNarrationRoles(planned);
    const avatarPass = enforceAvatarConsistency(withRoles, extractAvatarLook(generatedScript || {}));
    const actionPass = applyActionBackstop(avatarPass.script);
    planned.splice(0, planned.length, ...actionPass.script);
    const actionAudit = verifyActionDirection(actionPass.script);
    const avatarRoleViolationsFinal = planned
      .filter(s => s.narrationRole === 'avatar-dialogue' && !looksLikeFirstPersonDialogue(s.narration))
      .map(s => s.sceneNumber);
    const narrationRolesFinal = planned.map(s => s.narrationRole || 'narrator');
    trace(`content_direction project=${projectId} roles=[${narrationRolesFinal.join(',')}] avatarLook=${avatarPass.avatarLook ? 'set' : 'none'} actionInjected=[${actionPass.injectedInto.join(',')}] abstractNarration=[${actionAudit.narrationAbstract.join(',')}]`);
    // F4 LAUNCH-GATE (task 40c58f6a): HARD BAN — post-plan sanitizer strips every
    // relayed benefit/claim phrase out of ALL visualPrompts (the Oct 10 render
    // painted the 7 selling points verbatim into scene-1's still prompt; the no-text
    // stills guarantee from PR #106 must hold for every launch-gate render). Runs
    // AFTER every backstop (injectMissingComponents / actionPass) so nothing can
    // re-add benefit text; voiced videos only (silent videos carry components in
    // visuals by design — not the launch-gate path).
    const f4Visual = f4Voice
      ? stripBenefitTextFromVisualPrompts(
          planned,
          [...f4SellingPoints, ...inventoryForPlanner, ...inventoryForPlanner.map((c) => String(c ?? '').replace(/^[-–—•*\s]+/, ''))].filter(c => !/^EmpireLaunch AI\.$/i.test(c)),
        )
      : { script: planned, strippedScenes: [] };
    if (f4Visual.script !== planned) planned.splice(0, planned.length, ...f4Visual.script);
    if (f4Visual.strippedScenes.length) trace(`f4_visual_strip project=${projectId} scenes=[${f4Visual.strippedScenes.join(',')}]`);
    // CLIENT-STATED IMAGERY — CARRIED, NOT GATED (owner Nov 9). The planner prompt
    // asks for it; this pass GUARANTEES it: the client's own described subject is
    // appended to the visualPrompt that actually reaches the image model. It runs
    // AFTER the F4 benefit strip, which would otherwise scrub her words straight
    // back out, and it never blocks or fails a render — a gate is the backstop,
    // carrying the words through is the fix.
    const imageryPass = applyRequestedImagery(planned, requestedImagery);
    if (imageryPass.script !== planned) planned.splice(0, planned.length, ...imageryPass.script);
    if (imageryPass.applied.length) trace(`requested_imagery_applied project=${projectId} scenes=[${imageryPass.scenes.join(',')}] phrases=[${imageryPass.applied.join(' | ')}]`);
    // LINK-IN-BIO DEFAULT BAN (owner product rule, Oct 11): deterministic emission
    // guard at the transformation output — any link-in-bio residue in narrations
    // is stripped when NOT explicitly requested (owner script / client brief) and
    // visualPrompts are ALWAYS cleaned (F1 no-text stills never paint the phrase).
    const linkInBioPass = applyLinkInBioBan(planned, { allowLinkInBio: linkInBioAllowed });
    if (linkInBioPass.script !== planned) planned.splice(0, planned.length, ...linkInBioPass.script);
    if (linkInBioPass.strippedNarrationScenes.length || linkInBioPass.strippedVisualScenes.length) trace(`link_in_bio_ban project=${projectId} narrationScenes=[${linkInBioPass.strippedNarrationScenes.join(',')}] visualScenes=[${linkInBioPass.strippedVisualScenes.join(',')}]`);
    const overrideSpoken = narrationOverride ? narrationOverride.length - verifySellingPointsSpoken(planned, narrationOverride).missing.length : 0;
    // PLANNER FIDELITY (owner Oct 26 — live faceless af053a01): the planner
    // paraphrased the dictated opening ("Say hello to…" ≠ "Introducing…"),
    // ignored the mood imagery, and left benefit splices ungrammatical.
    // Stronger prompting already failed once (buildDictationSection reaches
    // the planner prompt at line 2420 and was IGNORED) — this is DETERMINISTIC
    // post-plan enforcement of the relayed dictation (plannerFidelity.ts):
    // verbatim scene-1 opening, grammatical F4 sentences, mood placed on the
    // right scenes. Pure; zero LLM/DB/paid calls. The idle re-injection below
    // restores any hook phrase the verbatim opening erased (appended AFTER
    // her line as a grammatical sentence — never before it).
    const fidelity = enforcePlannerFidelity(planned, {
      // A supplied script's opening is already the client's own words; enforcing a
      // CHAT-derived opening over it is exactly the overwrite being fixed.
      dictatedOpening: narrationAuthoritative ? undefined : requested.dictatedOpening,
      moodPositive: requested.mood?.positive,
    });
    if (fidelity.script !== planned) planned.splice(0, planned.length, ...fidelity.script);
    if (fidelity.trace.length) trace(`planner_fidelity project=${projectId} ${fidelity.trace.join(' ')}`);
    if (f4Voice && !narrationAuthoritative) {
      const fidelityReinject = injectSellingPointsIntoNarration(planned, f4SellingPoints, { skipSceneZero: true });
      if (fidelityReinject.script !== planned) planned.splice(0, planned.length, ...fidelityReinject.script);
      if (fidelityReinject.injected.length) trace(`planner_fidelity_reinject project=${projectId} injected=[${fidelityReinject.injected.join(' | ')}]`);
    }
    // DEFECT 2 (owner Oct 30 — project 399ef884: "that line just annoys me"):
    // the planner/F4 joins glue component text into narration MID-SENTENCE —
    // scene 3 "…it clicks — the EmpireLaunch Ai Your go-to content creation
    // platform.", scene 4 "…right in front of you. 50 designs a month." Standing
    // rule: ONLY her dictated lines are verbatim; every other narration line must
    // READ AS A SENTENCE. Deterministic post-plan sanitizer: a component/bullet
    // fragment that is NOT grammatically integrated is dropped, together with the
    // verb-less dangling clause it was glued onto. Her dictated opening and the
    // domain line are PROTECTED; integrated phrases ("…that gives you 76 video
    // creations a month.") and clean narration are byte-exact no-ops. The
    // on-screen bullet panel is untouched (it lives in the overlay spec below).
    // Pure; zero LLM/DB/paid calls.
    const splicePass = narrationAuthoritative
      ? { script: planned, changedScenes: [] as number[], removed: [] as string[], keptScenes: [] as number[], identityScenes: [] as number[] }
      : sanitizePlanComponentSplices(planned, {
          phrases: [...inventory, ...f4SellingPoints],
          // A WHOLE SENTENCE OF HERS IS NOT A FRAGMENT TO TIDY (owner, Dec 11): the
          // sanitiser exists to un-glue half a sentence from a line, so her complete
          // sentences are protected alongside her dictated opening and end-flash line.
          protect: [requested.dictatedOpening, requested.endFlash?.text, ...clientCopySentences],
          // Her own site/name is never a fragment to tidy away (owner, Dec 11).
          mustKeep: [...clientIdentity, requested.endFlash?.text],
        });
    if (splicePass.changedScenes.length) {
      planned.splice(0, planned.length, ...splicePass.script);
      trace(`planner_fidelity_splice project=${projectId} scenes=[${splicePass.changedScenes.join(',')}] removed=[${splicePass.removed.join(' | ')}]`);
    }
    // THE REPAIR, NAMED (owner, Dec 5 — repair before refusal): a scene whose
    // only line this pass would have deleted keeps her own sentence instead of
    // going silent, so the copy-gap gate never refuses a plan that had the copy.
    if ((splicePass.keptScenes ?? []).length) {
      trace(`planner_fidelity_splice_kept project=${projectId} scenes=[${(splicePass.keptScenes ?? []).join(',')}] — her own sentence kept whole rather than emptying the scene`);
    }
    // THE CLIENT'S OWN SITE STAYS SAID (owner, Dec 11): the pass refused a removal
    // that would have taken her domain / business name with it, so the line stands
    // whole — named here so the trace says which scene and why.
    if ((splicePass.identityScenes ?? []).length) {
      trace(`planner_fidelity_splice_identity_kept project=${projectId} scenes=[${(splicePass.identityScenes ?? []).join(',')}] — the client's own site/name stays in the line`);
    }
    // RENDER #7 OVERLAYS + SCREENSHOT OVERRIDES (owner ADJUST #2 — OPT-IN metadata;
    // absent = pixel-exact current output). Normalized here so the persisted record
    // is clean and the worker's assembly pass has a boundary-checked spec.
    // A CALLER-SUPPLIED overlay spec is authoritative (owner Nov 4): the chat-derived
    // brief spec, the planner-fidelity bullet panel and the chat-parsed flash timing
    // must never be merged on top of it — that is how her three bullets became four
    // and her 1.0s end flash became 1.5s while the request said otherwise.
    const callerSuppliedOverlays = input.onScreenOverlays !== undefined && input.onScreenOverlays !== null;
    let onScreenOverlaysMeta: unknown = normalizeAssemblyOverlays(input.onScreenOverlays ?? buildBriefOverlaySpec(requested, planned.length), planned.length) ?? undefined;
    // PLANNER FIDELITY BULLETS (owner af053a01 — ZERO on-screen text in the
    // delivered video): the owner asked for bullet points ON SCREEN; the
    // planner never turned the relayed benefit components into overlay lines.
    // Build the bullet panel deterministically from the component inventory
    // and MERGE it into the overlay spec (existing flash / bottomBar
    // untouched). ONE scene-1 panel of <=4 lines (distributeBulletPanels). The
    // normalizer now PRESERVES the scene index — empty groups are kept as
    // placeholders — so a panel aimed at scene i really draws over scene i; it
    // used to compact the empties and draw every panel over scene 1.
    const bulletLines = callerSuppliedOverlays ? [] : buildBulletOverlayLines(inventory, f4SellingPoints);
    if (bulletLines.length) {
      const bulletPanels = distributeBulletPanels(bulletLines, planned.length);
      onScreenOverlaysMeta = mergePerSceneBullets(onScreenOverlaysMeta, bulletPanels, planned.length);
      if (onScreenOverlaysMeta) trace(`planner_fidelity_bullets project=${projectId} lines=${bulletLines.length} scenes=[${bulletPanels.map((p) => p.sceneIndex + 1).join(',')}]`);
    }
    // DEFECT 1 (owner Oct 30 — project 399ef884): the end flash was HARDCODED to
    // 1.5s. Her last chat turn — "Make sure the flashing EmpireLaunchAi.com is
    // noticeable for the last 5 seconds" — WAS relayed in metadata.conversation
    // and NOTHING consumed it. Resolve the flash window deterministically from
    // the relayed user turns: explicitly stated seconds win (1–10s clamp, never
    // longer than the final scene); 1.5s default when nothing is stated;
    // "noticeable"/"prominent" sets an emphasis flag (bigger + brighter, never
    // longer). Zero extra LLM calls — pure text parsing of her own words.
    const flashTiming = resolveEndFlashTiming({
      conversationText: userConversationText(input.conversation),
      finalSceneSeconds: planned[planned.length - 1]?.duration,
    });
    if (!callerSuppliedOverlays) onScreenOverlaysMeta = applyFlashTimingToOverlaySpec(onScreenOverlaysMeta, flashTiming);
    if (flashTiming.stated || flashTiming.emphasis) {
      trace(`planner_fidelity_flash project=${projectId} durationSec=${flashTiming.durationSec} stated=${flashTiming.stated} emphasis=${flashTiming.emphasis}`);
    }
    const visualPromptOverridesMeta = Array.isArray(input.visualPromptOverrides)
      ? (input.visualPromptOverrides as unknown[]).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined;
    // Uploaded-photo placement (owner Oct 30, owner Nov 11): resolved here, next to
    // the other per-scene override normalisers, and persisted so the renderer can
    // honour it (and so regeneration reads the SAME spec). An EXPLICIT spec always
    // wins; with a photo uploaded and no explicit spec, the client's OWN WORDS are
    // read with the ONE parser, so "background for the whole video" / "from scene 3
    // on" / "don't use the photo" is honoured instead of silently collapsing to
    // scene 1. Not confident ⇒ null ⇒ unchanged behaviour (scene 1 only).
    const hasUploadedPhoto = Array.isArray(input.sourceImages) && input.sourceImages.some((u: any) => typeof u === 'string' && u.length > 0);
    const sourceImagePlacementMeta = hasUploadedPhoto
      ? resolveSourceImagePlacementSpec(
          input.sourceImagePlacement,
          { idea: cleanIdea, conversation: input.conversation },
          planned,
          deliveredVideoDuration(planned),
        )
      : normalizeSourceImagePlacement(input.sourceImagePlacement);
    if (sourceImagePlacementMeta) {
      trace(`source_image_placement_stated project=${projectId} mode=${sourceImagePlacementMeta.mode} scenes=[${sourceImagePlacementMeta.sceneNumbers.join(',')}] treatment=${sourceImagePlacementMeta.treatment} from=${input.sourceImagePlacement !== undefined && input.sourceImagePlacement !== null && String(input.sourceImagePlacement).trim() ? 'explicit' : 'client-words'}`);
    }
    if (sourceImagePlacementMeta && !hasUploadedPhoto) {
      trace(`source_image_placement_without_photo project=${projectId} placement=${JSON.stringify(sourceImagePlacementMeta)}`);
    }
    // DERIVED PER-SCENE PROJECTION (owner Oct 30): the scenes the placement
    // actually names get `metadata.sourceImage` ({role, placementIndex, sha256}).
    // Only written when a placement was STATED — a photo with no placement keeps
    // exactly today's shape (scene 1 gets the reference, no extra metadata).
    // `visualPrompt` is never rewritten; the renderer resolves the reference from
    // the same rule (sourceImageForScene) so the two can never disagree.
    const sceneSourceImageMeta: Record<number, SceneSourceImageMetadata> = sourceImagePlacementMeta && hasUploadedPhoto
      ? deriveSceneSourceImageMetadata(
          sourceImagePlacementMeta,
          planned.map((sc: any) => ({ sceneNumber: sc.sceneNumber, duration: sc.duration })),
        )
      : {};
    if (sourceImagePlacementMeta && hasUploadedPhoto) {
      trace(`source_image_projected project=${projectId} mode=${sourceImagePlacementMeta.mode} scenes=[${Object.keys(sceneSourceImageMeta).join(',')}]`);
    }
    // ── ONE FRAME PER SCENE, ONE MEDIUM ON EVERY SCENE (owner, Nov 30) ────────────
    // Her real 15s render came back as collages because the planner writes multi-BEAT
    // prompts for a single still ("…taps a bright generate button, then a fast animated
    // progress ring spins. Quick montage within the phone…") — a still cannot show a
    // sequence, so the image model drew each beat as its own panel. And the medium
    // ("Stylized 2D illustration animation") lived in SCENE 1's prompt only, so scenes 2
    // and 3 were asked for no medium at all and came back photoreal.
    // Both are fixed here, on the FINAL plan, after every other visual pass and before
    // anything is persisted or bought — and what was dropped is recorded, never silent.
    const singleFrameMeta = applySingleFramePlan(planned, facelessLook ? facelessLook.text : input.style);
    if (singleFrameMeta.medium) {
      trace(`visual_medium_declared project=${projectId} text="${singleFrameMeta.medium.text}" family=${singleFrameMeta.medium.family} source=${singleFrameMeta.medium.source}`);
    }
    for (const s of singleFrameMeta.scenes) {
      if (s.collapsed) trace(`scene_one_moment project=${projectId} scene=${s.sceneNumber} dropped=${s.droppedBeats.length} why=${s.reasons.join('; ')}`);
    }
    // ── A SCENE SPEAKS ONE OF HER SENTENCES OR NOTHING (owner, Dec 11 — run 2fc964d9) ──
    // That run's record said "3 sentences of hers are spoken" while the script the
    // renderer was handed said the PLANNER'S OWN copy in scenes 2 and 3 — "Want the
    // look clean and bold? Go to Empirelaunchai.com." and "If you're comparing
    // options, pick The IAre you sick and tired of paying for." — a line that welds
    // the planner's words onto half of hers. The earlier pass only fixed the scenes it
    // could map and left the rest alone. This pass runs on the FINAL plan, after every
    // sanitiser and after the component ladder, and it is absolute: a scene's line is
    // one or more WHOLE sentences of hers, or it says nothing at all. Every line it
    // takes out is named, and every scene left silent is named, so the record can
    // never contradict the file. Zero LLM, zero paid calls.
    const applyClientCopyOnly = (where: string): void => {
      // CONDENSED SCRIPT: the shortened lines ARE the script she will approve (owner, Dec
      // 18). A sanitiser or repair pass that changed a line is undone here, and the change
      // is named — her condensed line is never replaced by anything else.
      if (condensedFit) {
        planned.forEach((sc, i) => {
          const want = condensedFit!.lines[i] ?? '';
          const had = String(sc.narration ?? '').trim();
          if (had !== want) {
            trace(`condensed_line_restored project=${projectId} at=${where} scene=${sc.sceneNumber} had="${had}" want="${want}"`);
            sc.narration = want;
          }
        });
        return;
      }
      if (!clientCopyIsHerScript || !clientCopySentences.length) return;
      const strict = enforceWholeClientSentences(planned, clientCopySentences, {
        protect: [requested.dictatedOpening, requested.endFlash?.text],
        strict: true,
      });
      if (strict.changedScenes.length) {
        planned.splice(0, planned.length, ...strict.script);
        trace(`client_copy_only project=${projectId} at=${where} scenes=[${strict.changedScenes.join(',')}] spoken=[${strict.spoken.join(' | ')}]`);
      }
      if (strict.removedLines.length) {
        clientCopyRemovedLines = strict.removedLines;
        trace(`client_copy_invented_removed project=${projectId} at=${where} lines=[${strict.removedLines.map((r) => `scene ${r.scene}: ${r.narration}`).join(' | ')}] — the planner's own copy is never spoken beside her sentences`);
      }
      clientCopySilentScenes = strict.silentScenes;
      if (strict.silentScenes.length) {
        trace(`client_copy_silent project=${projectId} at=${where} scenes=[${strict.silentScenes.join(',')}] — nothing of hers fits these scenes, so they say nothing rather than speaking a line she did not write`);
      }
    };
    applyClientCopyOnly('pre-qc');
    // Re-run QC against the FINAL sanitized plan so the persisted audit reflects
    // what is actually stored (narration carries the benefits; visuals carry none).
    qc = runPlanQC(planned, inventory, componentAssignments);
    // ── REPAIR RUNS BEFORE THE GATE MAY REFUSE (owner, 23 Nov) ──────────────────────
    // "if it failed due to needing a change ... shouldn't the AI be smart enough to
    // know what it needs so the video doesn't fail?" The ladder is repair → say what
    // was repaired → only then refuse, so the gate below is the LAST thing that looks
    // at a missing item, never the first:
    //   1. an item that only went missing AFTER the first repair pass (a sanitiser
    //      removed the copy) never saw the text-only pass — it gets it here;
    //   2. an item the planner still will not place is placed by the pipeline's own
    //      decision, in the CLIENT'S OWN WORDING, into the scene the role rule names,
    //      and the scene is recorded — the video is not refused for something that can
    //      be placed, and the client is told what was placed and where.
    // Only what survives both is genuinely unplaceable, and only that still refuses.
    const blockingGateItems = () => resolveGateMissingComponents({
      missingComponents: qc.missingComponents,
      cleanIdea,
      conversation: input.conversation,
      explicitComponents: input.components,
      repairedPlaced: componentRepair.placed,
      clientCopySentences,
    });
    // THE LADDER ITSELF IS THE SHARED MACHINERY (`retryThenAsk`): attempt the late
    // text-only repair pass, spend EXACTLY ONE retry placing it by the pipeline's own
    // decision, and — if it still cannot be placed — produce ONE question for the client.
    const gateLadder = await retryThenAsk<{ blocking: string[] }>({
      attempt: async () => {
        const neverRepaired = blockingGateItems().filter(c => !componentRepair.attempted.some(a => a.toLowerCase() === normalizeComponent(c).toLowerCase()));
        if (neverRepaired.length) {
          trace(`component_repair_late project=${projectId} items=[${neverRepaired.join(' | ')}]`);
          await runComponentRepairPass(neverRepaired);
        }
        return { blocking: blockingGateItems() };
      },
      succeeded: (r) => r.blocking.length === 0,
      retry: async () => {
        const stillBlocking = blockingGateItems();
        // A link-in-bio phrase the client did not ask for is BANNED from the video by
        // product rule — it is never "placed", so it is never spoken by the decision.
        const placeable = stillBlocking.filter(c => linkInBioAllowed || !containsLinkInBio(c));
        const banned = stillBlocking.filter(c => !placeable.includes(c));
        if (banned.length) trace(`component_decision_banned project=${projectId} items=[${banned.join(' | ')}]`);
        const decided = placeable.length ? placeComponentsByDecision(planned, placeable, { voice: input.voice }) : null;
        if (decided && decided.placed.length) {
          planned.splice(0, planned.length, ...decided.script);
          componentAssignments = { ...componentAssignments, ...decided.assignments };
          for (const c of decided.placed) {
            if (!componentRepair.placed.some(p => p.toLowerCase() === c.toLowerCase())) componentRepair.placed.push(c);
            componentRepair.placedByDecision.push({ component: c, scene: Number(decided.assignments[c.toLowerCase()]) });
          }
          qc = runPlanQC(planned, inventory, componentAssignments);
          trace(`component_placed_by_decision project=${projectId} placed=[${componentRepair.placedByDecision.map(p => `${p.component} -> scene ${p.scene}`).join(' | ')}] stillMissing=[${qc.missingComponents.join(' | ')}]`);
        }
        return { blocking: blockingGateItems() };
      },
      ask: (last) => componentRefusalAsk(last.blocking).ask,
    });
    const stillBlocking = gateLadder.value.blocking;
    if (stillBlocking.length) {
      trace(`component_ladder_asked project=${projectId} attempts=${gateLadder.attempts} blocking=[${stillBlocking.join(' | ')}]`);
    }
    // 2d — THE GATE (owner Nov 5, defect 2): the BACKSTOP for what the checklist, the
    // assignment check and the one repair pass could not place. It fires before ANY
    // paid media call, so the client gets a plain-language failure instead of $2.46 of
    // render that silently drops what she asked for. `componentsVerified` is read
    // nowhere in the app, so nothing downstream can be surprised by the failed row.
    // THE BRIEF SENTENCE IS THE SUBJECT, NOT A PLACEABLE COMPONENT (fixed after the
    // full suite: "A launch video for EmpireLaunchAI." was inventoried as one required
    // item, could never appear verbatim in the plan, and so the gate answered 422 on
    // every supplied-script request — no video at all). Items the client RELAYED (an
    // explicit component, a named thing in chat) still gate; the brief's own sentence
    // chunks are what the planner turns into scenes and are covered by the assignment
    // check (2b), so they are audited in componentsMissing but never block.
    // ...and it is decided AFTER the splice sanitiser, on the plan that is actually
    // persisted, treating a placement the ONE repair pass won as placed (its
    // assignments were merged above; the sanitiser may since have cleaned the copy
    // out of the narration, and counting that as missing refused a render the repair
    // had already saved). See resolveGateMissingComponents.
    // NO UNPLANNED COPY, NO VIDEO (owner, 23 Nov — "never basic"). Every sanitiser
    // above (F4, the component splice, the link-in-bio ban, the benefit strip) can
    // only REMOVE copy now — nothing replaces it with a template line. So a plan
    // that ends up with a voiced scene that has nothing to say, or any scene with
    // nothing to show, is not a plan: it is REFUSED here, at $0, instead of being
    // padded with filler and delivered. Runs on the plan that is actually
    // persisted, after every sanitiser, so nothing can slip past it.
    // RE-ASSERTED ON THE PLAN THAT IS ACTUALLY PERSISTED: the component ladder above can
    // place an item by decision, and an item is not one of her sentences. Nothing the
    // ladder writes may become a spoken line of hers (owner, Dec 11 — run 2fc964d9).
    applyClientCopyOnly('post-repair');
    if (plannerOutcome.source === 'planner') {
      const copyGaps = planScenesMissingCopy(planned, { requireNarration: (input.voice ?? '') !== 'none', allowSilent: clientCopySilentScenes });
      if (copyGaps.missingNarration.length || copyGaps.missingVisual.length) {
        const parts: string[] = [];
        if (copyGaps.missingNarration.length) parts.push(`scenes ${copyGaps.missingNarration.join(', ')} came back with nothing to say`);
        if (copyGaps.missingVisual.length) parts.push(`scenes ${copyGaps.missingVisual.join(', ')} came back with nothing to show`);
        plannerOutcome = {
          ...plannerOutcome,
          planned: false,
          // THE REAL CAUSE, NAMED (owner, Dec 5): the plan had every scene it
          // needed — what it lost was the COPY. Recording this as a short plan
          // made the client's message say "covered 3 of 3 scenes", which is not
          // a sentence about anything.
          reason: 'planner-copy-gaps',
          copyGapScenes: new Set([...copyGaps.missingNarration, ...copyGaps.missingVisual]).size,
          detail: `${parts.join('; ')} — nothing was filled in to cover the gap`,
        };
        trace(`planner_copy_gaps project=${projectId} narration=[${copyGaps.missingNarration.join(',')}] visual=[${copyGaps.missingVisual.join(',')}] — refusing to invent copy for an unplanned scene`);
      }
    }
    const gateMissing = stillBlocking;
    if (qc.missingComponents.length && gateMissing.length !== qc.missingComponents.length) {
      const blocking = new Set(gateMissing.map(c => c.toLowerCase()));
      trace(`components_gate project=${projectId} missing=${qc.missingComponents.length} blocking=${gateMissing.length} exempt=[${qc.missingComponents.filter(c => !blocking.has(c.toLowerCase())).join(' | ')}]`);
    }
    const componentsFailure = componentsNotPlacedNotice(gateMissing);
    // PLANNING GATE (owner Nov 2): no plan ⇒ no video. The row is still written (so
    // the bypass is recorded and the client can see why) but it is written as failed,
    // and the render never starts. This is the difference between "we could not plan
    // your brief" and a confident-looking generic video.
    const planningFailure = plannerOutcome.reason ? plannerFailureNotice(plannerOutcome) : null;
    // ONE decision, asserted by the fixture: a failure writes the row as failed and
    // starts NO render (planning outranks components).
    const creation = resolveProjectCreationOutcome({
      planningFailure,
      componentsFailure,
      missingComponents: qc.missingComponents,
    });
    // ── HER CHAT INSTRUCTION TO REORDER SCENES IS HONOURED (owner, Dec 21) ──────────
    // "Switch scene 2 and 3" typed in the chat came back unswitched — and the sentence
    // itself was accepted as one of her lines, listed under "lines that won't fit" and
    // took copy room, pushing "You can spend hundreds doing that." out. The instruction
    // is now filtered out of her copy (isAnswerPhrase) and APPLIED here, on the FINAL
    // plan: after the copy fit and the condense (both of which keep her own sentence
    // order) and before the approved plan, the dropped list and the scene rows are
    // written — so the script she approves, the preview and the render all follow the
    // new order. Each scene moves WHOLE (words, duration, visuals), and the per-scene
    // metadata keyed by scene number moves with it, so nothing downstream disagrees.
    const sceneReorderInstructions = collectSceneReorderInstructions({ brief: cleanIdea, conversation: input.conversation });
    {
      const turns = input.conversation ?? [];
      const lastUser = [...turns].reverse().find((t) => t?.role === 'user' && typeof t?.content === 'string');
      trace(`scene_reorder_probe project=${projectId} instructions=${sceneReorderInstructions.length} conversation=${turns.length} lastUser="${String(lastUser?.content ?? '').slice(0, 120)}" lastUserIsReorder=${isSceneReorderInstruction(lastUser?.content)}`);
    }
    if (sceneReorderInstructions.length) {
      const reorder = applySceneReorderInstructions(planned, sceneReorderInstructions);
      if (reorder.perm) {
        planned.splice(0, planned.length, ...reorder.scenes);
        const toNew = sceneNumberRemap(reorder.perm);
        for (const span of spanPlans) {
          span.sceneNumbers = (span.sceneNumbers ?? []).map(toNew);
          for (const w of span.windows ?? []) w.sceneNumber = toNew(w.sceneNumber);
        }
        motionWindowByScene.clear();
        for (const span of spanPlans) for (const w of span.windows ?? []) motionWindowByScene.set(w.sceneNumber, w);
        if (slotFit.report) for (const g of slotFit.report.grown ?? []) g.sceneNumber = toNew(g.sceneNumber);
        for (let i = 0; i < narrationRolesFinal.length; i++) narrationRolesFinal[i] = planned[i]?.narrationRole || 'narrator';
        if (cast) {
          cast.anchorScene = toNew(cast.anchorScene);
          if (typeof cast.motionScene === 'number') cast.motionScene = toNew(cast.motionScene);
        }
        clientCopySilentScenes = clientCopySilentScenes.map(toNew);
        if (condensedFit) {
          condensedFit.lines = reorder.perm.map((i) => condensedFit!.lines[i] as string);
          if (condensedFit.trimmedClauses) condensedFit.trimmedClauses = condensedFit.trimmedClauses.map((t) => ({ ...t, scene: toNew(t.scene) }));
        }
        trace(`scene_reorder project=${projectId} applied=[${reorder.applied.join(' | ')}] order=[${reorder.perm.map((i) => i + 1).join(',')}] — her chat instruction reorders the final plan (words, durations, visuals)`);
      }
      for (const s of reorder.skipped) trace(`scene_reorder_skipped project=${projectId} instruction="${s.instruction}" why=${s.reason}`);
    }
    // WHAT SHE HEARS, AND WHAT DID NOT FIT (owner, Dec 11 — run e23c62c9). `spoken` is
    // read back off the FINAL plan (a later pass can change a line), so the record can
    // never contradict the delivered video. Every sentence of hers is either spoken or
    // named in `dropped` — a line that did not fit is named, never silently lost.
    const clientCopyMeta = clientCopy
      ? (() => {
          // WHAT MAY BE SAID ON THIS VIDEO: her whole sentences, plus — when the script was
          // shortened to fit — the condensed lines she is about to approve (owner, Dec 18).
          const condensedSentences = condensedFit
            ? [...clientCopySentences, ...condensedFit.lines.flatMap((l) => splitClientSentences(l))]
            : null;
          const accepted = condensedSentences ?? clientCopySentences;
          const spoken = condensedFit
            ? condensedFit.lines.slice()
            : clientCopySentences.filter((s) => planned.some((sc) => narrationSpeaksSentence(sc.narration, s)));
          const dropped = condensedFit
            ? []
            : clientCopySentences.filter((s) => !spoken.some((sp) => sentenceKey(sp) === sentenceKey(s)));
          // WHAT THE FILE WILL SAY, read back off the plan that is being persisted —
          // not off what the pass intended. Every non-empty line is one or more of her
          // sentences (or a condensed line), and every scene that says nothing is named.
          const lines = planned.map((sc) => ({ scene: sc.sceneNumber, narration: String(sc.narration ?? '').trim() }));
          const notHers = lines.filter((l) => l.narration && !narrationIsWholeSentences(l.narration, accepted));
          return {
            sentences: clientCopySentences,
            spoken,
            dropped,
            rewrittenScenes: clientCopy!.rewrittenScenes,
            unassignedScenes: clientCopy!.unassignedScenes,
            silentScenes: clientCopySilentScenes,
            removedLines: clientCopyRemovedLines.length ? clientCopyRemovedLines : undefined,
            notHers: notHers.length ? notHers : undefined,
            ...(condensedFit
              ? {
                  condensed: {
                    lines: condensedFit.lines.slice(),
                    original: condensedFit.original.slice(),
                    // the accepted set the render gate compares the spoken lines against
                    sentences: condensedSentences,
                    qualityVerdict: condensedFit.qualityVerdict,
                    attempts: condensedFit.attempts,
                  },
                }
              : {}),
          };
        })()
      : null;
    const droppedClientCopy = clientCopyMeta?.dropped ?? [];
    const repairsMeta: Record<string, unknown> = {
      ...(photoRepairs.length
        ? {
            photoUrlRefreshed: {
              count: photoRepairs.length,
              clientMessage: 'The link to your uploaded photo had expired, so I refreshed it and used your photo.',
              detail: photoRepairs.map(r => `${r.from} -> ${r.to}`).join(' | '),
            },
          }
        : {}),
      ...(condensedFit
        ? {
            condensedToFit: {
              count: condensedFit.lines.length,
              clientMessage: condensedToFitNotice(duration, condensedFit.lines, condensedFit.original, condensedFit.trimmedClauses),
              detail: `condensed ${condensedFit.lines.length} scenes from ${condensedFit.original.length} sentences; verdict=${condensedFit.qualityVerdict}; attempts=${condensedFit.attempts}${condensedFit.trimmedClauses?.length ? `; trimmed=${condensedFit.trimmedClauses.map((t) => `scene ${t.scene}: ${t.removed}`).join(' | ')}` : ''}`,
            },
          }
        : {}),
      ...(droppedClientCopy.length
        ? {
            clientCopyDropped: {
              count: droppedClientCopy.length,
              clientMessage:
                `Your video is ${duration} seconds, so not every line of your brief fits. ` +
                `We kept your sentences whole, in the order you wrote them, and left out ${droppedClientCopy.length === 1 ? 'this line' : `these ${droppedClientCopy.length} lines`}: ` +
                `${droppedClientCopy.map((d) => `\u201c${d}\u201d`).join(', ')}. Nothing was cut mid-sentence.`,
              detail: droppedClientCopy.join(' | '),
            },
          }
        : {}),
    };
    // ── THE WORDS BEFORE THE MONEY (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md) ────────
    // A PLAN-ONLY launch stores the plan, the scene durations, the client-copy fit, the
    // dropped list and the end-flash spec on a DRAFT row and starts NO render: no image,
    // no voice, no Veo, and no quota (nothing is completed, so nothing is counted). The
    // spoken script is read off `planned` — the very lines written to video_scenes below —
    // and fingerprinted, so the render can be held to exactly what she approved.
    const approvedPlan = input.planOnly && creation.startRender
      ? (() => {
          const lines: PlannedLine[] = planned.map((sc) => ({
            scene: sc.sceneNumber,
            duration: sc.duration,
            line: String(sc.narration ?? '').trim(),
          }));
          return {
            status: 'awaiting-approval' as const,
            createdAt: new Date().toISOString(),
            durationSeconds: duration,
            lines,
            planHash: planHash(lines),
            sentences: clientCopyMeta?.sentences ?? [],
            dropped: clientCopyMeta?.dropped ?? [],
            silentScenes: clientCopySilentScenes.slice(),
            endFlash: (requested.endFlash ?? null) as EndFlashSpec | null,
            ...(condensedFit
              ? { condensed: { lines: condensedFit.lines.slice(), original: condensedFit.original.slice(), ...(condensedFit.trimmedClauses?.length ? { trimmed: condensedFit.trimmedClauses } : {}) } }
              : {}),
            costUsd: 0,
            quotaConsumed: false,
          };
        })()
      : null;
    if (approvedPlan) {
      trace(`plan_only project=${projectId} scenes=${approvedPlan.lines.length} spoken=${approvedPlan.lines.filter((l) => l.line).length} dropped=${approvedPlan.dropped.length} hash=${approvedPlan.planHash.slice(0, 12)} — stored as a draft, nothing rendered, no quota spent`);
    }
    const storedStatus = approvedPlan ? 'draft' : creation.status;
    // THE PLATFORM FROM HER CHAT ANSWER (owner, Dec 21): the Studio sent no `platforms`
    // and her "TikTok" reply never reached the row. Read it off her own turns; an
    // explicit platforms list still wins and the two are de-duplicated.
    const platformsForRow: string[] = [];
    for (const p of [...(Array.isArray(input.platforms) ? input.platforms : []), ...platformsFromUserTurns(input.conversation)]) {
      const name = String(p ?? '').trim();
      if (name && !platformsForRow.some((e) => e.toLowerCase() === name.toLowerCase())) platformsForRow.push(name);
    }
    // WHERE HER CAPTIONS SIT (owner, Dec 21): her own chat answer ("Bottom") never
    // reached the output. Read it off her turns, store it on the plan (draft AND render
    // project), and let the preview say it. No answer ⇒ no captions, never invented.
    const captionsChoice = captionsPlacementFromConversation(input.conversation);
    if (captionsChoice) {
      trace(`faceless_captions_resolved project=${projectId} placement=${captionsChoice.placement} source=${captionsChoice.source}`);
    }
    await db.insert(schema.videoProjects).values({id:projectId,userId:input.userId,title:input.title||input.idea.slice(0,80),status:storedStatus,totalDuration:deliveredVideoDurationSeconds(planned),sceneCount:planned.length,script:planned,metadata:{requestedVisuals: requested,...(requestedImagery.length?{requestedImagery:{phrases:requestedImagery,applied:imageryPass.applied,scenes:imageryPass.scenes}}:{}),creativeTransformation:extractCreativeEssence(cleanIdea),platforms:platformsForRow,...(captionsChoice?{captions:captionsChoice}:{}),style:input.style||'',voice:input.voice||'',tone:input.tone||'',voiceId:isCatalogueVoice(input.voiceId)?input.voiceId:'',mood:input.mood||'',sourceImages:input.sourceImages||[],mode,soraCallBudget:budget,plan:{scenes:planned,soraCallBudget:budget},...(cast?{cast}:{}),selectedDurationSeconds: duration, plannedDurationSeconds: deliveredVideoDuration(planned),spans:spanPlans.map(({soraBlock,sceneNumbers,totalSeconds,prompt,windows})=>({soraBlock,sceneNumbers,totalSeconds,prompt,...(windows?{windows}:{})})),...(slotFit.report?{motionSlotFit:slotFit.report}:{}),conversation:input.conversation||[],components:inventory,componentsVerified:creation.componentsVerified,componentsMissing:creation.componentsMissing,componentsInjected:injected,componentAssignments: Object.keys(componentAssignments).length?componentAssignments:undefined,componentRepair: componentRepair.attempted.length?componentRepair:undefined,arcFlags:qc.arcFlags,f4:{sellingPoints:f4SellingPoints,narrationInjected:f4Narr.injected,narrationStillMissing:f4Narr.stillMissing,visualStrippedScenes:f4Visual.strippedScenes},narrationOverride: narrationOverride ? { script: narrationOverride, mapping: overridePlan?.mapping ?? [], expected: narrationOverride.length, spoken: overrideSpoken, source: narrationAuthoritative ? 'supplied-script' : 'narrationScript', authoritative: narrationAuthoritative } : undefined,linkInBioAllowed,linkInBioStrippedNarrationScenes:linkInBioPass.strippedNarrationScenes,linkInBioStrippedVisualScenes:linkInBioPass.strippedVisualScenes,narrationRoles:narrationRolesFinal,avatarLook:avatarPass.avatarLook || undefined,avatarRoleViolations:avatarRoleViolationsFinal,actionAbstractVisual:actionAudit.visualAbstract,actionAbstractNarration:actionAudit.narrationAbstract,onScreenOverlays:onScreenOverlaysMeta,visualPromptOverrides:visualPromptOverridesMeta,sceneDurationOverrides: sceneDurationOverrides ?? undefined,stillCoverFit: input.stillCoverFit === true,...(singleFrameMeta.medium || singleFrameMeta.scenes.some((s) => s.collapsed) ? { singleFrame: singleFrameMeta } : {}),...(Object.keys(repairsMeta).length?{repairs:repairsMeta}:{}),...(clientCopyMeta?{clientCopy:clientCopyMeta}:{}),...(approvedPlan?{approvedPlan}:{}),...(typoFixes.length?{typoFixes:{count:typoFixes.length,fixes:typoFixes,clientMessage:typoFixesNotice(typoFixes)}}:{}),...(sourceImagePlacementMeta?{sourceImagePlacement:sourceImagePlacementMeta}:{}),planner:plannerOutcome,...(planningFailure?{failureCode:planningFailure.code,error:planningFailure.message,planningFailure:{code:planningFailure.code,reason:plannerOutcome.reason,detail:planningFailure.detail,clientMessage:planningFailure.message}}:{}),...(componentsFailure?{failureCode:componentsFailure.code,error:componentsFailure.message,componentsFailure:{code:componentsFailure.code,detail:componentsFailure.detail,missing:componentsFailure.missing,clientMessage:componentsFailure.message}}:{})}});
    if (planningFailure) {
      trace(`planner_bypassed project=${projectId} reason=${plannerOutcome.reason} attempts=${plannerOutcome.attempts} detail=${plannerOutcome.detail} — refusing to render an unplanned video`);
      throw new PlanningFailedError(projectId, planningFailure);
    }
    if (componentsFailure) {
      trace(`components_not_placed project=${projectId} missing=[${componentsFailure.missing.join(' | ')}] attemptedRepair=[${componentRepair.attempted.join(' | ')}] — refusing to render a video that drops what the client asked for`);
      // THE REFUSAL ASKS (owner, 23 Nov — "ask the client how it wants it to be fixed").
      // The ladder above already spent its one retry, so what is left is ONE question with
      // real options, written into this video's chat and stored on the row so her answer
      // reaches the next attempt.
      const refusal = componentRefusalAsk(componentsFailure.missing);
      const chatTurns: VideoChatTurn[] = [...chat.turns, refusal.turn];
      try {
        await db.update(schema.videoProjects).set({
          metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, {}), {
            chat: chatMetadata({ turns: chatTurns, awaitingAnswer: refusal.ask.resolvable, selections: chatSelections }),
          }),
        }).where(eq(schema.videoProjects.id, projectId));
      } catch (chatErr: any) {
        trace(`component_refusal_chat_failed project=${projectId} error=${chatErr?.message || chatErr}`);
      }
      throw new ComponentsNotPlacedError(projectId, componentsFailure, {
        turns: chatTurns,
        awaitingAnswer: refusal.ask.resolvable,
        question: refusal.ask,
      });
    }
    await db.insert(schema.videoScenes).values(planned.map(s => {
      const isMotion = s.visualType === 'motion';
      const mw = isMotion ? motionWindowByScene.get(s.sceneNumber) : undefined;
      return {id:uuidv4(),projectId,sceneNumber:s.sceneNumber,duration:s.duration,visualType:s.visualType,narration:s.narration,visualPrompt:(visualPromptOverridesMeta && visualPromptOverridesMeta[s.sceneNumber-1]) || s.visualPrompt,status:'pending',metadata:{
        importantSora:isMotion,
        ...(isMotion ? { veoWindowReady: true } : {}),
        ...(s.soraBlock !== undefined ? { soraBlock: s.soraBlock } : {}),
        ...(mw ? { motionStartSeconds: mw.motionStartSeconds, motionSeconds: mw.motionSeconds, spanOffset: mw.motionStartSeconds } : {}),
        ...(s.narrationRole !== undefined ? { narrationRole: s.narrationRole } : {}),
        ...(sceneSourceImageMeta[s.sceneNumber] ? { sourceImage: sceneSourceImageMeta[s.sceneNumber] } : {}),
      }};
    }));
    trace(`project_created id=${projectId} scenes=${planned.length} spans=${spanPlans.length}`);
    // A PLAN-ONLY LAUNCH STOPS HERE (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md): the plan
    // is stored on a draft row and NOTHING is rendered until the client approves the
    // exact words. A rendering launch (and every existing caller) is unchanged.
    if (creation.startRender && !input.planOnly) this.startRender(projectId, input.userId);
    return projectId;
  }

  /** START THE WORKER, AND NEVER LET ITS DEATH KEEP THE CLIENT'S QUOTA (owner, Nov 23:
   *  "IF a video fails for a client, their video count doesn't get reduced, especially
   *  if it doesn't run"). The worker settles its own receipt on every failure it can
   *  see (scene failures, a store failure, an assembly error), but a throw that escapes
   *  processProject — a crash before generation, a restart, a dependency failing on the
   *  way in — used to leave the submission receipt at payload.status='processing'
   *  forever, and the row kept spending a slot. It is settled here as a terminal
   *  failure with the reason, so the count releases immediately instead of waiting for
   *  the in-flight window to expire.
   *
   *  Shared by the one-shot launch (createProject) and the approved-plan render
   *  (renderApprovedProject), so both paths fail the same way. */
  private startRender(projectId: string, userId: string): void {
    void this.processProject(projectId, userId).catch(async (e:any)=>{
      trace(`worker_unhandled project=${projectId} error=${e?.message}`);
      const reason = e?.clientMessage || e?.message || 'The render stopped before it could finish';
      try {
        await db.update(schema.videoProjects).set({
          status: 'failed',
          metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, {}), { error: reason }),
          updatedAt: new Date(),
        }).where(eq(schema.videoProjects.id, projectId));
      } catch (projErr:any) {
        trace(`worker_unhandled_project_mark_failed project=${projectId} error=${projErr?.message}`);
      }
      await this.settleSubmissionReceipt(projectId, userId, { status: 'failed', error: reason });
    });
  }

  /**
   * PHASE 1 — THE PLAN, AND NOTHING ELSE (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md).
   *
   * Builds the plan, the scene durations, the client-copy fit, the dropped list and the
   * end-flash spec exactly as a launch does, stores them on a DRAFT project, and returns
   * the LITERAL strings the video will speak — read back off the scene rows the worker
   * will read, so the preview cannot describe a different script from the one that would
   * render. No image call, no voice call, no Veo call, no quota: a plan costs nothing.
   */
  async planProject(input: VideoProjectInput): Promise<{ projectId: string; status: 'awaiting-approval'; preview: ScriptPreview }> {
    const projectId = await this.createProject({ ...input, planOnly: true });
    const preview = await this.readScriptPreview(projectId, input.userId);
    return { projectId, status: 'awaiting-approval', preview };
  }

  /** The approved script of a planned project, read off the rows the worker reads. */
  async readScriptPreview(projectId: string, userId: string): Promise<ScriptPreview> {
    const [row] = await db.select().from(schema.videoProjects).where(and(
      eq(schema.videoProjects.id, projectId),
      eq(schema.videoProjects.userId, userId),
    )).limit(1);
    if (!row) {
      throw new PlanApprovalError('PROJECT_NOT_FOUND', 'I could not find that video.');
    }
    const meta = ((row.metadata as any) || {});
    const approved = meta.approvedPlan;
    if (!approved || !Array.isArray(approved.lines) || !approved.planHash) {
      throw new PlanApprovalError(
        'PLAN_NOT_APPROVED',
        'This video has no script to show yet, so nothing was made. Let me build the plan first — I will show you the exact lines before anything is rendered.',
      );
    }
    const scenes = await db.select().from(schema.videoScenes)
      .where(eq(schema.videoScenes.projectId, projectId))
      .orderBy(asc(schema.videoScenes.sceneNumber));
    const lines = scriptLinesFromScenes(scenes);
    const differs = approvedPlanDiffers(approved.lines as PlannedLine[], lines);
    if (differs) {
      // The stored script is not the plan on the row any more: show the truth, never the
      // record — a preview that lies about the words is worse than no preview.
      trace(`script_preview_differs project=${projectId} why=${differs}`);
    }
    return buildScriptPreview({
      projectId,
      durationSeconds: Number(approved.durationSeconds ?? meta.selectedDurationSeconds ?? 0),
      spokenLines: lines,
      sentences: Array.isArray(approved.sentences) ? approved.sentences : [],
      droppedLines: Array.isArray(approved.dropped) ? approved.dropped : [],
      silentScenes: Array.isArray(approved.silentScenes) ? approved.silentScenes : [],
      endFlash: (approved.endFlash ?? null) as EndFlashSpec | null,
      // CONDENSE TO FIT (owner, Dec 18): the preview says it shortened her script and shows
      // her original wording beside it.
      condensed: approved.condensed && Array.isArray(approved.condensed.lines)
        ? { lines: approved.condensed.lines as string[], original: Array.isArray(approved.condensed.original) ? approved.condensed.original as string[] : (Array.isArray(approved.sentences) ? approved.sentences : []), ...(Array.isArray(approved.condensed.trimmed) ? { trimmed: approved.condensed.trimmed } : {}) }
        : null,
      // THE CORRECTIONS SHE IS SHOWN: recorded on the row when the brief was planned,
      // stated in the same chat turn as the lines they correct.
      typoFixes: Array.isArray(meta.typoFixes?.fixes) ? meta.typoFixes.fixes : [],
      // WHAT THE VIDEO WILL ACTUALLY USE (owner, Dec 21): the platform stored from her
      // chat answer, and the look read off the plan's OWN scene rows the worker reads —
      // never the chat's promise.
      platforms: Array.isArray(meta.platforms) ? (meta.platforms as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim().length > 0) : [],
      look: plannedLookFromScenes(scenes as Array<{ sceneNumber?: number | null; visualPrompt?: string | null }>),
      // WHERE HER CAPTIONS SIT, read off the same plan record the render burns (owner, Dec 21).
      captions: (() => {
        const rec = normalizeCaptionsRecord(meta.captions);
        return rec ? captionsPlacementLabel(rec.placement) : null;
      })(),
    });
  }

  /**
   * PHASE 2 — RENDER THE APPROVED PLAN, UNCHANGED (owner, Dec 11).
   *
   * The worker reads the scene rows; this method proves those rows ARE the script the
   * client approved (same scenes, same lengths, same words — by fingerprint) BEFORE it
   * starts, and refuses instead of shipping a different video. Nothing here re-plans:
   * the planner is never called on this path.
   */
  async renderApprovedProject(projectId: string, userId: string): Promise<{ projectId: string; status: 'processing' }> {
    const [row] = await db.select().from(schema.videoProjects).where(and(
      eq(schema.videoProjects.id, projectId),
      eq(schema.videoProjects.userId, userId),
    )).limit(1);
    if (!row) {
      throw new PlanApprovalError('PROJECT_NOT_FOUND', 'I could not find that video.');
    }
    const meta = ((row.metadata as any) || {});
    const approved = meta.approvedPlan;
    if (!approved || !Array.isArray(approved.lines) || !approved.planHash) {
      throw new PlanApprovalError(
        'PLAN_NOT_APPROVED',
        'There is no approved script on this video, so I did not render anything. I will show you the exact lines first, and nothing is made until you approve them.',
      );
    }
    if (row.status === 'generating' || row.status === 'assembling') {
      throw new PlanApprovalError(
        'PLAN_ALREADY_RENDERING',
        'This video is already being made from your approved script. I will show it to you as soon as it is ready.',
      );
    }
    const scenes = await db.select().from(schema.videoScenes)
      .where(eq(schema.videoScenes.projectId, projectId))
      .orderBy(asc(schema.videoScenes.sceneNumber));
    const current = scriptLinesFromScenes(scenes);
    const differs = approvedPlanDiffers(approved.lines as PlannedLine[], current)
      ?? (planHash(current) !== String(approved.planHash) ? 'the script fingerprint changed' : null);
    if (differs) {
      trace(`render_refused_plan_changed project=${projectId} why=${differs} — nothing was bought`);
      throw new PlanApprovalError(
        'PLAN_CHANGED',
        `The script I would render is not the one you approved (${differs}), so I stopped instead of making a different video. Nothing was made. Shall I show you the new lines to approve?`,
      );
    }
    const approvedAt = new Date().toISOString();
    await db.update(schema.videoProjects).set({
      status: 'generating',
      metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, meta), {
        approvedPlan: { ...approved, status: 'approved', approvedAt },
      }),
      updatedAt: new Date(),
    }).where(eq(schema.videoProjects.id, projectId));
    trace(`render_approved project=${projectId} scenes=${current.length} hash=${String(approved.planHash).slice(0, 12)} — rendering the approved script unchanged`);
    this.startRender(projectId, userId);
    return { projectId, status: 'processing' };
  }

  /** Write the failed row for a $0 pre-flight refusal, with the reason on it.
   *  Best-effort by design: a database problem must never turn a $0 refusal into an
   *  error that carries no reason, so it is traced and the typed error is thrown
   *  anyway. No scene row, no receipt, no quota. */
  private async recordPreflightFailure(
    projectId: string,
    input: VideoProjectInput,
    mode: 'faceless'|'scene',
    preflight: CostPreflightResult,
    chatTurns: VideoChatTurn[] = [],
    selections?: VideoSelections,
    awaitingAnswer = false,
  ): Promise<void> {
    try {
      await db.insert(schema.videoProjects).values({
        id: projectId,
        userId: input.userId,
        title: (input.title || input.idea || '').slice(0, 80),
        status: 'failed',
        totalDuration: 0,
        sceneCount: 0,
        script: [],
        metadata: {
          mode,
          failureCode: COST_PREFLIGHT_FAILED_CODE,
          error: preflight.reason,
          costPreflight: { check: preflight.check, reason: preflight.reason, spentUsd: 0, paidCalls: 0 },
          // THE REFUSAL SPEAKS IN THE CHAT (owner, 23 Nov): the turn we wrote, whether it
          // is waiting for her answer, and her selections, so the next attempt can pick
          // the whole conversation up instead of starting again from nothing.
          ...(chatTurns.length
            ? { chat: chatMetadata({ turns: chatTurns, awaitingAnswer, selections }) }
            : {}),
        },
      });
    } catch (err: any) {
      trace(`cost_preflight_row_failed project=${projectId} error=${err?.message || err}`);
    }
  }

  /**
   * THE CHAT THIS REQUEST IS REPLYING TO (owner, 23 Nov). Two ways in:
   *   • the client names the refused attempt (`replyToProjectId`) — exact, always used;
   *   • otherwise the latest refused attempt for THIS user that is still waiting for an
   *     answer, and only when this request carries a NEW client turn — i.e. she actually
   *     replied. A new, unrelated launch is never handed an old question.
   * Best-effort by design: a database problem must never stop a video from being made.
   */
  private async loadPriorChat(input: VideoProjectInput): Promise<StoredVideoChat | null> {
    try {
      if (input.replyToProjectId) {
        const [row] = await db.select().from(schema.videoProjects)
          .where(and(eq(schema.videoProjects.id, input.replyToProjectId), eq(schema.videoProjects.userId, input.userId)))
          .limit(1);
        return storedChatFromMetadata((row as any)?.metadata);
      }
      const rows = await db.select().from(schema.videoProjects)
        .where(and(eq(schema.videoProjects.userId, input.userId), eq(schema.videoProjects.status, 'failed')))
        .orderBy(desc(schema.videoProjects.updatedAt))
        .limit(10);
      const incomingUsers = (input.conversation || []).filter((m) => m && m.role === 'user' && typeof m.content === 'string');
      const lastUser = incomingUsers.length ? String(incomingUsers[incomingUsers.length - 1].content).trim() : '';
      for (const row of rows) {
        const chat = storedChatFromMetadata((row as any)?.metadata);
        if (!chat?.awaitingAnswer) continue;
        const at = new Date((row as any).updatedAt || 0).getTime();
        if (!Number.isFinite(at) || Date.now() - at > PRIOR_CHAT_WINDOW_MS) continue;
        if (!lastUser) continue;
        // Only a turn she has NOT already said counts as an answer.
        const known = new Set(chat.turns.filter((t) => t.role === 'user').map((t) => t.content.trim()));
        if (known.has(lastUser)) continue;
        return chat;
      }
      return null;
    } catch (err: any) {
      trace(`prior_chat_lookup_failed user=${input.userId} error=${err?.message || err}`);
      return null;
    }
  }

  /**
   * BRACKET THE RENDER (owner, 23 Nov — the voice picker's samples are paid
   * calls). The voice-sample route refuses while a video is being rendered: a
   * sample must never be bought out of a render's window, and its cost must stay
   * separable from a video's. The bracket is the wrapper below so the 200-line
   * body stays untouched and every exit (throw included) closes it.
   */
  async processProject(projectId:string,userId:string,skipGeneration=false):Promise<void> {
    beginRenderRun();
    try {
      return await this.processProjectInner(projectId, userId, skipGeneration);
    } finally {
      endRenderRun();
    }
  }
  private async processProjectInner(projectId:string,userId:string,skipGeneration=false):Promise<void> {
    const scenes=await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId,projectId)).orderBy(asc(schema.videoScenes.sceneNumber));
    trace(`worker_start project=${projectId} scenes=${scenes.length}`);
    // A NEW RUN STARTS WITH A CLEAN SPEND LEDGER: the gate stops spending within ONE
    // run, so a client's retry (or a single-scene regeneration) is a new attempt, not
    // a continuation of the run that failed.
    clearPaidFailure(projectId);
    // Pull the project's voiceover selection (persisted by createProject) so scene
    // narration is voiced with the user's gender/tone instead of a hardcoded alloy.
    const [projectRow] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
    const pmeta = ((projectRow?.metadata as any) || {});
    // THE LENGTH THE CLIENT SELECTED (owner, 23 Nov) — persisted by createProject so
    // the worker can hold the FINISHED file to it. Legacy rows predate the field: the
    // planned delivered length is the same number the plan was built to, and 30 is the
    // product default. Never silently a 30 for a 10s selection.
    const selectedDurationSeconds = (() => {
      const chosen = Number(pmeta.selectedDurationSeconds);
      if (Number.isFinite(chosen) && chosen > 0) return chosen;
      const planned = Number(pmeta.plannedDurationSeconds);
      if (Number.isFinite(planned) && planned > 0) return planned;
      return 30;
    })();
    // FACELESS MOTION (owner, Nov 10): Faceless now runs the Veo pre-pass too, and
    // its failure policy is deliberately DIFFERENT from Scene's — see the pre-pass
    // catch below (fail SOFT: the still, stated, never a dead project).
    const mode = pmeta.mode === 'faceless' ? 'faceless' : 'scene';
    // THE CAST THE PLAN NAMED (owner, Nov 30 2026) — read back from the project, so a
    // resumed render or a single-scene regeneration draws the same person too.
    const cast: SceneCast | null = parseStoredCast((pmeta as any).cast);
    const voice = pmeta.voice as 'female' | 'male' | 'none' | undefined;
    const tone = pmeta.tone as 'enthusiastic' | 'calm' | 'serious' | 'warm' | 'auto' | undefined;
    // MOOD REACHES THE VOICE (owner Nov 12): the picked mood must be HEARD, not
    // just written into the planner prompt. generateSceneAudio derives the
    // delivery tone from it when the client left tone on auto (explicit tone wins).
    const mood = typeof pmeta.mood === 'string' && pmeta.mood.trim() !== '' ? pmeta.mood : undefined;
    // THE PICKED VOICE (owner, 23 Nov): persisted by createProject as `voiceId`.
    // Only a voice in the catalogue is honoured — a stray value can never reach a
    // paid call (the launch routes already answer 400 for one).
    const voiceId: GptAudioVoice | undefined = isCatalogueVoice(pmeta.voiceId) ? pmeta.voiceId : undefined;
    const sourceImages: string[] = Array.isArray(pmeta.sourceImages)
      ? pmeta.sourceImages.filter((u: any) => typeof u === 'string' && u.length > 0)
      : [];
    // UPLOADED PHOTO (owner Oct 30): re-sign the stored R2 link before use — a
    // presigned URL expires after ~1h and a resumed/regenerated project would
    // otherwise hand the image model a dead link (the same silent-drop bug).
    const heroSourceRaw = sourceImages[0];
    const heroSource = heroSourceRaw ? await refreshR2Url(heroSourceRaw) : undefined;
    const sourceImagePlacement = normalizeSourceImagePlacement(pmeta.sourceImagePlacement);
    const sourceImageTargetScenes = heroSource
      ? scenesForSourceImagePlacement(sourceImagePlacement, scenes.map((sc: any) => ({ sceneNumber: sc.sceneNumber, duration: sc.duration })))
      : [];
    if (heroSource) {
      trace(`source_image_resolved project=${projectId} mode=${sourceImagePlacement?.mode || 'default'} scenes=[${sourceImageTargetScenes.join(',')}]`);
    }
    // RENDER #5 PREP (owner script): the owner's dictated narrationScript is
    // AUTHORITATIVE verbatim copy — never substituted by the hygiene guard
    // (allowPlanSpeak, mirroring LINE_CHANGE) and read at a naturally brisk pace
    // (tighten pauses, never words) so all 8 lines land inside the band.
    const hasNarrationOverride = Array.isArray((pmeta.narrationOverride as any)?.script) && (pmeta.narrationOverride as any).script.length > 0;
    const voiceOpts: SceneAudioVoiceOpts = { allowPlanSpeak: hasNarrationOverride, allowLinkInBio: pmeta.linkInBioAllowed === true, brisk: hasNarrationOverride, mood, voiceId };
if (!skipGeneration) {
      // THE ANCHOR SCENE IS DRAWN FIRST (owner, Nov 30 2026 — "once it's created, it
      // should relay that photo so that same person is in the other part that matters").
      // The plan marks the scene whose still DEFINES the cast; it is rendered here,
      // before any other still or take is bought, and its picture is then handed to
      // every other scene's image call as a reference image and seeds the Veo call.
      // If it cannot be drawn, the video STOPS: drawing the rest from words alone would
      // put a different person in every scene, which is the defect this is for.
      let castRef: CastRender | null = null;
      if (cast) {
        const anchorScene = scenes.find((sc: any) => sc.sceneNumber === cast.anchorScene);
        try {
          if (!anchorScene) throw new Error(`the plan's anchor scene ${cast.anchorScene} has no scene row`);
          const anchorPath = await withDeadline(
            this.renderCastAnchorStill(anchorScene, projectId, sourceImageTargetScenes.includes(cast.anchorScene) ? heroSource : undefined, userId, cast),
            SCENE_DEADLINE_MS,
            `Cast anchor still (scene ${cast.anchorScene})`,
          );
          castRef = { ...cast, anchorPath };
          trace(`cast_anchor_ready project=${projectId} scene=${cast.anchorScene} characters=${cast.characters.length} still=${path.basename(anchorPath)}`);
          // The path is stored so a resume / regeneration reuses the SAME face instead
          // of drawing a new one.
          try {
            const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
            const meta = ((row?.metadata as any) || {});
            await db.update(schema.videoProjects)
              .set({ metadata: { ...meta, castAnchor: { sceneNumber: cast.anchorScene, path: anchorPath } }, updatedAt: new Date() })
              .where(eq(schema.videoProjects.id, projectId));
          } catch { /* best-effort: the run still has the path in memory */ }
        } catch (anchorErr: any) {
          const why = `The person in this video could not be established: ${anchorErr?.message || anchorErr}`;
          trace(`cast_anchor_failed project=${projectId} scene=${cast.anchorScene} error=${anchorErr?.message || anchorErr} — no other scene is drawn, because a new person per scene is worse than no video`);
          try {
            await db.update(schema.videoProjects).set({
              status: 'failed',
              metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, pmeta), {
                error: why,
                castAnchorFailed: { sceneNumber: cast.anchorScene, error: String(anchorErr?.message || anchorErr) },
              }),
              updatedAt: new Date(),
            }).where(eq(schema.videoProjects.id, projectId));
          } catch { /* the throw below is the report */ }
          throw new Error(why);
        }
      }
      // VEO SPAN PRE-PASS (owner Sep 18 — Sora → Veo Lite): generate ONE Veo call PER
      // motion WINDOW before the scene loop (Lite caps a call at 6s — enum 4|6|8), then
      // each motion scene consumes its own already-window-sliced take (veoWindowReady —
      // no shared-span re-slicing). Total paid motion was capped at planning time
      // (capVeoMotionWindows → 2 windows ≈ $0.60 for a 30s video). EXACTLY-ONCE per
      // window: the operation name is persisted in metadata.veoJobs BEFORE polling and
      // retries resume the SAME operation — never a second paid POST. Serialized per
      // span; a window take failure fails its scene FAST (predictable spend). Legacy
      // projects (no persisted `spans` metadata) skip this entirely and keep the old
      // per-scene path (which is also Veo now — see processScene).
      const spanPlans: SoraSpan[] = Array.isArray(pmeta.spans) ? pmeta.spans : [];
      const takeRegistry = new Map<number, string>();
      const failedSpanSceneIds = new Set<string>();
      // Context the motion pre-pass needs per scene: the scene row (its visual
      // prompt) and the ONE uploaded photo this scene is allowed to use.
      const sceneByNumber = new Map<number, any>(scenes.map((s: any) => [s.sceneNumber, s]));
      const stillSourceFor = (sceneNumber: number): string | undefined =>
        sourceImageTargetScenes.includes(sceneNumber) ? heroSource : undefined;
      for (const span of spanPlans) {
        // A WINDOW'S TAKE LANDS THE MOMENT THAT WINDOW FINISHES (defect A1). The
        // registry used to be filled only once the WHOLE span resolved, so one slow
        // window threw away every take the span had already PAID for — and both
        // Faceless windows live in one span, so that was the normal case, not an
        // edge. The deadline does not cancel work in flight either, so the abandoned
        // promise kept polling and later recorded the cost: the ledger said $0.48 on
        // a video with no motion at all.
        const lostWindows: Array<{ sceneNumber: number; reason: string }> = [];
        try {
          await withDeadline(
            this.generateVeoTakes(span, projectId, userId, heroSource, sceneByNumber, stillSourceFor, mode === 'faceless', {
              onTake: (sceneNumber, takePath) => takeRegistry.set(sceneNumber, takePath),
              // JOIN STEERING is Scene's join: Faceless dissolves (xfade) and never
              // reads a lastFrame, so it must not send one (defect A5).
              joinSteersLastFrame: mode !== 'faceless',
            }, castRef),
            veoPrepassDeadlineMs(),
            `Veo motion windows ${span.soraBlock}`,
          );
          trace(`veo_windows_ready project=${projectId} block=${span.soraBlock} scenes=[${span.sceneNumbers.join(',')}] windows=${takeRegistry.size}`);
        } catch (spanError: any) {
          // ONLY THE WINDOWS WITH NO TAKE ARE LOST. A window that already finished is
          // in takeRegistry and keeps its motion; each lost window is named, with the
          // reason, on its own scene record.
          for (const n of span.sceneNumbers) {
            if (!takeRegistry.has(n)) lostWindows.push({ sceneNumber: n, reason: String(spanError?.message || spanError) });
          }
          trace(`veo_window_takes_failed project=${projectId} block=${span.soraBlock} kept=[${[...takeRegistry.keys()].join(',')}] lost=[${lostWindows.map(l => l.sceneNumber).join(',')}] error=${spanError?.message}`);
          if (mode === 'faceless') {
            // FACELESS FAILS SOFT (owner, Nov 10) — a deliberate change from Scene,
            // where a missing motion take fails the scene and the whole project.
            // For Faceless that is wrong: the owner has already paid for the OTHER
            // window and would get nothing. The failed window uses its still, the
            // video still finishes, and the reason is STATED on the scene and rolled
            // up onto the project. This is not the silent template substitution the
            // owner banned — the substitution is named.
            for (const lost of lostWindows) {
              const sc = sceneByNumber.get(lost.sceneNumber);
              if (sc?.id) await this.recordMotionFallback(sc.id, lost.reason);
            }
            continue;
          }
          // SCENE MODE: A LOST WINDOW ABANDONS THE RENDER, so it is recorded — no
          // still, narration or further Veo window is bought for this video. Faceless
          // deliberately fails SOFT above (owner, Nov 10) and does NOT record: its
          // remaining stills and narration are the video FINISHING, not spend after a
          // failure. (Item 3 of the cost brief would change that; it is not in force.)
          notePaidFailure(projectId, 'veo', String(spanError?.message || spanError));
          const ids = lostWindows
            .map(l => sceneByNumber.get(l.sceneNumber)?.id)
            .filter((id: any): id is string => Boolean(id));
          for (const id of ids) failedSpanSceneIds.add(id);
          for (const id of ids) {
            await db.update(schema.videoScenes).set({
              status: 'failed',
              // The REAL reason (our credentials vs the missing service account vs a
              // retired model vs a rejected input image) reaches the scene record.
              metadata: mergeCompletionMetadata(await liveSceneMetadata(id, {}), { error: `Veo motion window failed: ${spanError?.message}` }),
              updatedAt: new Date(),
            }).where(eq(schema.videoScenes.id, id));
          }
        }
      }
      // Never let a provider call leave a scene in `generating` forever. Railway can
      // keep an outbound request alive longer than the handler; enforce a deadline at
      // the worker boundary (7 min per scene — image gen up to 3 min + gpt-audio +
      // R2 uploads observed at ~5.5 min for still+narration; Sora polls up to ~5 min).
      // Scenes are generated with bounded parallelism (SCENE_CONCURRENCY) so a
      // 5-min/30–60-scene video never fires that many concurrent Sora/image/gpt-audio
      // calls at once (rate limits, cost spike, memory). Preserves the prior
      // all-settled semantics (fulfilled/rejected per scene) so rejection handling below
      // is unchanged.
      const outcomes = await mapLimit(scenes, SCENE_CONCURRENCY, async (scene: any) => {
        if (failedSpanSceneIds.has(scene.id)) return { status: 'fulfilled' as const }; // window take failed → already marked failed
        // NO FURTHER PAID CALL AFTER THE FIRST PAID FAILURE (item 2). A scene that has
        // not started yet is failed with the recorded reason instead of being bought;
        // `paidCall` inside processScene is the backstop for the scenes already in
        // flight in this wave.
        if (!paidCallAllowed(projectId)) {
          const failure = paidFailureFor(projectId);
          const why = `Not generated — ${failure?.reason || 'an earlier step in this video failed'}`;
          trace(`scene_blocked_after_paid_failure project=${projectId} scene=${scene.sceneNumber} reason=${failure?.reason || 'earlier failure'}`);
          await db.update(schema.videoScenes).set({
            status: 'failed',
            metadata: mergeCompletionMetadata(await liveSceneMetadata(scene.id, {}), { error: why }),
            updatedAt: new Date(),
          }).where(eq(schema.videoScenes.id, scene.id));
          return { status: 'fulfilled' as const };
        }
        try {
          const takePath = takeRegistry.get(scene.sceneNumber);
          // Only the placement target(s) get the uploaded photo — never every scene.
          const sceneSourceImage = sourceImageTargetScenes.includes(scene.sceneNumber) ? heroSource : undefined;
          await withDeadline(this.processScene(scene, userId, voice, tone, sceneSourceImage, takePath, voiceOpts, mode, castRef), SCENE_DEADLINE_MS, `Scene ${scene.sceneNumber}`);
          return { status: 'fulfilled' as const };
        } catch (reason) {
          return { status: 'rejected' as const, reason };
        }
      });
      const rejected = outcomes.filter(o => o.status === 'rejected').length;
      if (rejected) {
        trace(`scene_queue_rejections project=${projectId} count=${rejected}`);
        // A timed-out provider call may still be in flight; persist a terminal state
        // now so polling can never report a permanently generating scene. Scope to
        // non-completed scenes only — never clobber a scene that already finished.
        // MERGE into each scene's live metadata (never wipe in-progress job refs).
        const timedOutRows = await db.select().from(schema.videoScenes).where(and(
          eq(schema.videoScenes.projectId, projectId),
          or(
            eq(schema.videoScenes.status, 'generating'),
            eq(schema.videoScenes.status, 'pending'),
          ),
        ));
        for (const tRow of timedOutRows) {
          await db.update(schema.videoScenes).set({
            status: 'failed',
            metadata: mergeCompletionMetadata(await liveSceneMetadata(tRow.id, {}), { error: 'Scene generation timed out after 7 minutes' }),
            updatedAt: new Date(),
          }).where(eq(schema.videoScenes.id, tRow.id));
        }
      }
    }
    // NEVER FAIL SILENTLY (owner Oct 30): if the client uploaded a photo, the
    // project records whether it actually reached the image model and, when it
    // did not, exactly why — so a video that dropped its photo is identifiable
    // after the fact instead of looking like a design choice.
    if (heroSource) {
      await this.recordSourceImageOutcome(projectId, sourceImageTargetScenes, pmeta);
    }
    // FACELESS FAIL-SOFT ROLL-UP (owner, Nov 10): name the windows that lost their
    // motion ON THE PROJECT, so "this video has 14s of motion, not 16s, and here is
    // which window and why" is answerable from the record instead of invisible.
    if (mode === 'faceless') await this.recordMotionFallbacks(projectId);
    const complete=await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId,projectId)).orderBy(asc(schema.videoScenes.sceneNumber));
    if (complete.some(s=>s.status!=='completed')) {
      const failedCount = complete.filter(s=>s.status==='failed').length;
      await db.update(schema.videoProjects).set({
        status:'failed',
        metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, pmeta), { failedSceneCount: failedCount, totalScenes: complete.length }),
        updatedAt:new Date()
      }).where(eq(schema.videoProjects.id,projectId));
      await this.settleSubmissionReceipt(projectId, userId, {
        status: 'failed',
        error: `${failedCount} of ${complete.length} scenes could not be rendered — this video was not delivered`,
      });
      return;
    }

    // NARRATION OVERRUN IS FITTED, NOT EXTENDED (owner, 23 Nov). The growth passes
    // below widen a scene window so no spoken word is cut — that is right, but it also
    // used to make the VIDEO longer than the length the client selected. Every growth
    // is recorded here and the finished file is fitted back onto her selection before
    // it is uploaded (`fitDeliveredFileToSelection`).
    const narrationOverrun: Array<{ scene: number; plannedSeconds: number; grownSeconds: number }> = [];
    // THE NARRATION FILE PER SCENE, kept for the QC gate: when the delivered file
    // loses its sound, the cheapest repair is to re-mux these exact files — so the
    // gate must be able to name them instead of guessing.
    const narrationByScene: Array<{ sceneNumber: number; path: string }> = [];
    // ONE work dir for narration audio, shared by the growth pass and the assembly
    // loop below, so the same file is resolved (and, from R2, downloaded) once.
    const narrationWorkDir = path.join(process.cwd(), 'temp', 'scene-projects', projectId, 'narration');
    // MEASURED-TRUTH WINDOW GROWTH (task 42ff404a — owner Faceless 2bd309e3
    // tripped NARRATION_OVERLAP_INVARIANT: track=4 start=24095ms <
    // prevSpeechEnd=24354ms — the live planner sizes windows from the word-count
    // estimate but real GPT-audio narration is longer). Now that every scene's
    // narration audio exists locally, MEASURE each scene's true speech end (the
    // SAME -44dBFS back-scan the assembly invariant uses — deterministic, zero
    // paid calls) and grow each window to max(planned, measured + margin) so the
    // narration fits with >=400ms headroom. The video total grows as needed
    // (render #8 precedent 33.267s vs 30s nominal); the fail-closed invariant
    // below stays as the final guard but becomes unreachable for normal
    // dictation. Best-effort: a measurement failure keeps the planned window.
    try {
      const sceneRowsAny = complete as any[];
      // MEASURED FROM WHATEVER ACTUALLY RESOLVES (owner audit, Nov 11): this pass
      // used to read ONLY `metadata.audioLocalPath` + fs.existsSync, while the
      // assembly resolves the same narration from R2 as a fallback. After a restart
      // or any temp wipe the narration still PLAYED but the window was never grown —
      // the speech was cut mid-sentence, with nothing but a `..._skip` line in the
      // trace. The growth pass now uses the SAME resolver the assembly uses, in the
      // SAME work dir, so a file fetched from storage is fetched once and reused.
      const measuredEnds: Array<number | null | undefined> = [];
      for (const sc of sceneRowsAny) {
        const resolvedNarration = await resolveSceneNarrationAudio({
          sceneId: sc.id,
          sceneNumber: Number(sc.sceneNumber),
          liveMetadata: await liveSceneMetadata(sc.id, {}),
          audioUrl: sc.audioUrl,
          workDir: narrationWorkDir,
        });
        if (!resolvedNarration) { measuredEnds.push(null); continue; }
        const ms = measureTrueSpeechEndMs(resolvedNarration.path);
        measuredEnds.push(ms > 0 ? ms : null);
        if (resolvedNarration.source === 'downloaded') {
          trace(`narration_measured_from_storage project=${projectId} scene=${sc.sceneNumber} speechEnd=${ms}ms`);
        }
      }
      const sizing = growSceneWindowsToMeasured(complete, measuredEnds);
      if (sizing.grown.length) {
        const byScene = new Map(sizing.scenes.map((s) => [s.sceneNumber, s.duration]));
        for (const sc of complete) {
          const nd = byScene.get(sc.sceneNumber);
          if (typeof nd === 'number' && nd !== (sc.duration ?? null)) {
            narrationOverrun.push({ scene: Number(sc.sceneNumber), plannedSeconds: Number(sc.duration) || 0, grownSeconds: nd });
            sc.duration = nd;
          }
        }
        for (const [sceneNumber, duration] of byScene) {
          await db.update(schema.videoScenes)
            .set({ duration, updatedAt: new Date() })
            .where(and(eq(schema.videoScenes.projectId, projectId), eq(schema.videoScenes.sceneNumber, sceneNumber)));
        }
        trace(`measured_narration_windows project=${projectId} grown=[${sizing.grown.join(',')}]`);
      }
    } catch (measureErr: any) {
      trace(`measured_narration_windows_skip project=${projectId} error=${measureErr?.message}`);
    }
    // Transition to assembling
    await db.update(schema.videoProjects).set({status:'assembling',updatedAt:new Date()}).where(eq(schema.videoProjects.id,projectId));
    trace(`assembling_start project=${projectId}`);

    try {
      const dir=path.join(process.cwd(),'temp','scene-projects',projectId); fs.mkdirSync(dir,{recursive:true});
      const clips:string[]=[];
      const lastSceneNumber = complete.length ? complete[complete.length - 1].sceneNumber : -1;
      // Ken Burns continuity state (threaded across consecutive still scenes; see
      // the renderClip call below — SEAMLESS STITCHING, owner Sep 17).
      let kbCam: number | null = null;
      let kbStillIndex = 0;
      let kbPrevDir: KenBurnsDirection | null = null;
      // NARRATION IS RESOLVED PER SCENE, AT ASSEMBLY TIME (owner Nov 4 launch
      // render): the old loop read `metadata.audioLocalPath` off the scene list it
      // had in hand, so a scene whose audio was written later — or whose temp file
      // did not survive a restart — was rendered SILENT while its narration MP3 sat
      // right next to it. A silent clip is not a recoverable detail: it is the whole
      // product. Each scene's audio is therefore re-resolved from the LIVE row here,
      // and a scene that should speak but has no audio FAILS the render loudly
      // instead of shipping silence.
      const missingNarration: number[] = [];
      const missingSceneFiles: number[] = [];
      for (const scene of complete) {
        const liveMeta = await liveSceneMetadata(scene.id, {});
        const local=String(liveMeta.localPath||'');
        // A VANISHED SCENE IS A FAILED DELIVERY (owner audit, Nov 11): this used to
        // log `scene_missing_local` and `continue`, so the beat AND its narration
        // left the video and the client was handed a shorter file marked
        // `completed`. It is recorded here and thrown below, naming the scene.
        if(!local||!fs.existsSync(local)) { trace(`scene_missing_local project=${projectId} scene=${scene.sceneNumber} path=${local}`); missingSceneFiles.push(scene.sceneNumber); continue; }
        const clip=path.join(dir,`scene-${scene.sceneNumber}.mp4`);
        const narration = await resolveSceneNarrationAudio({
          sceneId: scene.id,
          sceneNumber: scene.sceneNumber,
          liveMetadata: liveMeta,
          audioUrl: (scene as any).audioUrl,
          workDir: narrationWorkDir,
        });
        const audioLocal = narration?.path || '';
        if (!audioLocal && shouldGenerateSceneNarration(scene.narration, voice)) missingNarration.push(scene.sceneNumber);
        // Every scene is rendered through renderClip so the delivered clip is
        // exactly scene.duration seconds: stills loop to length, and motion clips
        // use `-stream_loop -1` to pad short Sora shots up to their target (the
        // copyFileSync shortcut below was removed because it shipped raw Sora clips
        // at their native short length — the root cause of ~35% duration under-delivery).
        // Ken Burns (slow zoompan) applies to EVERY still scene — Faceless by design and
        // Scene's gpt-image scenes (mirroring the owner-approved Faceless look). Motion
        // (Sora) scenes are NOT Ken Burns'ed — they carry real motion already.
        // SEAMLESS STITCHING (owner Sep 17): thread a CONTINUOUS zoom across
        // consecutive stills — each still starts at the previous still's end zoom
        // (capped 1.30) and pushes in ~0.10 more, with the SAME direction. The
        // camera never "snaps back" to 1.0 at a cut; a motion scene in between
        // resets the camera (new shot, no continuity to preserve).
        const sceneAudio = audioLocal && fs.existsSync(audioLocal) ? audioLocal : undefined;
        if (sceneAudio) narrationByScene.push({ sceneNumber: Number(scene.sceneNumber), path: sceneAudio });
        const kbOpts: any = { kenburns: scene.visualType === 'still' };
        // RENDER #8 SCREEN-FIT (owner ADJUST #3): real screenshot stills (direct
        // image URL visualPrompt) fill the frame (cover) instead of letterboxing.
        if (scene.visualType === 'still' && pmeta.stillCoverFit && isDirectImageUrl(String(scene.visualPrompt || ''))) {
          kbOpts.stillCoverFit = true;
        }
        if (scene.visualType === 'still') {
          const nextStart = kbCam === null ? 1.0 : Math.min(kbCam, 1.30);
          const nextEnd = Math.min(1.30, nextStart + 0.10);
          kbOpts.kenburnsStartZoom = nextStart;
          kbOpts.kenburnsEndZoom = nextEnd;
          // THE STILL REALLY PANS (owner brief, Nov 30 — defect B): the move is
          // chosen per still instead of being pinned to 'zoom-in' for the whole run.
          const move = kenBurnsMoveForStill(kbStillIndex, kbPrevDir, nextEnd - nextStart > 1e-6);
          kbOpts.kenburnsDir = move;
          kbPrevDir = move;
          kbStillIndex += 1;
          kbCam = nextEnd;
        } else {
          kbCam = null; // Sora motion scene = fresh camera for the next still run
          kbPrevDir = null;
        }
        // RENDER #5 PREP (owner ADJUST — "video cut short at the end"): the FINAL
        // scene's video is padded (tpad still-hold) to cover the full narration end
        // — renderClip extends the window to the TTS audio's natural end, so the
        // last spoken word is always fully audible. Delivered length stays in the
        // 29.5–30.5s band because the planner sized scenes ≥ the narration rooms
        // (tighten pauses, never words).
        kbOpts.padVideoToAudio = !!sceneAudio && scene.sceneNumber === lastSceneNumber;
        // ── NARRATION IS NEVER CUT MID-SENTENCE (owner audit, Nov 11) ──────────
        // renderClip fits the narration into the window with `atrim`, so a window
        // shorter than the speech silently loses the end of the sentence. The last
        // scene is already protected (padVideoToAudio makes the narration the timing
        // authority); every other scene is measured here against the window it is
        // about to be fitted into and the window is GROWN to hold the whole sentence
        // (grow-only, the same precedent as the measured-truth growth above). If the
        // speech still cannot fit, the delivery fails naming the scene.
        if (sceneAudio && !kbOpts.padVideoToAudio) {
          const speechEndMs = measureTrueSpeechEndMs(sceneAudio) || Math.round(probeDuration(sceneAudio) * 1000);
          const windowMs = Math.round((Number(scene.duration) || 3) * 1000);
          if (speechEndMs > windowMs) {
            const grownSeconds = Math.max(3, Math.ceil((speechEndMs + MEASURED_NARRATION_MARGIN_MS) / 1000));
            scene.duration = grownSeconds;
            narrationOverrun.push({ scene: Number(scene.sceneNumber), plannedSeconds: windowMs / 1000, grownSeconds });
            await db.update(schema.videoScenes).set({ duration: grownSeconds, updatedAt: new Date() }).where(eq(schema.videoScenes.id, scene.id));
            trace(`scene_window_grown_at_assembly project=${projectId} scene=${scene.sceneNumber} speechEnd=${speechEndMs}ms planned=${windowMs}ms grown=${grownSeconds}s`);
            if (speechEndMs > grownSeconds * 1000) {
              throw new Error(
                `SCENE_NARRATION_TRUNCATED scene=${scene.sceneNumber} — the narration runs to ${speechEndMs}ms but its window can only hold ${grownSeconds}s. Refusing to deliver a sentence cut mid-word.`,
              );
            }
          }
        }
        // ── C1: A GROWN MOTION WINDOW IS RE-FITTED, NEVER REPLAYED ─────────────
        // `growSceneWindowsToMeasured` above can widen a motion scene AFTER its take
        // was fitted to the planned window, and renderClip's `-stream_loop 1` then
        // restarts the clip at frame 0 mid-motion: the picture jumps back to its
        // opening frame. Re-run the SAME fit the take already used (speed/slow, never
        // pad) so the motion stays continuous across the whole window. Only when the
        // take genuinely cannot reach the new length without looping (past
        // MAX_TAKE_STRETCH_RATIO) does the remainder hold its LAST frame.
        if (scene.visualType !== 'still') {
          const targetSeconds = Number(scene.duration) || 3;
          const haveSeconds = probeDuration(local);
          if (haveSeconds > 0 && haveSeconds < targetSeconds - 0.05) {
            // THE CAP IS MEASURED FROM THE TAKE, NOT FROM THE FITTED CLIP: the window
            // path already stretched this take to min(slot, billed × cap), so
            // stretching `haveSeconds` again would compound past the cap (8s → 10s →
            // 12.5s = 1.56x). The billed take length is the honest base.
            const takeSeconds = Number(liveMeta.motionSeconds) > 0
              ? Number(liveMeta.motionSeconds)
              : haveSeconds;
            const reachable = cappedTakeFitSeconds(targetSeconds, takeSeconds);
            await fitClipToDuration(local, reachable);
            if (reachable < targetSeconds - 0.05) kbOpts.freezeTail = true;
            trace(`motion_window_refit project=${projectId} scene=${scene.sceneNumber} have=${haveSeconds.toFixed(2)}s window=${targetSeconds}s fitted=${reachable.toFixed(2)}s freeze=${Boolean(kbOpts.freezeTail)}`);
          }
        }
        // ── C2: THE FADE-UP FROM BLACK IS A SCENE-ENTRY NICETY, NEVER THE ENDING ─
        // Decided by POSITION in the timeline, deterministically: only the video's
        // FIRST scene may fade up from black, and never when that scene is also the
        // ending. A motion scene whose predecessor already carried the picture must
        // not fade in, and the closing shot — which is a motion scene, so
        // `padVideoToAudio` is true — must never start as black.
        kbOpts.sceneEntryFadeIn = clips.length === 0 && scene.sceneNumber !== lastSceneNumber;
        await renderClip(local,clip,scene.duration||3,sceneAudio,kbOpts);
        clips.push(clip);
      }
      if (missingSceneFiles.length) {
        // LOUD, NOT SILENT: the picture for these scenes is not on disk, so that beat
        // and its narration cannot be in the video. A shorter video that looks
        // finished is the most expensive possible outcome — fail and say which scene.
        throw new Error(
          `SCENE_FILE_MISSING scenes=[${missingSceneFiles.join(',')}] — the picture for scene ${missingSceneFiles.join(', ')} is not on disk, so that beat and its narration cannot be in the video. Refusing to deliver a video that is quietly missing ${missingSceneFiles.length === 1 ? 'a scene' : `${missingSceneFiles.length} scenes`}.`,
        );
      }
      if (clips.length === 0) throw new Error('No scene clips available for assembly');
      if (missingNarration.length) {
        // LOUD, NOT SILENT: these scenes were planned to speak and no audio could be
        // resolved for them. Rendering anyway delivers a video that loses its
        // narration — the most expensive possible outcome, because it looks done.
        throw new Error(
          `SCENE_NARRATION_MISSING scenes=[${missingNarration.join(',')}] — the narration for ${missingNarration.length === 1 ? 'this scene' : 'these scenes'} could not be resolved (no local file and no downloadable audioUrl). Refusing to assemble a silent video.`,
        );
      }
      // SCENE MODE JOINS BY MATCH-CUT (owner Nov 2): no transition at all — the
      // join service removes edge black and cuts each boundary on its best-matching
      // frame pair. Faceless and Twin keep the dissolve (their stills are unrelated
      // frames; there is no "same image" for them to meet on).
      const sceneJoin = pmeta?.mode === 'faceless' ? 'xfade' : 'match-cut';
      const assembled0=path.join(dir,'final.mp4'); trace(`ffmpeg_assembly_start project=${projectId} clips=${clips.length} join=${sceneJoin}`);
      const joinReport = await concatClips(clips, assembled0, sceneJoin === 'match-cut'
        ? { join: 'match-cut', joinWorkDir: path.join(dir, 'join-cut'), joinLabel: `p${String(projectId).slice(0, 8)}` }
        : undefined);
      trace(`ffmpeg_assembly_end project=${projectId} delivered=${probeClipSeconds(assembled0).toFixed(2)}s`);
      if (joinReport) {
        // THE JOIN'S OWN NUMBERS, ON THE PROJECT — a join that is still visible must
        // be inspectable, never assumed good. Worst PSNR is the number to watch.
        trace(`join_quality project=${projectId} worst=${joinReport.worstCutPsnr}dB visible=${joinReport.visibleJoins}/${joinReport.joins.length} black=${joinReport.blackTrimmedSeconds}s delivered=${joinReport.deliveredSeconds}s target=${joinReport.targetSeconds}s joins=[${joinReport.joins.map((j) => `${j.from}->${j.to}:${j.cutPsnr}dB(drop ${j.aTailDropFrames}f+${j.bHeadDropFrames}f)`).join(', ')}]`);
        if (joinReport.worstCutPsnr < JOIN_VISIBLE_PSNR) {
          trace(`join_visible_warning project=${projectId} worst=${joinReport.worstCutPsnr}dB — delivered, measured, not hidden`);
        }
        try {
          const [jrow] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
          const jmeta = ((jrow?.metadata as any) || {});
          const motionCost = jmeta.motionCost
            ? { ...jmeta.motionCost, joinWorstPsnr: joinReport.worstCutPsnr, visibleJoins: joinReport.visibleJoins }
            : undefined;
          await db.update(schema.videoProjects).set({
            metadata: { ...jmeta, joinReport, ...(motionCost ? { motionCost } : {}) },
            updatedAt: new Date(),
          }).where(eq(schema.videoProjects.id, projectId));
        } catch (joinMetaErr: any) {
          trace(`join_report_persist_failed project=${projectId} error=${joinMetaErr?.message}`);
        }
      }
      // RENDER #7 ON-SCREEN OVERLAYS (owner ADJUST #2 — bullet points in writing on
      // screen + EmpireLaunchAI.com pinned at the bottom). OPT-IN via metadata
      // `onScreenOverlays` (normalized at creation); absent = concatClips output,
      // zero re-encode. Applied AFTER assembly so the crossfade/scheduler
      // mathematics stay untouched and the delivered video is THE overlaid file
      // (downstream QC + variant export + R2 upload all see it).
      let assembled = assembled0;
      // Scene timing in the DELIVERED file — used by the overlays below AND by the
      // photo-in-frames check: each clip's measured length, and where it starts once
      // one dissolve overlap is consumed per boundary.
      const sceneSeconds = clips.map((c: string) => probeClipSeconds(c));
      const trSecNow = Math.min(Number(process.env.SCENE_TRANSITION_MS ?? 800), 1000) / 1000;
      const sceneStarts = resolveSceneVideoStarts(sceneSeconds, trSecNow);
      const overlaySpec = normalizeAssemblyOverlays((pmeta.onScreenOverlays as any), clips.length);
      if (overlaySpec) {
        trace(`overlay_start project=${projectId} scenes=${clips.length} bottomBar=${Boolean(overlaySpec.bottomBar)}`);
        const overlaid = path.join(dir, 'final_overlay.mp4');
        await applyAssemblyOverlays(assembled0, overlaid, overlaySpec, sceneStarts, sceneSeconds);
        assembled = overlaid;
        trace(`overlay_end project=${projectId}`);
      }
      // ── THE DELIVERED FILE LANDS ON THE LENGTH SHE PICKED (owner, 23 Nov) ──
      // Runs on the FINISHED file (after the overlays, before QC probes it, before the
      // variants and the upload), so the number the row carries and the bytes the
      // client downloads are the same artefact. A narration overrun is compressed
      // here — never allowed to extend the video — and zero paid seconds are spent.
      let durationFit: { applied: boolean; before: number; after: number; factor: number; strategy: string; reason: string; inBand: boolean; speechEndSec?: number; deliveredSpeechEndSec?: number; tailGuardSec?: number; audioScale?: number } | undefined;
      try {
        const fit = await fitDeliveredFileToSelection(assembled, selectedDurationSeconds);
        durationFit = { applied: fit.applied, before: fit.before, after: fit.after, factor: fit.factor, strategy: fit.strategy, reason: fit.reason, inBand: fit.inBand,
          // THE WORDS ARE MEASURED ON THE DELIVERED FILE: where the narration actually ends
          // (and how far inside the cut it finishes) is recorded, so a tail that was
          // protected — or a line that ended early — is visible on the row, not guessed at.
          ...(fit.speechEndSec !== undefined ? { speechEndSec: fit.speechEndSec } : {}),
          ...(fit.deliveredSpeechEndSec !== undefined ? { deliveredSpeechEndSec: fit.deliveredSpeechEndSec } : {}),
          ...(fit.tailGuardSec ? { tailGuardSec: fit.tailGuardSec } : {}),
          ...(fit.audioScale !== undefined && fit.audioScale !== fit.factor ? { audioScale: fit.audioScale } : {}) };
        if (fit.applied) assembled = fit.path;
        trace(`duration_fit project=${projectId} selected=${selectedDurationSeconds}s before=${fit.before.toFixed(2)}s after=${fit.after.toFixed(2)}s applied=${fit.applied} factor=${fit.factor} reason=${fit.reason} inBand=${fit.inBand}`);
        if (!fit.inBand) trace(`delivered_duration_out_of_band project=${projectId} selected=${selectedDurationSeconds}s measured=${fit.after.toFixed(2)}s reason=${fit.reason}`);
      } catch (fitErr: any) {
        trace(`duration_fit_failed project=${projectId} error=${fitErr?.message}`);
      }
      // ── HER WORDS AS CAPTIONS, WHERE SHE SAID (owner, Dec 21) ───────────────
      // Runs on the DELIVERED file (after applyAssemblyOverlays and the length fit),
      // so the times are delivered seconds and the bytes she downloads carry the
      // captions. The words are the approved scene lines — the real spelling, never
      // the TTS spoken form. Cues inside the end-flash window are suppressed.
      let captionsBurned: { placement: string; cues: number } | undefined;
      const captionsChoice = normalizeCaptionsRecord((pmeta as any)?.captions);
      if (captionsChoice) {
        try {
          const capScale = durationFit?.applied ? durationFit.factor : 1;
          const capEnd = durationFit?.applied ? durationFit.after : probeDuration(assembled);
          const capStarts = sceneStarts.map((st) => st * capScale);
          const capLines = complete.map((sc: any, idx: number) => {
            const startSec = capStarts[idx] ?? 0;
            const nextStart = idx + 1 < capStarts.length ? capStarts[idx + 1] : capEnd;
            const endSec = Math.min(startSec + (sceneSeconds[idx] ?? 0) * capScale, nextStart, capEnd);
            return { sceneNumber: Number(sc.sceneNumber), text: String(sc.narration ?? '').trim(), startSec, endSec };
          });
          const flashWin = deliveredFlashWindow({ flash: overlaySpec?.flash ?? null, deliveredEndSec: capEnd, timeScale: capScale });
          const cues = buildFacelessCaptionCues({ lines: capLines, flashWindow: flashWin });
          if (cues.length) {
            const captioned = path.join(dir, 'final_captions.mp4');
            const burn = await burnFacelessCaptions(assembled, cues, captionsChoice.placement, captioned);
            if (burn.success && burn.outputPath) {
              assembled = burn.outputPath;
              captionsBurned = { placement: captionsChoice.placement, cues: cues.length };
              trace(`faceless_captions_burned project=${projectId} placement=${captionsChoice.placement} cues=${cues.length}`);
            } else {
              trace(`faceless_captions_burn_failed project=${projectId} placement=${captionsChoice.placement} error=${burn.error || burn.reason || 'unknown'}`);
            }
          } else {
            trace(`faceless_captions_skipped project=${projectId} placement=${captionsChoice.placement} reason=no-cues`);
          }
        } catch (capErr: any) {
          trace(`faceless_captions_failed project=${projectId} error=${capErr?.message}`);
        }
      }
      // ── IS HER PHOTO ACTUALLY IN THESE FRAMES? (roadmap 78) ──────────────
      // Runs on THE FILE SHE ACTUALLY DOWNLOADS: after the length fit, so the pixels
      // measured are the pixels uploaded — not a file that gets re-cut afterwards.
      // Before QC, the variants and the R2 upload, so those all see the measured bytes.
      // `sourceImagePlacement` is written from the PLAN; this is the only place that
      // looks at PIXELS. On 'absent' the photo is composited into the scene window(s)
      // it was assigned to and the check runs again on the NEW file — a photo that did
      // not make it is repaired, never silently missing, and a photo that still cannot
      // be found is never claimed.
      let photoInFrames: PhotoInFramesResult | undefined;
      if (heroSource && sourceImageTargetScenes.length && clips.length === complete.length) {
        try {
          // The fit retimes the WHOLE delivered file (setpts/atempo), so a scene window
          // measured on the pre-fit clips sits at the wrong second in the file she
          // downloads: move it by the same factor the fit applied, and never past the
          // delivered end. No fit → scale 1, nothing moved.
          const deliveredTimeScale = durationFit?.applied ? durationFit.factor : 1;
          const deliveredEndSec = durationFit?.applied ? durationFit.after : probeDuration(assembled);
          const windows: PhotoWindow[] = [];
          complete.forEach((s: any, idx: number) => {
            if (!sourceImageTargetScenes.includes(Number(s.sceneNumber))) return;
            const startSec = (sceneStarts[idx] ?? 0) * deliveredTimeScale;
            const endSec = Math.min((startSec + (sceneSeconds[idx] ?? 0) * deliveredTimeScale), deliveredEndSec);
            if (endSec > startSec) windows.push({ sceneNumber: Number(s.sceneNumber), startSec, endSec });
          });
          if (deliveredTimeScale !== 1) trace(`photo_in_frames_windows_scaled project=${projectId} scale=${deliveredTimeScale} deliveredEnd=${deliveredEndSec.toFixed(2)}s`);
          photoInFrames = await ensurePhotoInDeliveredFrames({
            videoPath: assembled,
            photoPath: '',
            photoUrl: heroSource,
            windows,
            trace,
          });
          if (photoInFrames.repairedVideoPath && fs.existsSync(photoInFrames.repairedVideoPath)) {
            assembled = photoInFrames.repairedVideoPath;
            trace(`photo_in_frames_delivered_repaired project=${projectId} file=${path.basename(assembled)}`);
          }
        } catch (photoErr: any) {
          // NEVER SILENT, NEVER A LIE: a check that could not run records that it
          // could not run — it never falls back to claiming the photo is there.
          photoInFrames = {
            verdict: 'not-pixel-provable',
            bestDistance: null,
            framesChecked: 0,
            matchedFrame: null,
            repaired: false,
            reason: `the photo check could not run (${photoErr?.message || 'unknown error'})`,
            sceneNumbers: sourceImageTargetScenes,
          };
          trace(`photo_in_frames_error project=${projectId} err=${photoErr?.message}`);
        }
        trace(`photo_in_frames project=${projectId} verdict=${photoInFrames.verdict} best=${photoInFrames.bestDistance} frames=${photoInFrames.framesChecked} repaired=${photoInFrames.repaired} scenes=[${photoInFrames.sceneNumbers.join(',')}]`);
      }
      // ── THE RENDER CHECKER STOPS A FLAGGED VIDEO (owner, Nov 30) ─────────────
      // This used to RECORD the flags and complete anyway, so a video with a black
      // flash, a frozen picture, a dropped narration or the wrong length was delivered
      // as if it were clean. Now every flag gets its cheapest repair, the repaired
      // artefact is RE-PROBED, and the video ships only when the flag is gone. A flag
      // that survives its whole ladder means: no upload, no quota spent, one question.
      const deliveredScale = durationFit?.applied ? durationFit.factor : 1;
      const deliveredEndSec = probeDuration(assembled);
      const qcSceneWindows = complete.map((s: any, idx: number) => ({
        sceneNumber: Number(s.sceneNumber),
        startSec: (sceneStarts[idx] ?? 0) * deliveredScale,
        endSec: Math.min(((sceneStarts[idx] ?? 0) + (sceneSeconds[idx] ?? 0)) * deliveredScale, deliveredEndSec),
      }));
      // THE FINAL STILL-HOLD IS DESIGNED, NOT A FREEZE (rule 11): the closing scene is
      // padded to cover its narration end, so the seconds after the last spoken word
      // are a held frame the PLAN asked for. A freeze inside that window never blocks.
      const designedHoldWindows = (() => {
        const idx = complete.length - 1;
        if (idx < 0) return [] as Array<{ startSec: number; endSec: number }>;
        const w = qcSceneWindows[idx];
        if (!w || w.endSec <= w.startSec) return [];
        const lastNarration = narrationByScene.find((n) => n.sceneNumber === Number(complete[idx].sceneNumber));
        const narrationSeconds = lastNarration ? probeDuration(lastNarration.path) : 0;
        const holdStart = Math.min(w.endSec, w.startSec + narrationSeconds * deliveredScale);
        return w.endSec - holdStart > 0.3 ? [{ startSec: holdStart, endSec: w.endSec }] : [];
      })();
      let qc: Record<string, any> | undefined;
      let qcGate: QcGateResult | undefined;
      try {
        qcGate = await runRenderQcGate({
          media: assembled,
          workDir: path.join(dir, 'qc-gate'),
          selectedSeconds: selectedDurationSeconds,
          band: deliveredDurationBand(selectedDurationSeconds),
          voiceChosen: voice !== 'none',
          matchCutJoins: joinReport ? Math.max(1, clips.length - 1) : 0,
          designedHoldWindows,
          sceneWindows: qcSceneWindows,
          // ── THE WORDS THE VOICE WILL SAY (owner, Dec 11 — run 2fc964d9) ──────
          // The gate used to measure only the FILE: a video that spoke "Want the look
          // clean and bold? Go to Empirelaunchai.com." — a line the client never
          // wrote — passed every flag it had. The script the narration was made from
          // goes in with her own sentences, so a line that is not one of hers is
          // refused before delivery and named in the refusal. `clientCopy.sentences`
          // is written by the plan ONLY when her copy is the script; when it is absent
          // the planner was entitled to write the narration and there is nothing to
          // compare (rule 11 — never refuse a video for obeying the brief).
          scriptNarration: complete.map((s: any) => ({ sceneNumber: Number(s.sceneNumber), narration: String(s.narration ?? '') })),
          // A CONDENSED SCRIPT'S ACCEPTED SET IS HER SENTENCES PLUS THE CONDENSED LINES
          // SHE APPROVED (owner, Dec 18) — the gate still refuses any line that is neither.
          clientSentences: Array.isArray((pmeta as any)?.clientCopy?.condensed?.sentences)
            ? ((pmeta as any).clientCopy.condensed.sentences as string[])
            : Array.isArray((pmeta as any)?.clientCopy?.sentences)
              ? ((pmeta as any).clientCopy.sentences as string[])
              : null,
          hooks: {
            // The ONE delivered-length fit, re-used as the length ladder's first step.
            fitLength: async (file: string, seconds: number) => {
              const f = await fitDeliveredFileToSelection(file, seconds);
              return { applied: f.applied, inBand: f.inBand, after: f.after };
            },
            narrationFiles: narrationByScene,
          },
          trace: (message: string) => trace(message),
        });
        const gateReport: Record<string, any> = qcGate.report as any;
        qc = gateReport;
        if (qcGate.media && qcGate.media !== assembled && fs.existsSync(qcGate.media)) {
          assembled = qcGate.media;
          trace(`qc_gate_delivered_repaired_file project=${projectId} file=${path.basename(assembled)}`);
        }
        trace(`render_qc project=${projectId} ok=${gateReport.ok} flags=${(gateReport.flags || []).join('|') || 'none'}`);
      } catch (qcErr: any) {
        // The gate itself could not run: record the measurement exactly as before
        // rather than pretending the file was checked.
        trace(`render_qc_error project=${projectId} err=${qcErr?.message}`);
        try {
          qc = runRenderQC(assembled, { allowSilent: voice === 'none', matchCutJoins: joinReport ? Math.max(1, clips.length - 1) : 0 });
        } catch { /* measured nothing, claimed nothing */ }
      }
      if (qcGate && !qcGate.delivered) {
        // ── NOTHING SHIPS ────────────────────────────────────────────────────
        // No upload, no variants, no draft card: the file did not pass. The client
        // spends no quota (rule 16), and she gets ONE question naming what is wrong
        // and what would fix it (the #180/#181/#114 refusal path).
        const decision = qcDeliveryDecision(qcGate);
        const reason = `This video did not pass its check: ${qcGate.report.flags.join(', ')}`;
        trace(`qc_gate_blocked project=${projectId} flags=${qcGate.report.flags.join('|')} repairs=${qcGate.steps.length} summary="${qcGate.summary}"`);
        try {
          await db.update(schema.videoProjects).set({
            status: 'failed',
            metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, pmeta), {
              error: reason,
              sceneCount: complete.length,
              qcBlocked: {
                flags: qcGate.report.flags,
                report: qcGate.report,
                repairs: qcGate.steps,
                summary: qcGate.summary,
              },
            }),
            updatedAt: new Date(),
          }).where(eq(schema.videoProjects.id, projectId));
        } catch (qcMetaErr: any) {
          trace(`qc_block_persist_failed project=${projectId} err=${qcMetaErr?.message}`);
        }
        // A FAILED VIDEO COSTS HER NOTHING: the receipt is settled 'failed', which is
        // what returns the allowance (getDailyRemaining counts only completed rows).
        await this.settleSubmissionReceipt(projectId, userId, { status: 'failed', error: reason });
        trace(`qc_block_quota_released project=${projectId} released=${decision.releaseQuota}`);
        if (decision.refusal) {
          try {
            const [chatRow] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
            const chatMeta = ((chatRow?.metadata as any) || {});
            const stored = storedChatFromMetadata(chatMeta);
            const turns = [...(stored?.turns || []), decision.refusal.turn];
            await db.update(schema.videoProjects).set({
              metadata: {
                ...chatMeta,
                chat: chatMetadata({ turns, awaitingAnswer: decision.refusal.ask.resolvable, selections: stored?.selections, question: decision.refusal.ask }),
              },
              updatedAt: new Date(),
            }).where(eq(schema.videoProjects.id, projectId));
            trace(`qc_refusal_question project=${projectId} turns=${turns.length} options=${decision.refusal.ask.options.length}`);
          } catch (chatErr: any) {
            trace(`qc_refusal_chat_failed project=${projectId} err=${chatErr?.message}`);
          }
        }
        // ONE honest card in Operations, carrying the whole story: what was wrong,
        // what repair was tried, and why it did not clear.
        let qcBlockedTitle = 'Faceless Video';
        try {
          const [qcTitleRow] = await db.select({ title: schema.videoProjects.title }).from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
          if (qcTitleRow?.title) qcBlockedTitle = qcTitleRow.title;
        } catch { /* the card still says which video it is by project id */ }
        try {
          await db.insert(schema.approvals).values({
            id: uuidv4(),
            userId,
            type: 'video',
            status: 'failed',
            payload: {
              assetId: uuidv4(),
              title: qcBlockedTitle,
              status: 'failed',
              error: reason,
              platforms: [],
              qcBlocked: { flags: qcGate.report.flags, repairs: qcGate.steps, summary: qcGate.summary },
              ...buildDraftBase(projectId, await liveProjectMetadata(projectId, pmeta), qc),
            },
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          trace(`qc_block_failure_card project=${projectId}`);
        } catch (cardErr: any) {
          trace(`qc_block_failure_card_failed project=${projectId} err=${cardErr?.message}`);
        }
        return;
      }
      // ── EXPORT VARIANTS FIRST — BEFORE the master R2 upload ──────────────
      // uploadLocalFile() fs.unlinkSync()s the local source after a successful
      // upload, so any variant pass that runs after the master upload is
      // GUARANTEED to find no source → silent count=0 (owner run b5f88145,
      // "[EXPORT_VARIANTS] source missing"). Generate the 16:9/1:1/2:3 refits
      // from the still-present local master first; each variant is uploaded to
      // R2 by the export service itself.
      let variantResults: { variant: typeof VIDEO_EXPORT_VARIANTS[number]; fileUrl: string; r2Key?: string }[] = [];
      const variantSourcePresent = fs.existsSync(assembled);
      try {
        variantResults = await generateVideoExportVariants(assembled, userId, 'video-projects');
      } catch (varErr: any) {
        trace(`export_variants_failed project=${projectId} err=${varErr?.message}`);
      }
      const variantIssue = variantExportIssue(variantResults.length, r2Storage.isAvailable, variantSourcePresent);
      if (variantIssue) {
        // NEVER silent: variants are a product feature — 0 variants while the
        // source exists and R2 is up is a defect, surfaced in trace + metadata.
        trace(`export_variants_EMPTY project=${projectId} error=${variantIssue}`);
      } else if (variantResults.length > 0) {
        trace(`export_variants_ok project=${projectId} count=${variantResults.length}`);
      }
      let finalUrl=assembled;
      let primaryR2Key: string | undefined;
      if(r2Storage.isAvailable) {
        try { const uploaded=await r2Storage.uploadLocalFile(assembled,userId,'video-projects','video/mp4'); finalUrl=uploaded.url||assembled; primaryR2Key=uploaded.r2Key; }
        catch(r2Err:any) { trace(`r2_upload_failed project=${projectId} error=${r2Err.message}`); }
      }
      // ── AN UNOPENABLE VIDEO IS NOT A FINISHED VIDEO (defect B1) ──────────
      // `uploadLocalFile` returns `{ url: localPath }` on BOTH of its failure modes
      // (R2 unavailable / source missing, and the upload itself failing) instead of
      // throwing, so `finalUrl` silently stayed a container path such as
      // /app/temp/scene-projects/<id>/final.mp4. Writing that as `completed` is a
      // lie the client pays for: nothing downstream can open a non-http URL — the
      // Operations card's isUsableMediaUrl rejects it (Save and Download dead, no
      // explanation) and the stream route has no R2 key to resolve. So a reachable
      // URL is REQUIRED here, outside the isAvailable block, and its absence is a
      // failed delivery with a reason the client can read.
      if (!isRemoteUrl(finalUrl)) {
        const reason = 'Video assembled but could not be stored — no reachable URL';
        trace(`project_store_failed project=${projectId} finalUrl=${finalUrl}`);
        await db.update(schema.videoProjects).set({
          status: 'failed',
          metadata: mergeCompletionMetadata(await liveProjectMetadata(projectId, pmeta), { error: reason, sceneCount: complete.length }),
          updatedAt: new Date(),
        }).where(eq(schema.videoProjects.id, projectId));
        await this.settleSubmissionReceipt(projectId, userId, { status: 'failed', error: reason });
        // ONE honest card, so the client reads WHY instead of finding a dead Save.
        try {
          await db.insert(schema.approvals).values({
            id: uuidv4(),
            userId,
            type: 'video',
            status: 'failed',
            payload: {
              assetId: uuidv4(),
              title: String((projectRow as any)?.title || 'Faceless Video'),
              status: 'failed',
              error: reason,
              platforms: [],
              ...buildDraftBase(projectId, pmeta, qc),
            },
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          trace(`store_failure_card project=${projectId}`);
        } catch (cardErr: any) {
          trace(`store_failure_card_failed project=${projectId} err=${cardErr?.message}`);
        }
        return;
      }
      const delivered = resolveDeliveredDuration({ qcDuration: qc?.duration, sceneRows: complete });
      if (delivered.source === 'projected') trace(`delivered_duration_projected project=${projectId} reason=render_qc_unavailable`);
      const completeMeta: Record<string, any> = {
        ...mergeCompletionMetadata(await liveProjectMetadata(projectId, pmeta), {
          sceneCount: complete.length,
          totalDuration: deliveredVideoDurationSeconds(complete),
          // DEFECT 4 (owner Nov 5): the DELIVERED length is the probe of the file we
          // actually upload (runRenderQC -> qc.duration, post-overlay), not arithmetic
          // on the planned scene durations. The projection is the fallback ONLY when QC
          // did not run, and `deliveredDurationSource` says which one this row carries.
          deliveredDurationSeconds: delivered.seconds,
          deliveredDurationSource: delivered.source,
          // The band the measured file was held to for the length she selected, and
          // what the fit had to do to get it there. `inBand:false` is recorded, never
          // hidden — a length we could not reach is a defect we must be able to see.
          deliveredDurationBand: {
            selectedSeconds: selectedDurationSeconds,
            ...deliveredDurationBand(selectedDurationSeconds),
            inBand: deliveredDurationInBand(delivered.seconds, selectedDurationSeconds),
          },
          ...(durationFit ? { durationFit } : {}),
          ...(captionsBurned ? { captionsBurned } : {}),
          ...(narrationOverrun.length ? { narrationOverrunFitted: { scenes: narrationOverrun, fittedToSelection: durationFit?.applied === true } } : {}),
          variantExportCount: variantResults.length,
        }),
      };
      if (variantIssue) completeMeta.variantExportError = variantIssue;
      if (photoInFrames) {
        // The MEASURED verdict, on the row — the delivered file's own pixels, not
        // the plan. `repairedVideoPath` is an internal hand-off, never persisted.
        const { repairedVideoPath: _internalPath, ...persisted } = photoInFrames;
        completeMeta.photoInFrames = persisted;
      }
      await db.update(schema.videoProjects).set({status:'completed',finalVideoUrl:finalUrl,updatedAt:new Date(),metadata:completeMeta}).where(eq(schema.videoProjects.id,projectId)); trace(`project_complete project=${projectId}`);
      await this.settleSubmissionReceipt(projectId, userId, { status: 'completed' });
      // ── Deliver to Operations page AS DRAFTS (owner auto-save change) ────
      //    Videos + variants do NOT auto-go to the Library. They land in Operations
      //    as draft approval rows; the client previews/downloads there and taps
      //    Save (POST /api/approval/save-to-library) which moves each into the
      //    Client Asset Library with the 90-day expiry starting at save time.
      //    We therefore write ONLY approvals here — never `creations`/Library rows.
      //    The approvals feed IS the Operations feed (GET /api/approval/pending)
      //    and each payload carries videoUrl + ratioLabel + shape so preview,
      //    download and save-to-library all work per variant.
      try {
        const projectRow = projectId;
        let projectTitle = 'Scene-Based Video';
        try {
          const [pRow] = await db.select({ title: schema.videoProjects.title }).from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId));
          if (pRow?.title) projectTitle = pRow.title;
        } catch {}

        // Shared draft metadata: mode reflects the project's REAL engine mode
        // (faceless stays 'faceless' — see buildDraftBase; scene drafts keep
        // mode:'scene' so the Scene quota counted by distinct projectId in
        // usageService.getDailyRemaining is unaffected). Faceless drafts also
        // carry category:'faceless-video' (consistent with the receipt) so the
        // Operations queue classifies them into the Faceless box. saved:false
        // flags drafts as not-yet-in-Library.
        // LIVE metadata, not the process-start snapshot: `motionFallbacks` is
        // written by recordMotionFallbacks() AFTER `pmeta` was taken, so the
        // snapshot can never carry it and the card could never name the window.
        const draftBase = buildDraftBase(projectId, await liveProjectMetadata(projectId, pmeta), qc);

        // Primary 9:16 master — labelled "Vertical · TikTok" alongside variants.
        await db.insert(schema.approvals).values({
          id: uuidv4(),
          userId,
          type: 'video',
          status: 'completed', // generation done; still a draft until Saved
          payload: {
            assetId: uuidv4(),
            title: projectTitle,
            videoUrl: finalUrl,
            r2Key: primaryR2Key,
            platforms: [],
            status: 'completed',
            aspectRatio: '9:16',
            ratioLabel: 'AI Video (9:16 · TikTok/Reels/Shorts)',
            shape: 'vertical',
            ...draftBase,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        trace(`scene_draft_master project=${projectId}`);

        // ── Export variants (16:9, 1:1, 2:3): pure FFmpeg contain/pad refits from the
        //    assembled master — no AI calls, no crop. Each becomes its own draft
        //    approval row (NOT a creation/Library row) with a distinct ratio label.
        // Variants were generated + uploaded above (BEFORE the master upload
        // unlinked the local source) — persist their draft rows here.
        for (const vr of variantResults) {
          try {
            await db.insert(schema.approvals).values({
              id: uuidv4(),
              userId,
              type: 'video',
              status: 'completed',
              payload: {
                assetId: uuidv4(),
                title: `${projectTitle} (${vr.variant.aspectRatio})`,
                videoUrl: vr.fileUrl,
                r2Key: vr.r2Key,
                platforms: [],
                status: 'completed',
                aspectRatio: vr.variant.aspectRatio,
                ratioLabel: vr.variant.label,
                shape: vr.variant.shape,
                ...draftBase,
              },
              createdAt: new Date(),
              updatedAt: new Date(),
            });
            trace(`scene_draft_variant project=${projectId} ratio=${vr.variant.key}`);
          } catch (vApprErr: any) {
            trace(`scene_variant_draft_failed project=${projectId} err=${vApprErr?.message}`);
          }
        }
      } catch (libErr: any) {
        // Draft persistence must never fail the pipeline — log and continue.
        trace(`scene_draft_insert_failed project=${projectId} err=${libErr?.message}`);
      }
    } catch(assemblyErr:any) {
      trace(`assembly_failed project=${projectId} error=${assemblyErr.message}`);
      await db.update(schema.videoProjects).set({status:'failed',metadata:mergeCompletionMetadata(await liveProjectMetadata(projectId, pmeta),{error:`Assembly: ${assemblyErr.message}`,sceneCount:complete.length}),updatedAt:new Date()}).where(eq(schema.videoProjects.id,projectId));
      await this.settleSubmissionReceipt(projectId, userId, { status: 'failed', error: `Assembly: ${assemblyErr.message}` });
    }
  }
  /**
   * Roll each target scene's `sourceImageUsed` up onto the PROJECT (owner Oct 30).
   * A client who uploads a photo must be able to see, from the project record,
   * whether the finished video actually used it — and if not, why. Best-effort:
   * bookkeeping never fails a render.
   */
  private async recordSourceImageOutcome(
    projectId: string,
    targetSceneNumbers: number[],
    snapshot: Record<string, any>,
  ): Promise<void> {
    try {
      const rows: any[] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId, projectId));
      const targets = rows.filter((r: any) => targetSceneNumbers.includes(Number(r.sceneNumber)));
      const usedScenes = targets
        .filter((r: any) => (r.metadata as any)?.sourceImageUsed === true)
        .map((r: any) => Number(r.sceneNumber));
      const reasons = targets
        .filter((r: any) => (r.metadata as any)?.sourceImageUsed !== true)
        .map((r: any) => `scene ${r.sceneNumber}: ${(r.metadata as any)?.sourceImageSkippedReason || (r.metadata as any)?.error || 'reference not applied'}`);
      if (!targetSceneNumbers.length) reasons.push('placement spec matched no scene — the uploaded photo was not used');
      const unusedTargets = targetSceneNumbers.filter(n => !usedScenes.includes(Number(n)));
      for (const n of unusedTargets) {
        if (!reasons.some(r => r.startsWith(`scene ${n}:`))) reasons.push(`scene ${n}: not generated`);
      }
      const meta = mergeCompletionMetadata(await liveProjectMetadata(projectId, snapshot), {
        sourceImageUsed: targetSceneNumbers.length > 0 && unusedTargets.length === 0,
        sourceImageScenes: usedScenes,
        sourceImageTargetScenes: targetSceneNumbers,
        ...(reasons.length ? { sourceImageSkippedReason: reasons.join(' | ') } : {}),
      });
      await db.update(schema.videoProjects).set({ metadata: meta, updatedAt: new Date() }).where(eq(schema.videoProjects.id, projectId));
      trace(`source_image_outcome project=${projectId} used=[${usedScenes.join(',')}] targets=[${targetSceneNumbers.join(',')}]${reasons.length ? ` reason=${reasons.join(' | ')}` : ''}`);
    } catch (e: any) {
      trace(`source_image_outcome_failed project=${projectId} error=${e?.message}`);
    }
  }
  async processScene(scene:any,userId:string,voice?: 'female'|'male'|'none',tone?: 'enthusiastic'|'calm'|'serious'|'warm'|'auto',sourceImage?: string,spanTakePath?: string,voiceOpts?: SceneAudioVoiceOpts,mode?: 'faceless'|'scene',cast?: CastRender | null):Promise<void> {
    trace(`scene_start id=${scene.id} number=${scene.sceneNumber}`); await db.update(schema.videoScenes).set({status:'generating',updatedAt:new Date()}).where(eq(schema.videoScenes.id,scene.id));
    try { let localPath:string; let mime='video/mp4';
      // Did the client's uploaded photo actually drive this scene's still? Recorded
      // on the scene (and rolled up onto the project) so a dropped upload is never
      // silent — owner rule Oct 30.
      let sourceImageOutcome: SourceImageOutcome | undefined;
      let sceneSoraVideoId: string | undefined = (scene.metadata as any)?.soraJob?.id ?? (scene.metadata as any)?.soraVideoId; // exactly-once resume id (legacy motion path)
      let sceneVeoOperation: string | undefined = (scene.metadata as any)?.veoJob?.operation; // exactly-once resume op (Veo legacy/per-scene path)
      // Use the uploaded source image as the continuous subject. Where the provider
      // supports an input image we pass it; otherwise we inject the reference URL
      // strongly into the prompt so the subject is derived from it.
      // THE TREATMENT IS PART OF THE INSTRUCTION (owner Nov 11): a 'blurred-backdrop'
      // placement is a plate BEHIND the subject, never the subject itself.
      // THE CAST TRAVELS WITH THE INSTRUCTION: the plan's person(s) and room in words,
      // and — for every scene but the anchor — the anchor's PICTURE as a reference image.
      // The picture is the mechanism; the words keep the model pointed at it.
      const castReference = cast && cast.anchorPath && scene.sceneNumber !== cast.anchorScene && fs.existsSync(cast.anchorPath)
        ? cast.anchorPath
        : undefined;
      const subjectPrompt = buildSceneImagePrompt(scene.visualPrompt, sourceImage && !isVideoUrl(sourceImage) ? sourceImage : undefined, sourceImageTreatmentForScene(scene))
        + castPromptClause(cast, scene.sceneNumber, Boolean(castReference));
      // FACELESS FAIL-SOFT (owner, Nov 10): a Faceless motion window whose take
      // never arrived renders its STILL instead of failing the scene. The still is
      // the SAME designed frame the motion clip would have started from — it already
      // carries the client's stated background — so the picture stays hers. Stated,
      // not hidden: the scene and the project both record which window lost motion.
      const facelessMotionFallback = mode === 'faceless'
        && scene.visualType !== 'still'
        && shouldRenderStillInstead(scene, mode, spanTakePath);
      if(shouldRenderStillInstead(scene, mode, spanTakePath)){
        if (cast && cast.anchorPath && scene.sceneNumber === cast.anchorScene && fs.existsSync(cast.anchorPath)) {
          // THE ANCHOR'S OWN SCENE REUSES THE PICTURE THAT DEFINED THE CAST — it was
          // drawn first (and paid for) so every other scene could reference it.
          localPath = cast.anchorPath;
          trace(`cast_anchor_reused id=${scene.id} number=${scene.sceneNumber}`);
        } else
        // STILL RETRIEVABILITY (owner Nov 2): pass the userId so renderImage also
        // writes the still to R2. A render's scene-1 still is otherwise unreachable
        // after the run (temp/scene-assets lives inside the container), which makes
        // "frame 0 vs the designed still" impossible to measure.
        // HISTORY: the old ENOENT (owner's live test f3773f0a) came from
        // `fs.copyFileSync('<presigned url>', …)`; ensureLocalFile below now
        // DOWNLOADS whatever URL renderImage returns, so passing the userId is safe.
        // The scene upload branch still uploads exactly once (provider 'gpt-image-2').
        if (isDirectImageUrl(scene.visualPrompt)) {
          // RENDER #7 (owner ADJUST #2 - "I am not a fan of the photos"): a
          // visualPromptOverrides[i] value that is a direct image URL is the scene's
          // actual still (owner's real onboarding/pay screenshots, staged pixel-exact
          // at 1080x1920). Download via ensureLocalFile and proceed through the SAME
          // Ken Burns/zoompan + assembly path as a gpt-image still. gpt-image is
          // NEVER called for these - redrawing would strip the UI text she asked for.
          localPath = await ensureLocalFile(scene.visualPrompt, `direct image scene ${scene.sceneNumber}`);
          trace(`scene_direct_image id=${scene.id} number=${scene.sceneNumber}`);
        } else {
          // A LOST WINDOW REUSES THE FRAME ITS MOTION STARTED FROM (defect A6). The
          // `scene` row here is the snapshot selected BEFORE the pre-pass ran, so it
          // carries no `motionStillPath` in memory — but the LIVE row does. Reading it
          // back means the fallback still is the SAME designed frame the Veo clip was
          // seeded with: no second paid image call, and the picture is the one the
          // client's brief produced rather than a fresh, different drawing of it.
          const motionStill = String((await liveSceneMetadata(scene.id, {})).motionStillPath || '');
          if (motionStill && fs.existsSync(motionStill)) {
            localPath = motionStill;
            trace(`scene_motion_still_reused id=${scene.id} number=${scene.sceneNumber} still=${motionStill}`);
          } else {
            const result = await paidCall({ projectId: scene.projectId, kind: 'image' }, () => renderingEngine.renderImage(subjectPrompt, userId, sourceImage && !isVideoUrl(sourceImage) ? sourceImage : undefined, { size: '1024x1792', noText: true, ...(castReference ? { castReference } : {}) }));
            if (result.castReference) trace(`cast_reference_used id=${scene.id} number=${scene.sceneNumber} reference=${result.castReference.reference}`);
            sourceImageOutcome = result.sourceImage;
            if(!result.success||!result.imageUrl)throw new Error(result.error||'GPT Image 2 failed');
            localPath = await ensureLocalFile(result.imageUrl, `still image scene ${scene.sceneNumber}`);
            // ONE PICTURE, NOT A STORYBOARD — measured before the still is used.
            await this.assertSingleFrameStill(localPath, scene, scene.projectId);
          }
        }
        mime='image/png';
      }
else {
        // ── MOTION: shared SPAN take when this scene belongs to a planned span ──
        const spanBlock = Number((scene.metadata as any)?.soraBlock ?? NaN);
        const spanOffset = Number((scene.metadata as any)?.motionStartSeconds ?? (scene.metadata as any)?.spanOffset ?? NaN);
        const motionWindow = Number((scene.metadata as any)?.motionSeconds ?? NaN);
        if (spanTakePath && fs.existsSync(spanTakePath)) {
          if ((scene.metadata as any)?.veoWindowReady) {
            // WHOLE-VIDEO VEO MOTION (owner Nov 2): the take IS this scene's own Veo
            // clip, and generateOneVeoWindow already fitted it to the scene's planned
            // narration window (trim, or a gentle slow-down — never a frozen tail).
            // Re-assert the exact length here as a cheap guarantee that picture and
            // narration cannot drift.
            const sceneSeconds = scene.duration || 3;
            // ALREADY FITTED AT THE CAP: generateOneVeoWindow fitted this take to
            // min(slot, billed × MAX_TAKE_STRETCH_RATIO). Re-asserting the slot here
            // must not stretch it a SECOND time past the cap.
            const fittedSeconds = cappedTakeFitSeconds(
              sceneSeconds,
              Number.isFinite(motionWindow) ? motionWindow : sceneSeconds,
            );
            await fitClipToDuration(spanTakePath, fittedSeconds);
            localPath = spanTakePath;
            trace(`scene_veo_window_ready id=${scene.id} window=${sceneSeconds}s fitted=${fittedSeconds}s`);
          } else {
            // One 16s take per soraBlock (owner Sep 14), sliced CONTIGUOUSLY into each
            // scene's IMPORTANT-SECONDS window [motionStart, +motionSeconds) — 3×5s →
            // t[0..5], t[5..10], t[10..15] — the paid 16s flows across the scene beats
            // as ONE continuous shot (never re-trimmed from 0, never disjoint, never
            // loop-padded). Output-seek = frame-accurate. When the beat window is
            // SHORTER than the scene's timeline duration, the slice is held (tpad
            // clone-last-frame) to fill the scene's exact slot — zero extra Sora cost,
            // the planned timeline length + narration slot are preserved.
            const sliceDir = path.join(process.cwd(), 'temp', 'scene-projects', String(scene.projectId || ''));
            fs.mkdirSync(sliceDir, { recursive: true });
            const slicePath = path.join(sliceDir, `sora-block-${spanBlock}-scene-${scene.sceneNumber}.mp4`);
            const sliceWindow = Number.isFinite(motionWindow) ? motionWindow : (scene.duration || 3);
            await sliceSoraTake(spanTakePath, slicePath, spanOffset, sliceWindow);
            if (Number.isFinite(motionWindow) && sliceWindow < (scene.duration || 3) - 0.05) {
              await padClipToDuration(slicePath, scene.duration || 3);
            }
            localPath = slicePath;
            trace(`scene_sora_slice id=${scene.id} block=${spanBlock} offset=${spanOffset}s win=${sliceWindow}s pad=${Math.max(0, Math.round(((scene.duration || 3) - sliceWindow) * 10) / 10)}s`);
          }
        } else if ((scene.metadata as any)?.soraBlock !== undefined && Number.isFinite(spanOffset)) {
          // New-plan span scene whose take failed to generate: fail FAST and
          // predictably — never silently re-fire a second motion call for the same block.
          throw new Error(`Motion span take ${spanBlock} missing (span generation failed) — regenerate in Studio`);
        } else {
          // LEGACY path (in-flight pre-span projects / single-scene regeneration):
          // Veo 3.1 Lite — one call per scene, starting from the scene's designed
          // still and fitted to the scene's own narration window.
          let veoLocalPath: string | undefined;
          let veoLastError: string | undefined;
          const legacySceneSeconds = Number.isFinite(scene.duration) ? scene.duration : VEO_CALL_SECONDS;
          const legacyBilledSeconds = nearestLegalVeoSeconds(legacySceneSeconds);
          const legacyStillPath = await this.renderSceneStillForMotion(scene, scene.projectId, sourceImage, undefined, cast);
          for (let attempt = 1; attempt <= VEO_WINDOW_MAX_ATTEMPTS; attempt++) {
            if (attempt > 1) {
              if (!isRetryableVeoFailure(veoLastError)) break;
              const backoffMs = SCENE_SORA_RETRY_BACKOFF_MS[attempt - 1] || 10_000;
              trace(`scene_veo_retry_${attempt - 1} id=${scene.id} attempt=${attempt}/${VEO_WINDOW_MAX_ATTEMPTS} backoff=${backoffMs}ms`);
              await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
            }
            sceneVeoOperation = (scene.metadata as any)?.veoJob?.operation ?? sceneVeoOperation;
            const veoResult = await paidCall({ projectId: scene.projectId, kind: 'veo' }, () => veoVideoService.generateSceneVideo({
              prompt: `${subjectPrompt} — One continuous single take of this scene's content: no cuts, no scene changes, one fluid motion sequence, same subject throughout. ${SINGLE_SHOT_CLAUSE}`,
              sceneKey: `scene${scene.sceneNumber}`,
              existingOperationName: sceneVeoOperation, // exactly-once: never re-POST a known op
              onOperationCreated: (operation) => {
                sceneVeoOperation = operation;
                void this.persistSceneVeoOperation(scene.id, operation);
              },
              durationSeconds: legacyBilledSeconds,
              imagePath: legacyStillPath,
            }));
            if (veoResult.operationName) sceneVeoOperation = veoResult.operationName;
            if (veoResult.success && veoResult.videoPath) {
              const sliceDir = path.join(process.cwd(), 'temp', 'scene-projects', String(scene.projectId || ''));
              fs.mkdirSync(sliceDir, { recursive: true });
              const slicePath = path.join(sliceDir, `veo-legacy-scene-${scene.sceneNumber}.mp4`);
              await sliceSoraTake(veoResult.videoPath, slicePath, 0, veoResult.billedSeconds ?? legacyBilledSeconds);
              await fitClipToDuration(slicePath, legacySceneSeconds);
              await this.recordVeoCost(scene.projectId, `scene${scene.sceneNumber}`, veoResult.billedSeconds ?? legacyBilledSeconds);
              veoLocalPath = slicePath;
              trace(`scene_veo_legacy_ok id=${scene.id} billed=${veoResult.billedSeconds}s scene=${legacySceneSeconds}s`);
              break;
            }
            veoLastError = veoResult.error || 'no video path';
            trace(`scene_veo_attempt_failed id=${scene.id} attempt=${attempt} error=${veoLastError}`);
          }
          if (!veoLocalPath) throw new Error(`Veo scene ${scene.sceneNumber} failed after ${VEO_WINDOW_MAX_ATTEMPTS} attempt(s): ${veoLastError || 'no error detail'}`);
          localPath = veoLocalPath;
        }
      }
      let audioUrl:string|undefined; let audioLocalPath:string|undefined; if(shouldGenerateSceneNarration(scene.narration, voice)) { try { const audio = await paidCall({ projectId: scene.projectId, kind: 'audio' }, () => this.generateAudio(scene.narration,userId,scene.id,voice,tone,voiceOpts)); audioUrl = audio.url; audioLocalPath = audio.localPath; } catch(audioErr:any) { notePaidFailure(scene.projectId, 'audio', audioErr.message); trace(`scene_audio_failed id=${scene.id} error=${audioErr.message}`); } }
      let assetUrl = localPath;
      if (r2Storage.isAvailable) {
        // HARDENING: never let a URL reach fs.copyFileSync (the owner's live ENOENT).
        // ensureLocalFile is a no-op passthrough for real local paths (the normal
        // case after the renderImage fix) and downloads any stray URL first.
        const safeLocal = await ensureLocalFile(localPath, `scene ${scene.sceneNumber} visual`);
        const copyPath = path.join(path.dirname(safeLocal), `${path.basename(safeLocal)}.r2-upload`);
        fs.copyFileSync(safeLocal, copyPath);
        const uploaded = await r2Storage.uploadLocalFile(copyPath, userId, 'video-scenes', mime);
        assetUrl = uploaded.url || safeLocal;
      }
      const motionProvider = (scene.metadata as any)?.soraJob || sceneSoraVideoId ? 'sora-2' : VEO_PROVIDER_TAG;
      await db.update(schema.videoScenes).set({status:'completed',assetUrl,assetType:mime,audioUrl,metadata:mergeCompletionMetadata(await liveSceneMetadata(scene.id, {}), {provider:scene.visualType==='still'?(isDirectImageUrl(scene.visualPrompt)?'direct-image':'gpt-image-2'):motionProvider,localPath,audioLocalPath,narration:scene.narration,audioProvider:audioUrl?'gpt-audio':undefined,...(sourceImageOutcome?{sourceImageUsed:sourceImageOutcome.used,sourceImageReference:sourceImageOutcome.reference,...(sourceImageOutcome.reason?{sourceImageSkippedReason:sourceImageOutcome.reason}:{})}:{}),...(sceneSoraVideoId?{soraJob:{id:sceneSoraVideoId,status:'completed',createdAt:new Date().toISOString()}}:{}),...(sceneVeoOperation?{veoJob:{operation:sceneVeoOperation,status:'completed',createdAt:new Date().toISOString()}}:{}),...(facelessMotionFallback?{motionFallback:{usedStill:true,reason:String((scene.metadata as any)?.motionFallbackReason||'the Veo motion window did not return a clip')}}:{})}),updatedAt:new Date()}).where(eq(schema.videoScenes.id,scene.id)); trace(`scene_complete id=${scene.id}`);
    } catch(error:any){notePaidFailure(scene.projectId, error instanceof PaidCallBlockedError ? error.kind : 'scene', error.message); trace(`scene_failed id=${scene.id} error=${error.message}`); await db.update(schema.videoScenes).set({status:'failed',metadata:mergeCompletionMetadata(await liveSceneMetadata(scene.id, {}), {error:error.message}),updatedAt:new Date()}).where(eq(schema.videoScenes.id,scene.id));}
  }
  /**
   * Regenerate ONE scene's narration audio via GPT-Audio (or TTS fallback) in the
   * SAME voice the project used (project.metadata.voice/tone → resolveVoice).
   * Exposed standalone (no instance state) so the LINE_CHANGE auto-fix loop
   * (neuralFeedbackAutoFixService) can re-voice an edited line in place without a
   * full scene re-render. $0-ish: ONE gpt-audio call (~micro-cost per line).
   */
/** Generate ONE Sora take (16s cap, owner Sep 14) for a whole span (soraBlock) with
   *  the same retry / backoff policy the legacy per-scene path used — the span makes
   *  EXACTLY ONE call (soraCallBudget = 1 at every length): 1 take per block, every
   *  contiguous block scene slices its IMPORTANT-SECONDS window from it. Scene takes
   *  NEVER request '20' — needSeconds is hard-capped at SPAN_TAKE_SECONDS (16) so the
   *  $1.60 tier applies to every Scene/Customize take.
   *  EXACTLY-ONCE (owner spec): the take's Sora video id is persisted in project
   *  metadata (soraJobs[block], shape {id, status, createdAt}) the moment the API
   *  returns it, and a retry (even
   *  after a process restart) RESUMES that id via existingVideoId — never re-POST. */
  /** Generate ONE Veo take per motion window, starting each clip from the scene's
   *  DESIGNED STILL (owner Nov 2: "needs to make sure that it makes the video as
   *  clients want"). Every scene is its own window, so a 5-scene video is 5 calls.
   *  EXACTLY-ONCE per window: the operation name is persisted in project metadata
   *  (metadata.veoJobs[sceneKey]) the moment the API returns it; a retry (even after
   *  a process restart) RESUMES that operation — never a second paid POST.
   *  WALL CLOCK: windows are independent, so up to VEO_WINDOW_CONCURRENCY run at
   *  once (measured 54.7s per 4s call — five sequential calls would not fit the
   *  deadline). A single window failing does NOT kill the others: the successful
   *  takes are returned and the missing scenes fail individually downstream. */
  private async generateVeoTakes(
    span: SoraSpan,
    projectId: string,
    userId?: string,
    heroSource?: string,
    sceneByNumber?: Map<number, any>,
    sourceImageFor?: (sceneNumber: number) => string | undefined,
    /** FACELESS: a failed window is STATED and falls back to its still, never fatal. */
    softFail = false,
    /** Per-window hooks.
     *  - `onTake`: called the MOMENT a window's take lands, not when the whole span
     *    resolves, so a span deadline can no longer discard motion already paid for
     *    (defect A1).
     *  - `joinSteersLastFrame`: whether THIS mode's join actually consumes a
     *    `lastFrame`. Faceless dissolves with xfade and never reads one (defect A5). */
    hooks: { onTake?: (sceneNumber: number, takePath: string) => void; joinSteersLastFrame?: boolean } = {},
    /** THE CAST (owner, Nov 30): the anchor picture every window's still is drawn from,
     *  so the Veo call's FIRST FRAME is the same person as every other scene. */
    cast?: CastRender | null,
  ): Promise<Map<number, string>> {
    const takes = new Map<number, string>();
    const windows = span.windows ?? [];
    if (!windows.length) return takes;
    // ONE STILL PER SCENE, RENDERED ONCE (owner Nov 2 — scenes must not be merged,
    // chained or re-drawn): a scene's designed still is ALSO the previous clip's
    // join target (`lastFrame`), so with up to VEO_WINDOW_CONCURRENCY windows in
    // flight two calls legitimately ask for the SAME picture. The promise cache makes
    // that exactly one render — never a second paid still, never a stale one.
    const stillPromises = new Map<number, Promise<string>>();
    const stillFor = (sceneNumber: number): Promise<string> => {
      const scene = sceneByNumber?.get(sceneNumber);
      if (!scene) {
        return Promise.reject(new Error(`scene ${sceneNumber} record missing — cannot render the still the motion clip (or its join) needs`));
      }
      let p = stillPromises.get(sceneNumber);
      if (!p) {
        p = this.renderSceneStillForMotion(scene, projectId, sourceImageFor?.(sceneNumber), userId, cast);
        stillPromises.set(sceneNumber, p);
      }
      return p;
    };
    const outcomes = await mapLimit(windows, VEO_WINDOW_CONCURRENCY, async (w, index) => {
      const sceneKey = `block${span.soraBlock}-scene${w.sceneNumber}`;
      const scene = sceneByNumber?.get(w.sceneNumber);
      const nextWindow = windows[index + 1];
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;
      try {
        // PER-WINDOW DEADLINE (see VEO_WINDOW_DEADLINE_MS): create + poll + download
        // for THIS window only, so one hung window is abandoned here instead of at
        // the span budget and the rest of the video proceeds. The deadline does not
        // cancel the call in flight, so a take that lands late still reaches
        // `hooks.onTake` — A1's guarantee that a landed take is never lost stands.
        const takePath = await withDeadline((async () => {
          const stillPath = await stillFor(w.sceneNumber);
          // JOIN STEERING (owner Nov 2): clips 1..n-1 are told to END on the NEXT
          // scene's designed picture. The LAST clip sends no lastFrame — there is no
          // next picture to land on. A missing target fails LOUD (no silent drop).
          //
          // ONLY WHERE THE JOIN CONSUMES IT (defect A5). Faceless joins with xfade and
          // never reads a lastFrame, so sending one there steered the picture for no
          // reason, shipped a base64 1024×1792 PNG on every call, and let Vertex refuse
          // an OPTIONAL input — a deterministic non-retryable error that killed an
          // 8-second window the mode did not need.
          const lastFramePath = hooks.joinSteersLastFrame === false || !nextWindow
            ? undefined
            : await stillFor(nextWindow.sceneNumber);
          const takePath = await this.generateOneVeoWindow(
            span, w, projectId, sceneKey, heroSource, scene, stillPath, lastFramePath, userId, cast,
          );
          // A1: land the take NOW — the span-level deadline must never be able to
          // discard a window that already finished.
          hooks.onTake?.(w.sceneNumber, takePath);
          return takePath;
        })(), veoWindowDeadlineMs(), `Veo window ${sceneKey}`);
        trace(`veo_window_ready project=${projectId} window=${sceneKey} elapsedMs=${elapsed()}`);
        return { sceneNumber: w.sceneNumber, takePath, error: undefined as string | undefined };
      } catch (err: any) {
        const message = String(err?.message || err);
        // ONE line per window outcome, always carrying the window and how long it
        // took: `veo_window_timed_out` (abandoned at the per-window deadline),
        // `veo_window_takes_failed` (the call itself failed) and `veo_window_ready`
        // above. A silent window is what made this class of defect invisible.
        trace(`${/timed out/i.test(message) ? 'veo_window_timed_out' : 'veo_window_takes_failed'} project=${projectId} window=${sceneKey} elapsedMs=${elapsed()} error=${message}`);
        return { sceneNumber: w.sceneNumber, takePath: undefined as string | undefined, error: message };
      }
    });
    const failures = outcomes.filter((o) => !o.takePath);
    for (const o of outcomes) if (o.takePath) takes.set(o.sceneNumber, o.takePath);
    if (failures.length) {
      trace(`veo_windows_failed project=${projectId} block=${span.soraBlock} failed=[${failures.map((f) => f.sceneNumber).join(',')}] ok=${takes.size}`);
      if (softFail) {
        // FACELESS: name the window that lost its motion on ITS OWN scene record,
        // then let it render its still. The reason reaches the client instead of
        // being swallowed by a retry loop or a dead project.
        for (const f of failures) {
          const sc = sceneByNumber?.get(f.sceneNumber);
          if (sc?.id) await this.recordMotionFallback(sc.id, String(f.error || 'no error detail'));
        }
      } else if (takes.size === 0) {
        // Nothing succeeded → surface the REAL reason for the whole span (credentials
        // vs service account vs retired model vs rejected image), never a bare count.
        throw new Error(failures.map((f) => f.error).filter(Boolean).join(' | ') || 'all Veo motion windows failed');
      }
    }
    return takes;
  }
  /** Generate ONE Veo window take: render the scene's designed still, send it as the
   *  image-to-video FIRST FRAME, then fit the returned clip to the scene's planned
   *  narration window (trim or gentle slow-down — never a frozen tail). At most ONE
   *  retry, and only on a proven objective failure. */
  private async generateOneVeoWindow(
    span: SoraSpan,
    w: MotionWindow,
    projectId: string,
    sceneKey: string,
    heroSource?: string,
    scene?: any,
    stillPathArg?: string,
    lastFramePath?: string,
    userId?: string,
    cast?: CastRender | null,
  ): Promise<string> {
    // A4: this call renders THIS window's beat at THIS window's real length — never
    // the span's "16-second single take" text, which described the other beat too.
    const windowPrompt = buildMotionWindowPrompt(w, scene, heroSource);
    // What the call COSTS is the legal Veo duration; what the scene NEEDS is its own
    // planned narration window. They are deliberately different numbers.
    const billedSeconds = Number.isFinite(w.motionSeconds) ? w.motionSeconds : VEO_CALL_SECONDS;
    const sceneSeconds = Number.isFinite(scene?.duration) ? scene.duration : billedSeconds;
    // IMAGE-TO-VIDEO: the scene's designed still (brief + the client's uploaded photo,
    // exactly as the still renderer builds it) is the clip's FIRST FRAME. If the still
    // cannot be produced this throws LOUD — never a silent text-to-video downgrade.
    // The pre-pass resolves it (once per scene, shared with the previous clip's
    // lastFrame); the fallback keeps this method correct on its own.
    const stillPath = stillPathArg || await this.renderSceneStillForMotion(scene, projectId, undefined, userId, cast);
    // THE TAKE'S FIRST FRAME IS THE CAST'S PICTURE (owner, Nov 30): the scene's still is
    // drawn from the anchor reference, and the anchor scene's own still IS the reference.
    trace(`veo_first_frame project=${projectId} ${sceneKey} still=${path.basename(String(stillPath || 'none'))} cast=${cast ? (scene?.sceneNumber === cast.anchorScene ? 'anchor' : 'anchored') : 'none'}`);
    let persistedOp: string | undefined = await this.loadVeoTakeOperation(projectId, sceneKey);
    let lastError: string | undefined;
    for (let attempt = 1; attempt <= VEO_WINDOW_MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        if (!isRetryableVeoFailure(lastError)) {
          trace(`veo_window_no_retry project=${projectId} ${sceneKey} reason=deterministic_failure`);
          break;
        }
        const backoffMs = SCENE_SORA_RETRY_BACKOFF_MS[attempt - 1] || 10_000;
        trace(`veo_window_retry_${attempt - 1} project=${projectId} ${sceneKey} attempt=${attempt}/${VEO_WINDOW_MAX_ATTEMPTS} backoff=${backoffMs}ms`);
        await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
      }
      const result = await paidCall({ projectId, kind: 'veo' }, () => veoVideoService.generateSceneVideo({
        prompt: windowPrompt,
        sceneKey,
        existingOperationName: persistedOp, // exactly-once: never a second paid POST
        onOperationCreated: (operation) => {
          persistedOp = operation;
          void this.persistVeoTakeOperation(projectId, sceneKey, operation);
        },
        durationSeconds: billedSeconds,
        imagePath: stillPath,
        // JOIN STEERING: end this clip on the NEXT scene's designed still.
        ...(lastFramePath ? { lastFramePath } : {}),
      }));
      if (result.operationName) persistedOp = result.operationName;
      if (result.success && result.videoPath) {
        const dir = path.join(process.cwd(), 'temp', 'scene-projects', projectId);
        fs.mkdirSync(dir, { recursive: true });
        const slicedPath = path.join(dir, `veo-${sceneKey}.mp4`);
        await sliceSoraTake(result.videoPath, slicedPath, 0, billedSeconds);
        // NARRATION SYNC — INSIDE THE STRETCH CAP (owner outcome, Nov 11). The take
        // lands on the scene's planned window, but it is never slowed past
        // MAX_TAKE_STRETCH_RATIO to get there: an 8s take stretched into a 15s slot
        // crawls at 1.875x. Past the cap the take plays at the cap and the rest of
        // the slot holds its last frame at assembly (freezeTail), so no paid second
        // is dropped and no shot is visibly slowed.
        const fittedSeconds = cappedTakeFitSeconds(sceneSeconds, billedSeconds);
        await fitClipToDuration(slicedPath, fittedSeconds);
        await this.recordVeoCost(projectId, sceneKey, result.billedSeconds ?? billedSeconds);
        void this.markVeoJobStatus(projectId, sceneKey, 'completed');
        trace(`veo_window_take_fitted project=${projectId} ${sceneKey} billed=${result.billedSeconds}s scene=${sceneSeconds}s fitted=${fittedSeconds}s still=${stillPath ? 'yes' : 'no'} lastFrame=${result.usedLastFrame ? 'yes' : 'no'} usd=${veoCostUsd(result.billedSeconds ?? billedSeconds)}`);
        return slicedPath;
      }
      lastError = result.error || 'no video path';
      trace(`veo_window_attempt_failed project=${projectId} ${sceneKey} attempt=${attempt} error=${lastError} op=${persistedOp || 'none'}`);
    }
    // PROPAGATE THE REAL REASON (owner Oct 31): the client must be able to tell
    // "our credentials/role", "the service account is missing" and "the model was
    // retired" apart. The old throw dropped the underlying error entirely.
    throw new Error(`Veo window ${sceneKey} failed after ${VEO_WINDOW_MAX_ATTEMPTS} attempt(s): ${lastError || 'no error detail'}`);
  }
  /** THE CHECK THAT CAN FAIL (owner, Nov 30 — brief item 5): a delivered still must be
   *  ONE picture. A storyboard gutter is measurable: a near-uniform line sitting on a
   *  panel-grid fraction of the frame (1/4, 1/3, 1/2, 2/3, 3/4) that stands far above the
   *  frame's own edge energy and separates two sides by a real brightness step. All three
   *  of her real assets measure as panels; a single photograph does not.
   *
   *  A rejection is recorded on the scene AND on the project (the log says what was
   *  rejected and why) and fails the scene with a plain-words question for the client —
   *  it never reaches the assembly. A measurement that cannot run never refuses a video
   *  (that would refuse one for our own tooling) but is never silent either. */
  private async assertSingleFrameStill(stillPath: string, scene: any, projectId: string): Promise<void> {
    const sceneNumber = Number(scene?.sceneNumber) || 0;
    let report: StillFrameReport;
    try {
      report = await inspectStillFrame(stillPath);
    } catch (e: any) {
      trace(`still_frame_unmeasured project=${projectId} scene=${sceneNumber} error=${e?.message}`);
      return;
    }
    const medium = extractVisualMedium([String(scene?.visualPrompt || '')]);
    const style = styleVerdict(medium, report);
    const ok = report.ok && style.ok;
    const reason = !report.ok ? report.reason : style.reason;
    const record = {
      ok,
      seams: report.seams,
      flatRatio: report.flatRatio,
      ...(medium ? { medium: medium.text, mediumFamily: medium.family } : {}),
      ...(reason ? { reason } : {}),
    };
    try {
      const meta = await liveSceneMetadata(scene.id, {});
      await db.update(schema.videoScenes).set({
        metadata: { ...meta, singleFrame: record },
        updatedAt: new Date(),
      }).where(eq(schema.videoScenes.id, scene.id));
    } catch { /* best-effort: the trace below is the record of record */ }
    if (ok) {
      trace(`still_one_frame project=${projectId} scene=${sceneNumber} flat=${report.flatRatio} medium=${medium?.family ?? 'none'}`);
      return;
    }
    trace(`still_rejected project=${projectId} scene=${sceneNumber} reason=${reason}`);
    const clientMessage = singleFrameClientMessage(sceneNumber);
    try {
      await withProjectMetadataLock(projectId, async () => {
        const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
        if (!row) return;
        const meta = ((row.metadata as any) || {});
        const prev = Array.isArray(meta.singleFrameRejected) ? meta.singleFrameRejected : [];
        await db.update(schema.videoProjects).set({
          metadata: {
            ...meta,
            singleFrameRejected: [...prev, { sceneNumber, reason, seams: report.seams, flatRatio: report.flatRatio, clientMessage, at: new Date().toISOString() }],
          },
          updatedAt: new Date(),
        }).where(eq(schema.videoProjects.id, projectId));
      });
    } catch { /* best-effort */ }
    const err: any = new Error(`SCENE_NOT_ONE_FRAME scene ${sceneNumber}: ${reason}`);
    err.clientMessage = clientMessage;
    throw err;
  }
  /** Render (or reuse) the scene's DESIGNED STILL — the frame the motion clip must
   *  begin from. Same rules as the still path in processScene: a direct image URL is
   *  used pixel-exact, otherwise gpt-image-2 draws it from the scene's visual prompt
   *  with the client's uploaded photo as the reference subject. Cached on the scene
   *  metadata so a retry/regeneration never pays for the still twice, and so the
   *  record shows WHICH frame the motion began from. */
  private async renderSceneStillForMotion(scene: any, projectId: string, sourceImage?: string, userId?: string, cast?: CastRender | null): Promise<string> {
    if (!scene) throw new Error('scene record missing — cannot render the still the motion clip must start from');
    const cached = String((scene.metadata as any)?.motionStillPath || '');
    if (cached && fs.existsSync(cached)) return cached;
    // THE ANCHOR'S OWN STILL IS THE PICTURE THAT DEFINED THE CAST — it was drawn first
    // (and paid for), so this scene reuses it rather than drawing a second face.
    if (cast && cast.anchorPath && scene.sceneNumber === cast.anchorScene && fs.existsSync(cast.anchorPath)) return cast.anchorPath;
    const visualPrompt = String(scene.visualPrompt || '');
    const usableSource = sourceImage && !isVideoUrl(sourceImage) ? sourceImage : undefined;
    let stillPath: string;
    let sourceImageOutcome: SourceImageOutcome | undefined;
    if (isDirectImageUrl(visualPrompt)) {
      stillPath = await ensureLocalFile(visualPrompt, `motion still scene ${scene.sceneNumber}`);
    } else {
      // MOTION STILLS ARE RETRIEVABLE (owner, Nov 10): this used to pass `undefined`
      // as the userId, so a motion still was never uploaded to R2 and the frame a
      // Veo clip began from was unreachable after the run. Same call as the still
      // path, which has always passed it.
      const castReference = cast && cast.anchorPath && scene.sceneNumber !== cast.anchorScene && fs.existsSync(cast.anchorPath)
        ? cast.anchorPath
        : undefined;
      const result = await paidCall({ projectId, kind: 'image' }, () => renderingEngine.renderImage(
        buildSceneImagePrompt(visualPrompt, usableSource, sourceImageTreatmentForScene(scene)) + castPromptClause(cast, scene.sceneNumber, Boolean(castReference)),
        userId,
        usableSource,
        { size: '1024x1792', noText: true, ...(castReference ? { castReference } : {}) },
      ));
      if (result.castReference) trace(`cast_reference_used project=${projectId} scene=${scene.sceneNumber} reference=${result.castReference.reference}`);
      sourceImageOutcome = result.sourceImage;
      if (!result.success || !result.imageUrl) throw new Error(result.error || 'GPT Image 2 failed for the motion still');
      stillPath = await ensureLocalFile(result.imageUrl, `motion still scene ${scene.sceneNumber}`);
      // The Veo seed frame is measured too: a split screen here becomes a split-screen take.
      await this.assertSingleFrameStill(stillPath, scene, projectId);
    }
    try {
      const [row] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id, scene.id)).limit(1);
      const meta = ((row?.metadata as any) || {});
      await db.update(schema.videoScenes).set({
        metadata: {
          ...meta,
          motionStillPath: stillPath,
          // "Anything the client uploads must actually change the output" — the
          // motion path records the same source-image truth the still path does.
          ...(sourceImageOutcome ? {
            sourceImageUsed: sourceImageOutcome.used,
            sourceImageReference: sourceImageOutcome.reference,
            ...(sourceImageOutcome.reason ? { sourceImageSkippedReason: sourceImageOutcome.reason } : {}),
          } : {}),
        },
        updatedAt: new Date(),
      }).where(eq(schema.videoScenes.id, scene.id));
    } catch { /* best-effort */ }
    return stillPath;
  }
  /** COST ACCOUNTING: billed seconds and dollars per video, accumulated on the
   *  project under metadata.motionCost so real motion spend is observable instead of
   *  inferred. Keyed BY WINDOW, so a retry or a resume of the same window can never
   *  double-count — a video that fails halfway reports exactly what it spent. */
  /** DRAW THE ANCHOR SCENE FIRST (owner, Nov 30 2026). One paid still, drawn before
   *  anything else is bought, and the picture every other scene is drawn from. No cast
   *  reference is sent to it — it IS the reference — and the client's photo still reaches
   *  it when the photo belongs to this scene. The still is cached on the scene row, so
   *  the scene wave and the Veo pre-pass reuse it instead of paying twice. */
  private async renderCastAnchorStill(scene: any, projectId: string, sourceImage: string | undefined, userId: string | undefined, cast: SceneCast): Promise<string> {
    const visualPrompt = String(scene.visualPrompt || '');
    if (isDirectImageUrl(visualPrompt)) {
      throw new Error(`scene ${scene.sceneNumber} is a supplied picture, so it cannot define the cast`);
    }
    const usableSource = sourceImage && !isVideoUrl(sourceImage) ? sourceImage : undefined;
    const prompt = buildSceneImagePrompt(visualPrompt, usableSource, sourceImageTreatmentForScene(scene))
      + castPromptClause(cast, scene.sceneNumber, false);
    const result = await paidCall({ projectId, kind: 'image' }, () => renderingEngine.renderImage(
      prompt, userId, usableSource, { size: '1024x1792', noText: true },
    ));
    if (!result.success || !result.imageUrl) throw new Error(result.error || 'GPT Image 2 failed for the cast anchor still');
    const stillPath = await ensureLocalFile(result.imageUrl, `cast anchor still scene ${scene.sceneNumber}`);
    // The anchor DEFINES the cast for every other scene — it must be one picture first.
    await this.assertSingleFrameStill(stillPath, scene, projectId);
    try {
      const [row] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id, scene.id)).limit(1);
      const meta = ((row?.metadata as any) || {});
      await db.update(schema.videoScenes).set({
        metadata: {
          ...meta,
          motionStillPath: stillPath,
          castAnchorScene: scene.sceneNumber,
          ...(result.sourceImage ? {
            sourceImageUsed: result.sourceImage.used,
            sourceImageReference: result.sourceImage.reference,
            ...(result.sourceImage.reason ? { sourceImageSkippedReason: result.sourceImage.reason } : {}),
          } : {}),
        },
        updatedAt: new Date(),
      }).where(eq(schema.videoScenes.id, scene.id));
    } catch { /* best-effort: the run still has the path in memory */ }
    return stillPath;
  }
  private async recordVeoCost(projectId: string, sceneKey: string, billedSeconds: number): Promise<void> {
    try {
      // MERGE, NEVER REPLACE (defect C3): serialised per project and re-read INSIDE
      // the lock, so two concurrent windows each land their own `perWindow` entry
      // and the ledger totals both calls. This is money: under-reporting it is a
      // bug in the margin decision, over-reporting is a bug in the truth.
      await withProjectMetadataLock(projectId, async () => {
        const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
        if (!row) return;
        const meta = ((row.metadata as any) || {});
        const prev = (meta.motionCost as { perWindow?: Record<string, number> }) || {};
        const perWindow: Record<string, number> = { ...(prev.perWindow || {}) };
        if (perWindow[sceneKey] === undefined) perWindow[sceneKey] = billedSeconds;
        const total = Object.values(perWindow).reduce((a, b) => a + (Number(b) || 0), 0);
        const calls = Object.keys(perWindow).length;
        await db.update(schema.videoProjects)
          .set({ metadata: { ...meta, motionCost: { billedSeconds: total, calls, usd: veoCostUsd(total), perWindow } }, updatedAt: new Date() })
          .where(eq(schema.videoProjects.id, projectId));
        trace(`veo_cost project=${projectId} window=${sceneKey} billed=${billedSeconds}s total=${total}s calls=${calls} usd=${veoCostUsd(total)}`);
      });
    } catch { /* best-effort */ }
  }
  /** FACELESS FAIL-SOFT: state, on the scene, that its motion window was lost and
   *  why. The still is rendered in its place; nothing is hidden. */
  private async recordMotionFallback(sceneId: string, reason: string): Promise<void> {
    try {
      await db.update(schema.videoScenes).set({
        metadata: mergeCompletionMetadata(await liveSceneMetadata(sceneId, {}), { motionFallbackReason: reason }),
        updatedAt: new Date(),
      }).where(eq(schema.videoScenes.id, sceneId));
      trace(`motion_window_fallback scene=${sceneId} reason=${reason}`);
    } catch { /* best-effort */ }
  }
  /** Roll the per-scene fallbacks up onto the PROJECT so the client-facing record
   *  says which window lost its motion and why. */
  private async recordMotionFallbacks(projectId: string): Promise<void> {
    try {
      const rows: any[] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId, projectId));
      const lost = rows
        .filter((r) => (r.metadata as any)?.motionFallbackReason)
        .map((r) => ({ sceneNumber: Number(r.sceneNumber), reason: String((r.metadata as any).motionFallbackReason) }));
      if (!lost.length) return;
      const meta = mergeCompletionMetadata(await liveProjectMetadata(projectId, {}), { motionFallbacks: lost });
      await db.update(schema.videoProjects).set({ metadata: meta, updatedAt: new Date() }).where(eq(schema.videoProjects.id, projectId));
      trace(`motion_fallbacks project=${projectId} scenes=[${lost.map((l) => l.sceneNumber).join(',')}]`);
    } catch { /* best-effort */ }
  }
  /**
   * THE SUBMISSION RECEIPT MUST REACH A TERMINAL STATE (defect B2).
   *
   * `createApproval` writes a receipt row (`status:'approved'`, `payload.status:
   * 'processing'`, `payload.projectId`) before the paid work starts, and NOTHING
   * ever updated it — this is the first writer of the approvals table. Because
   * `getPendingApprovals` returns `pending|completed|failed`, the receipt was never
   * returned to the client at all: not a stuck badge, a row that vanished. A render
   * that then failed said nothing — a 201, then silence.
   *
   * The receipt is found by the projectId it was filed under (the worker never sees
   * the receipt id). The ROW status becomes 'failed' on a failure so the feed
   * returns it and the card can say what happened; a success keeps the receipt's own
   * status because the finished video already arrives as its own draft card and a
   * second, asset-less 'completed' receipt would be a dead card in the queue.
   */
  private async settleSubmissionReceipt(
    projectId: string,
    userId: string,
    outcome: { status: 'completed' | 'failed'; error?: string },
  ): Promise<void> {
    try {
      const rows: any[] = await db.select().from(schema.approvals).where(and(
        eq(schema.approvals.userId, userId),
        eq(schema.approvals.type, 'faceless'),
      ));
      const receipt = rows.find((r) => String((r.payload as any)?.projectId || '') === projectId);
      if (!receipt) return;
      const payload = {
        ...((receipt.payload as any) || {}),
        status: outcome.status,
        ...(outcome.error ? { error: outcome.error } : {}),
      };
      await db.update(schema.approvals).set({
        status: outcome.status === 'failed' ? 'failed' : receipt.status,
        payload,
        updatedAt: new Date(),
      }).where(eq(schema.approvals.id, receipt.id));
      trace(`receipt_settled project=${projectId} status=${outcome.status}`);
    } catch (err: any) {
      // Bookkeeping never fails a render — but it is never silent either.
      trace(`receipt_settle_failed project=${projectId} error=${err?.message}`);
    }
  }
  /** Persist a Veo window's operation name in project metadata under `veoJobs[sceneKey]`
   *  = {operation, status:'in_progress', createdAt} BEFORE polling (durable, exactly-once
   *  resume across retries / restarts). Best-effort: never fails the take. */
  private async persistVeoTakeOperation(projectId: string, sceneKey: string, operation: string): Promise<void> {
    try {
      // MERGE, NEVER REPLACE (defect C3): a lost `veoJobs` entry breaks exactly-once
      // resume — the next run would re-POST a window that is already paid for.
      await withProjectMetadataLock(projectId, async () => {
        const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
        if (!row) return;
        const meta = ((row.metadata as any) || {});
        const veoJobs = { ...(((meta as any).veoJobs as Record<string, { operation?: string; status?: string; createdAt?: string }>) || {}) };
        veoJobs[sceneKey] = { operation, status: 'in_progress', createdAt: new Date().toISOString() };
        await db.update(schema.videoProjects).set({ metadata: { ...meta, veoJobs }, updatedAt: new Date() }).where(eq(schema.videoProjects.id, projectId));
        trace(`veo_window_operation_persisted project=${projectId} ${sceneKey} op=${operation}`);
      });
    } catch (err: any) {
      trace(`veo_window_operation_persist_failed project=${projectId} ${sceneKey} error=${err?.message}`);
    }
  }
  /** Mark a Veo window job status (e.g. 'completed' after the take downloads).
   *  Best-effort: never fails the take. */
  private async markVeoJobStatus(projectId: string, sceneKey: string, status: string): Promise<void> {
    try {
      // Same read-modify-write of the SAME `veoJobs` object as the persist above, so
      // it takes the same per-project lock (defect C3).
      await withProjectMetadataLock(projectId, async () => {
        const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
        if (!row) return;
        const meta = ((row.metadata as any) || {});
        const veoJobs = { ...(((meta as any).veoJobs as Record<string, { operation?: string; status?: string; createdAt?: string }>) || {}) };
        const job = veoJobs[sceneKey];
        if (!job?.operation) return;
        veoJobs[sceneKey] = { ...job, status };
        await db.update(schema.videoProjects).set({ metadata: { ...meta, veoJobs }, updatedAt: new Date() }).where(eq(schema.videoProjects.id, projectId));
      });
    } catch { /* best-effort */ }
  }
  /** Load a persisted Veo window's operation name (exactly-once resume). */
  private async loadVeoTakeOperation(projectId: string, sceneKey: string): Promise<string | undefined> {
    try {
      const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
      const meta = ((row?.metadata as any) || {});
      return meta?.veoJobs?.[sceneKey]?.operation;
    } catch {
      return undefined;
    }
  }
  /** Persist a span take's Sora video id in project metadata under the plan-contract
   *  key `soraJobs[block]` with the ratified shape {id, status, createdAt?} (durable,
   *  exactly-once resume across process restarts / retries). Best-effort: never fails
   *  the take. */
  private async persistSoraTakeVideoId(projectId: string, block: number, videoId: string): Promise<void> {
    try {
      const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
      if (!row) return;
      const meta = ((row.metadata as any) || {});
      const soraJobs = { ...(((meta as any).soraJobs as Record<string, { id?: string; status?: string; createdAt?: string }>) || {}) };
      soraJobs[String(block)] = { id: videoId, status: 'in_progress', createdAt: new Date().toISOString() };
      await db.update(schema.videoProjects).set({ metadata: { ...meta, soraJobs }, updatedAt: new Date() }).where(eq(schema.videoProjects.id, projectId));
      trace(`span_sora_video_id_persisted project=${projectId} block=${block} id=${videoId}`);
    } catch (err: any) {
      trace(`span_sora_video_id_persist_failed project=${projectId} block=${block} error=${err?.message}`);
    }
  }
  /** Mark a span take's soraJob status (e.g. 'completed' after the take downloads).
   *  Best-effort: never fails the take. */
  private async markSoraJobStatus(projectId: string, block: number, status: string): Promise<void> {
    try {
      const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
      if (!row) return;
      const meta = ((row.metadata as any) || {});
      const soraJobs = { ...(((meta as any).soraJobs as Record<string, { id?: string; status?: string; createdAt?: string }>) || {}) };
      const job = soraJobs[String(block)];
      if (!job?.id) return;
      soraJobs[String(block)] = { ...job, status };
      await db.update(schema.videoProjects).set({ metadata: { ...meta, soraJobs }, updatedAt: new Date() }).where(eq(schema.videoProjects.id, projectId));
    } catch { /* best-effort */ }
  }
  /** Load a persisted span take's Sora video id (exactly-once resume). Reads the
   *  plan-contract `soraJobs[block].id`, with a legacy fallback to the short-lived
   *  `soraTakes[block].videoId` shape from the same day's earlier renders. */
  private async loadSoraTakeVideoId(projectId: string, block: number): Promise<string | undefined> {
    try {
      const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, projectId)).limit(1);
      const meta = ((row?.metadata as any) || {});
      const key = String(block);
      return meta?.soraJobs?.[key]?.id ?? meta?.soraTakes?.[key]?.videoId;
    } catch {
      return undefined;
    }
  }
  /** Persist a legacy-motion scene's Sora video id in the scene row metadata under
   *  the same shape as soraJobs — single scene job `soraJob: {id, status, createdAt?}`
   *  (exactly-once resume across retries / regenerateScene). Best-effort. */
  private async persistSceneSoraVideoId(sceneId: string, videoId: string): Promise<void> {
    try {
      const [row] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id, sceneId)).limit(1);
      if (!row) return;
      const meta = ((row.metadata as any) || {});
      await db.update(schema.videoScenes).set({ metadata: { ...meta, soraJob: { id: videoId, status: 'in_progress', createdAt: new Date().toISOString() } }, updatedAt: new Date() }).where(eq(schema.videoScenes.id, sceneId));
      trace(`scene_sora_video_id_persisted scene=${sceneId} id=${videoId}`);
    } catch (err: any) {
      trace(`scene_sora_video_id_persist_failed scene=${sceneId} error=${err?.message}`);
    }
  }
  /** Persist a legacy/per-scene Veo operation name on the scene row metadata under
   *  `veoJob: {operation, status, createdAt}` (exactly-once resume across retries /
   *  regenerateScene). Best-effort: never fails the scene. */
  private async persistSceneVeoOperation(sceneId: string, operation: string): Promise<void> {
    try {
      const [row] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id, sceneId)).limit(1);
      if (!row) return;
      const meta = ((row.metadata as any) || {});
      await db.update(schema.videoScenes).set({ metadata: { ...meta, veoJob: { operation, status: 'in_progress', createdAt: new Date().toISOString() } }, updatedAt: new Date() }).where(eq(schema.videoScenes.id, sceneId));
      trace(`scene_veo_operation_persisted scene=${sceneId} op=${operation}`);
    } catch (err: any) {
      trace(`scene_veo_operation_persist_failed scene=${sceneId} error=${err?.message}`);
    }
  }
  private async generateAudio(text:string,userId:string,sceneId:string,voice?: 'female'|'male'|'none',tone?: 'enthusiastic'|'calm'|'serious'|'warm'|'auto',voiceOpts?: SceneAudioVoiceOpts):Promise<{url?:string;localPath:string}> {
    return generateSceneAudio(text, userId, sceneId, voice, tone, voiceOpts);
  }
  async getProject(projectId:string,userId:string) {
    const [project]=await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id,projectId));
    if(!project||project.userId!==userId)return null;
    const scenes=await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId,projectId)).orderBy(asc(schema.videoScenes.sceneNumber));
    const done=scenes.filter(s=>s.status==='completed').length;
    // Re-sign stored R2 presigns on read: stored final_video_url/thumbnail/asset
    // URLs die after ~1h; the review view (VideoProjectProgress polls this) serves
    // them directly, so a stale URL = broken playback/Save/Download.
    const freshProject:any = (project.finalVideoUrl||project.thumbnailUrl)
      ? {...project,
         finalVideoUrl: project.finalVideoUrl?await refreshR2Url(project.finalVideoUrl):project.finalVideoUrl,
         thumbnailUrl: project.thumbnailUrl?await refreshR2Url(project.thumbnailUrl):project.thumbnailUrl}
      : project;
    const freshScenes = await Promise.all(scenes.map(async (s: any) => {
      if(!s.assetUrl&&!s.audioUrl) return s;
      return {...s,
        assetUrl: s.assetUrl?await refreshR2Url(s.assetUrl):s.assetUrl,
        audioUrl: s.audioUrl?await refreshR2Url(s.audioUrl):s.audioUrl};
    }));
    // UPLOADED-PHOTO PLACEMENT (owner Oct 30): expose what the renderer UNDERSTOOD
    // on the read path the app already polls (GET /api/studio/video-project/:id), so
    // the UI can show "your photo appears in scene 3" instead of the client having to
    // guess. Absent for a photo-less project with no stated placement — the payload
    // is byte-identical to before.
    const resolvedPlacement = resolveProjectSourceImagePlacement((project.metadata as any) || {}, scenes.map((sc: any) => ({ sceneNumber: sc.sceneNumber, duration: sc.duration })));
    return {
      project:freshProject,
      scenes:freshScenes,
      progress:scenes.length?Math.round(done/scenes.length*100):0,
      ...(resolvedPlacement ? { sourceImagePlacement: resolvedPlacement } : {}),
    };
  }
  async regenerateScene(sceneId:string,userId:string) { const [scene]=await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id,sceneId)); if(!scene)return null; const project=await this.getProject(scene.projectId,userId); if(!project)return null; const pmeta=((project.project.metadata as any)||{});
    // THE SAME PERSON ON A SINGLE-SCENE RE-RENDER (owner, Nov 30): the plan's cast and the
    // anchor picture already drawn for this video are reused, so regenerating scene 3
    // cannot quietly introduce a different face.
    const regenCastPlan = parseStoredCast((pmeta as any).cast);
    const regenCast: CastRender | null = regenCastPlan
      ? { ...regenCastPlan, anchorPath: String((pmeta as any)?.castAnchor?.path || '') }
      : null;
    // REGENERATION IS A PAID RENDER TOO (owner Nov 9 — the leak). Hiding the Scene box
    // closed new Scene projects but left this door open: a client holding an old Scene
    // project could still re-render one scene, which buys a still and a Veo window on a
    // mode we have closed. Same ONE rule as createProject, same plain 403, and it fires
    // before any provider call. A Faceless project regenerates exactly as before.
    if (sceneParkedForRequest(pmeta?.mode, await isSceneAllowedForUser(userId))) throw new SceneUnavailableError();
    // UPLOADED PHOTO ON REGENERATION (owner Oct 30): this passed `undefined`, so
    // re-running a scene silently dropped the client's photo and re-rendered it
    // from text alone. Resolve the same reference the worker used — re-signed
    // (presigned R2 links expire) and gated by the same placement rule.
    const heroSourceRaw = Array.isArray(pmeta.sourceImages)
      ? pmeta.sourceImages.find((u: any) => typeof u === 'string' && u.length > 0)
      : undefined;
    const heroSource = heroSourceRaw ? await refreshR2Url(heroSourceRaw) : undefined;
    const placement = normalizeSourceImagePlacement(pmeta.sourceImagePlacement);
    const projectScenes = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId, scene.projectId));
    const placementTargets = heroSource
      ? scenesForSourceImagePlacement(placement, projectScenes.map((sc: any) => ({ sceneNumber: sc.sceneNumber, duration: sc.duration })))
      : [];
    const regenSourceImage = sourceImageForScene(heroSource, placement, projectScenes.map((sc: any) => ({ sceneNumber: sc.sceneNumber, duration: sc.duration })), scene.sceneNumber);
    // ONE CLICK MUST NOT DESTROY A GOOD VIDEO (defect A3). This used to call
    // processScene with `mode` OMITTED and no take: shouldRenderStillInstead() was
    // false for a motion scene, so it entered the motion branch and threw "Motion
    // span take missing"; the scene was marked failed and processProject then marked
    // the WHOLE project failed. Now the project's own mode is passed, and a motion
    // scene is regenerated by RE-RUNNING ITS OWN WINDOW (exactly-once — the persisted
    // operation is resumed, never a second paid POST). If that window cannot be
    // produced, Faceless falls back to its still (stated on the scene) rather than
    // failing anything.
    const regenMode: 'faceless' | 'scene' = pmeta?.mode === 'faceless' ? 'faceless' : 'scene';
    let regenTakePath: string | undefined;
    if (scene.visualType !== 'still') {
      const regenSpans: SoraSpan[] = Array.isArray(pmeta.spans) ? pmeta.spans : [];
      const regenSpan = regenSpans.find((sp) => (sp.windows ?? []).some((w) => Number(w.sceneNumber) === Number(scene.sceneNumber)));
      const regenWindow = regenSpan?.windows.find((w) => Number(w.sceneNumber) === Number(scene.sceneNumber));
      if (regenSpan && regenWindow) {
        const sceneByNumber = new Map<number, any>(projectScenes.map((sc: any) => [sc.sceneNumber, sc]));
        try {
          const takes = await this.generateVeoTakes(
            { ...regenSpan, windows: [regenWindow], sceneNumbers: [regenWindow.sceneNumber] },
            scene.projectId, userId, heroSource, sceneByNumber,
            (n: number) => (Number(n) === Number(scene.sceneNumber) ? regenSourceImage : undefined),
            regenMode === 'faceless',
            // A single window has no next clip, so there is no join to steer.
            { joinSteersLastFrame: false },
          );
          regenTakePath = takes.get(regenWindow.sceneNumber);
        } catch (regenErr: any) {
          trace(`regen_window_failed project=${scene.projectId} scene=${scene.sceneNumber} error=${regenErr?.message}`);
        }
      }
    }
    await this.processScene(scene,userId,pmeta.voice,pmeta.tone,regenSourceImage,regenTakePath,{ allowPlanSpeak: Array.isArray((pmeta.narrationOverride as any)?.script) && (pmeta.narrationOverride as any).script.length > 0, allowLinkInBio: pmeta.linkInBioAllowed === true, brisk: Array.isArray((pmeta.narrationOverride as any)?.script) && (pmeta.narrationOverride as any).script.length > 0 },regenMode,regenCast);
    if (heroSource) await this.recordSourceImageOutcome(scene.projectId, placementTargets, pmeta);
    // A REGENERATION NEVER FAILS THE PROJECT (defect A3). processProject(skipGeneration)
    // marks the project failed when any scene is not completed — so a regeneration that
    // could not complete its own scene used to flip a good, finished video to 'failed'.
    // The scene carries the reason; the project keeps the status it had.
    const [regenAfter] = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.id, scene.id)).limit(1);
    if (regenAfter?.status !== 'completed') {
      trace(`regen_scene_not_completed project=${scene.projectId} scene=${scene.sceneNumber} status=${String(regenAfter?.status)}`);
      return scene.projectId;
    }
    await this.processProject(scene.projectId,userId,true); return scene.projectId; }
  /**
   * Resume-on-boot recovery. If the Railway process restarts (deploy, crash, scale),
   * fire-and-forget scene work dies with it and projects can sit in `generating` /
   * `assembling` forever. On boot (and periodically) mark those as failed so the UI
   * always resolves to a terminal state. Cheap + deterministic — we don't try to
   * resume mid-flight work, since the provider requests were killed with the process.
   */
  async recoverStaleProjects(minAgeMs = 0): Promise<number> {
    // Boot run (minAgeMs=0): fail every generating/assembling project — the process
    // just restarted, so nothing can be actively working. Periodic tick (minAgeMs>0):
    // only age-fail GENERATING projects. An 'assembling' project is mid-way through a
    // single long, non-resumable FFmpeg/xfade render with no updatedAt bumps (a 5-min /
    // 30–60-clip assembly can legitimately exceed the tick grace) — killing it would
    // throw away the whole render. Boot-run still rescues a truly stranded assembler
    // after a restart, and assembly errors are caught by try/catch → status fails.
    const candidateStatuses = minAgeMs > 0
      ? ['generating']
      : ['generating', 'assembling'];
    const candidates = await db.select().from(schema.videoProjects).where(or(
      ...candidateStatuses.map((s) => eq(schema.videoProjects.status, s as any)),
    ));
    if (candidates.length === 0) return 0;
    let stale = candidates;
    if (minAgeMs > 0) {
      // Periodic tick: only fail projects that have been idle for the grace period.
      // A healthy pipeline bumps scene/project updatedAt as scenes start/complete, so
      // anything younger than the cutoff is actively being worked — never fail it
      // (observed false positive: still+narration scene legitimately runs ~5.5 min,
      // the 5-min tick killed it 9ms after scene_complete).
      const cutoff = new Date(Date.now() - minAgeMs);
      const fresh: typeof candidates = [];
      stale = [];
      for (const p of candidates) {
        const scenes = await db.select().from(schema.videoScenes).where(eq(schema.videoScenes.projectId, p.id));
        const lastActivity = scenes.reduce((max: Date, s: any) => (s.updatedAt > max ? s.updatedAt : max), p.updatedAt);
        if (lastActivity >= cutoff) fresh.push(p); else stale.push(p);
      }
      trace(`watchdog_aged candidates=${candidates.length} fresh=${fresh.length} stale=${stale.length}`);
    }
    if (stale.length === 0) return 0;
    const ids = stale.map((p: any) => p.id);
    for (const pid of ids) {
      await db.update(schema.videoProjects).set({
        status: 'failed',
        metadata: mergeCompletionMetadata(await liveProjectMetadata(pid, {}), { error: 'Pipeline interrupted by service restart — regenerate this video', recoveredBy: 'resume-on-boot' }),
        updatedAt: new Date(),
      }).where(eq(schema.videoProjects.id, pid));
    }
    // Also fail any scene still stuck in generating/pending so per-scene UI reflects it.
    const stuckScenes = await db.select().from(schema.videoScenes).where(and(
      inArray(schema.videoScenes.projectId, ids),
      or(
        eq(schema.videoScenes.status, 'generating'),
        eq(schema.videoScenes.status, 'pending'),
      ),
    ));
    for (const sRow of stuckScenes) {
      await db.update(schema.videoScenes).set({
        status: 'failed',
        metadata: mergeCompletionMetadata(await liveSceneMetadata(sRow.id, {}), { error: 'Scene interrupted by service restart' }),
        updatedAt: new Date(),
      }).where(eq(schema.videoScenes.id, sRow.id));
    }
    trace(`recovered_stale_projects count=${stale.length} ids=${ids.map(i=>i.slice(0,8)).join(',')}`);
    return stale.length;
  }
  private watchdogStarted = false;
  /** Start the periodic stale-project watchdog (Railway-safe: setInterval, no long setTimeout).
   *  Boot run fails everything stranded (process just restarted — nothing can be actively
   *  working). Periodic ticks use an age grace so a healthy in-flight pipeline is never killed. */
  startWatchdog(intervalMs = 5 * 60 * 1000, staleGraceMs = 9 * 60 * 1000): void {
    if (this.watchdogStarted) return;
    this.watchdogStarted = true;
    // Run once immediately after boot, then on the interval.
    this.recoverStaleProjects().catch(e => trace(`watchdog_initial_failed error=${e.message}`));
    setInterval(() => {
      this.recoverStaleProjects(staleGraceMs).catch(e => trace(`watchdog_tick_failed error=${e.message}`));
    }, intervalMs);
    trace(`watchdog_started interval=${intervalMs}ms grace=${staleGraceMs}ms`);
  }
}
export const sceneVideoPipelineService = new SceneVideoPipelineService();

/**
 * Generate (or regenerate) ONE scene narration audio file in the project's SAME
 * voice/tone (project.metadata.voice/tone → resolveVoice → same OpenAI voice id),
 * via GPT-Audio first then the classic TTS chain. Standalone and instance-free so
 * the LINE_CHANGE auto-fix can re-voice an edited line without a full re-render.
 * Returns the R2 upload URL (if R2 configured) + the local file path.
 */
export async function generateSceneAudio(
  text: string,
  userId: string,
  sceneId: string,
  voice?: 'female' | 'male' | 'none',
  tone?: 'enthusiastic' | 'calm' | 'serious' | 'warm' | 'auto',
  opts?: SceneAudioVoiceOpts,
): Promise<{ url?: string; localPath: string }> {
  // CONTENT HYGIENE (owner Sep 28): NEVER voice plan-speak. The pipeline and
  // auto-fix paths pass finished copy by construction; this is the last-mile
  // guard so any escaped arc-template/planner-echo line is replaced with a
  // deterministic finished-copy fallback (cheap string check, no paid calls).
  // The LINE_CHANGE path passes allowPlanSpeak:true — the user's edited line is
  // their own authoritative copy and must be voiced verbatim.
  // RENDER #5 PREP: the last-mile hygiene guard is now a single pure sanitizer —
  // PLAN-SPEAK/echo replacement (allowPlanSpeak = the verbatim carve-outs: the
  // LINE_CHANGE path AND the owner's dictated narrationScript) PLUS the LINK-IN-
  // BIO DEFAULT BAN (owner product rule: generated narration never says link-in-
  // bio unless allowLinkInBio — an explicit owner/client request — is set).
  const sanitized = preTtsSanitize(text, { allowPlanSpeak: opts?.allowPlanSpeak, allowLinkInBio: opts?.allowLinkInBio, sceneId });
  if (sanitized.replaced) {
    console.warn(`[PIPELINE] narration_hygiene: ${sanitized.reason} before GPT-Audio (scene ${sceneId}): "${String(text).slice(0, 70)}"`);
    text = sanitized.text;
  }
  // SPOKEN FORM FOR SITE NAMES (owner Dec 21 — render d1faaf09: "dot com" ran together
  // as ".TOM"). The VOICE gets a spaced spoken form ("Empire Launch AI, dot com");
  // the stored/previewed script, captions, end card and every QC comparison keep the
  // real spelling — this string is handed to TTS only and never returned or stored.
  const spokenText = ttsSpokenForm(text);
  if (spokenText !== text) {
    trace(`scene_audio_spoken_form sceneId=${sceneId} original="${String(text).slice(0, 120)}" spoken="${spokenText.slice(0, 140)}"`);
  }
  // voice:'none' is the NO-voiceover sentinel. The caller never reaches here with
  // it (processScene guards with shouldGenerateSceneNarration), but normalize so
  // resolveVoice (typed 'female'|'male'|undefined) accepts the widened union.
  const g = voice === 'none' ? undefined : voice;
  const key = process.env.OPENAI_API_KEY;
  const dir = path.join(process.cwd(), 'temp', 'scene-audio');
  fs.mkdirSync(dir, { recursive: true });
  if (!key) return { localPath: path.join(dir, `${sceneId}.mp3`) };
  const uploadAudio = async (lp: string, mime: string): Promise<string | undefined> => {
    if (!r2Storage.isAvailable) return undefined;
    try {
      await fs.promises.copyFile(lp, `${lp}.r2-upload`);
      const up = await r2Storage.uploadLocalFile(`${lp}.r2-upload`, userId, 'video-scenes/audio', mime);
      return up.url;
    } catch {
      return undefined;
    }
  };
  // RENDER #5 PREP (owner script): a brisk-pace helm for the dictated 8-line
  // script — tighten PAUSES, never words (the planner already sized scenes from
  // the spoken rooms; this keeps the read inside the 30s band).
  // MOOD REACHES THE VOICE (owner Nov 12 — "pick Calm and the read is still the
  // default lively one"): mood used to stop at the planner prompt. When the client
  // left tone on auto/unset, the mood now decides the spoken delivery — one derived
  // tone feeds BOTH the gpt-audio voice id and the read-aloud instruction, so they
  // can never disagree. An explicit tone still wins (resolveDeliveryTone).
  const deliveryTone = resolveDeliveryTone(tone, opts?.mood);
  if (opts?.mood && (tone === undefined || tone === 'auto')) {
    trace(`scene_audio_mood_delivery sceneId=${sceneId} mood=${opts.mood} tone=${deliveryTone}`);
  }
  const readInstr = opts?.brisk
    ? ttsReadAloudInstruction(deliveryTone) + ' Speak at a naturally brisk, energetic pace with minimal pauses — concise and punchy, but never rushed.'
    : ttsReadAloudInstruction(deliveryTone);
  // ---- Attempt 1: gpt-audio (owner's explicitly-enabled model) via Chat Completions ----
  // gpt-audio does NOT map to /v1/audio/speech (404 "Invalid URL"). It is an audio
  // chat model: POST /v1/chat/completions with modalities:['text','audio'] + audio:{voice,format}.
  // Returns message.audio.data as base64 WAV. Verified 200 in prod ownership checks.
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-audio', modalities: ['text', 'audio'],
        audio: { voice: resolveVoice(g, deliveryTone, opts?.voiceId), format: 'mp3' },
        messages: [
          // TONE DIRECTION (task 316d1a2f): the gpt-audio chat model speaks the
          // user content in the style the system message sets — an energetic,
          // lively read, never a flat 'recording' monotone.
          // VERBATIM READ-BACK (owner Oct 8 — FAILED 5th re-test): gpt-audio is
          // a CHAT model; a tone-only system message made it answer conversationally
          // ("I love the energy, but I'm here to chat with anything you need to
          // chat about") instead of reading the scene script. Command it to speak
          // ONLY the provided text, word for word.
          { role: 'system', content: readInstr },
          { role: 'user', content: spokenText },
        ],
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (r.ok) {
      const j = await r.json();
      const aud = j?.choices?.[0]?.message?.audio;
      if (aud && aud.data) {
        const buf = Buffer.from(aud.data as string, 'base64');
        if (buf.length > 0) {
          const lp = path.join(dir, `${sceneId}.mp3`);
          fs.writeFileSync(lp, buf);
          trace(`scene_audio_model_ok model=gpt-audio voice=${resolveVoice(g, deliveryTone, opts?.voiceId)} sceneId=${sceneId}`);
          const url = await uploadAudio(lp, 'audio/mpeg');
          return { url, localPath: lp };
        }
      }
      trace(`scene_audio_model_failed model=gpt-audio status=no_audio sceneId=${sceneId}`);
    } else {
      trace(`scene_audio_model_failed model=gpt-audio status=${r.status} sceneId=${sceneId}`);
    }
  } catch (e: any) {
    trace(`scene_audio_gptaudio_err sceneId=${sceneId} err=${e?.message}`);
  }
  // ---- Attempt 2: classic TTS speech chain (/v1/audio/speech -> mp3) ----
  const localPath = path.join(dir, `${sceneId}.mp3`);
  const ttsModels = ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'];
  let response: Response | null = null;
  let lastStatus = 0;
  for (const model of ttsModels) {
    response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, voice: resolveVoice(g, deliveryTone, opts?.voiceId), input: spokenText, response_format: 'mp3',
        // gpt-4o-mini-tts supports spoken-delivery instructions (tts-1/tts-1-hd ignore extras).
        ...(model === 'gpt-4o-mini-tts' ? { instructions: readInstr } : {}),
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (response.ok) break;
    lastStatus = response.status;
    trace(`scene_audio_model_failed model=${model} status=${response.status} sceneId=${sceneId}`);
  }
  if (!response || !response.ok) throw new Error(`GPT Audio ${lastStatus}`);
  fs.writeFileSync(localPath, Buffer.from(await response.arrayBuffer()));
  let url: string | undefined;
  if (r2Storage.isAvailable) {
    const copyPath = `${localPath}.r2-upload`;
    fs.copyFileSync(localPath, copyPath);
    const up = await r2Storage.uploadLocalFile(copyPath, userId, 'video-scenes/audio', 'audio/mpeg');
    url = up.url;
  }
  return { url, localPath };
}
