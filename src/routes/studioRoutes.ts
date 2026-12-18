import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { aiRouter, RouterDecision } from '../services/aiRouter.js';
import { mediaUrlsFromPayload } from '../services/approvalPayloadRefresh.js';
import { collectApprovalSweepIds } from '../services/deleteApprovalSweep.js';
import { classifyDownload, downloadFailureBody } from '../services/downloadProxy.js';
import { resolveStreamTarget, buildStreamHeaders, parseByteRange, s3RangeHeader, authorizeStreamAccess, streamNotFoundBody, streamAuthRequiredBody } from '../services/videoStreamService.js';
import { findSession, sessionTokenFromRequest } from '../services/authSessions.js';
import { ffmpegRenderService } from '../services/ffmpegRenderService.js';
import { renderingEngine } from '../services/renderingEngine.js';
import { generateDesignAndRecord } from '../services/designGenerationService.js';
import { db, schema } from '../db/index.js';
import { eq, and, gte, count, desc, asc, ne, sql } from 'drizzle-orm';
import { mobileAuth } from '../middleware/mobileAuth.js';
import { denyDemo } from '../middleware/demoRefusal.js';
import { r2Storage } from '../services/r2StorageService.js';
import { sceneVideoPipelineService, MAX_SCENE_DURATION, PlanApprovalError, resolveSourceImagePlacementInput } from '../services/sceneVideoPipelineService.js';
import { isSceneUnavailableError, sceneRefusalBody } from '../services/sceneAccess.js';
import { VIDEO_MOODS, isValidMood, parseVoiceChoice } from '../services/voiceOptions.js';
import { validateOverlayPayload } from '../services/assemblyOverlays.js';
import { loadLockedFacts, saveLockedFacts } from '../services/memoryService.js';
import { restrictEditorReply } from '../services/editConsultantScope.js';
import { usageService } from '../services/usageService.js';

/**
 * THE PLAN-THEN-RENDER REFUSALS (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md). A refusal here
 * means NOTHING WAS MADE: it is answered with the sentence the client reads and the code
 * that names its cause, never a 500 and never a generic apology.
 */
function isPlanApprovalError(error: any): error is PlanApprovalError {
  return error instanceof PlanApprovalError || error?.name === 'PlanApprovalError';
}
function planRefusalStatus(code: PlanApprovalError['code']): number {
  if (code === 'PROJECT_NOT_FOUND') return 404;
  // PLAN_NOT_APPROVED / PLAN_CHANGED / PLAN_ALREADY_RENDERING: the request conflicts
  // with the stored plan, so the caller is answered — not retried, not guessed at.
  return 409;
}
const router = Router();

// Postgres `uuid` columns reject anything else with a 500 — guard before querying.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Keep rejected fire-and-forget pipeline promises visible in Railway logs. This
// is installed once at module load (rather than once per request) to avoid
// accumulating process listeners under load.
process.on('unhandledRejection', (reason: unknown) => {
  const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
  process.stderr.write(`[PIPELINE_UNHANDLED_REJECTION] ${detail}\n`);
});

// ─── Types ──────────────────────────────────────────────────────────────────

interface StudioRequest {
  userId?: string;
  brandId?: string;
  mode?: 'consult' | 'generate';            // 'consult' = chat-only, no generation
  request: string;
  attachments?: string[];
  conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  conversation?: Array<{ role: 'user' | 'assistant'; content: string }>;  // full consultant transcript (planner reads USER turns for the components inventory)
  components?: string[];                                                 // concrete relayed components the planner must include
  duration?: number;                        // Customize Video: requested duration (seconds)
  voice?: 'female' | 'male' | 'none';       // Voiceover gender (shared control) — 'none' = NO voiceover (silent video)
  tone?: 'enthusiastic' | 'calm' | 'serious' | 'warm' | 'auto';  // Voiceover tone
  sourceImages?: string[];                  // Screenshot/image uploads as source visuals
  actionHint?: string;                      // Studio-launch closing hint (suppressWand mode names the Launch Project button)
}

interface StudioResponse {
  status: 'completed' | 'needs_refinement' | 'ai_response' | 'error' | 'processing';
  mode?: 'consult' | 'generate';
  classification?: string;
  response?: string;                         // Natural language for user
  creationId?: string;                       // For async video tracking
  metadata?: any;                            // Pipeline trace + provider tags
  assets?: Array<{
    type: 'image' | 'video';
    url: string;
    thumbnailUrl?: string;
    platform?: string;
  }>;
  error?: string;
}

// ─── Durable memory: extract newly-confirmed facts ─────────────────────────────
function extractConfirmedFacts(
  req: { request: string; voice?: string; tone?: string; duration?: number; conversationHistory?: Array<{ role: string; content: string }> },
  decision: RouterDecision,
): Record<string, any> {
  const facts: Record<string, any> = {};
  const text = [req.request, ...(req.conversationHistory ?? []).map(m => `${m.role}: ${m.content}`)].join(' ').toLowerCase();
  if (req.voice) facts.voice = req.voice;
  if (req.tone) facts.tone = req.tone;
  if (typeof req.duration === 'number' && req.duration > 0) facts.duration = req.duration;
  if (!facts.voice) {
    if (/(female|woman|girl|her voice)/.test(text)) facts.voice = 'female';
    else if (/(male|man|guy|his voice|deep voice)/.test(text)) facts.voice = 'male';
  }
  if (!facts.tone) {
    if (/(calm|soothing|relaxed)/.test(text)) facts.tone = 'calm';
    else if (/(warm|friendly|cozy)/.test(text)) facts.tone = 'warm';
    else if (/(serious|professional|formal|authoritative)/.test(text)) facts.tone = 'serious';
    else if (/(enthusiastic|energetic|exciting|upbeat|hype)/.test(text)) facts.tone = 'enthusiastic';
  }
  if (typeof facts.duration !== 'number') {
    const m = text.match(/(\d+)\s*(?:seconds?|sec|s\b)/);
    if (m) facts.duration = Number(m[1]);
    else {
      const min = text.match(/(\d+)\s*minutes?/);
      if (min) facts.duration = Number(min[1]) * 60;
    }
  }
  const platform = decision.parameters?.platform;
  if (platform && /^(tiktok|instagram|youtube|etsy|shopify|facebook|pinterest|linkedin)$/i.test(String(platform))) {
    facts.platform = String(platform).toLowerCase();
  }
  return facts;
}
// ─── POST /api/studio/process ────────────────────────────────────────────────

// Reusable helper: resolve non-UUID user identifiers to real UUIDs
// (needed for FK inserts in creations, approvals, etc.)
const resolveUserId = async (raw: string): Promise<string | null> => {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(raw)) {
    // A valid UUID — look it up. NEVER create a user row from a request: that
    // is exactly how identity used to be forged (owner, Nov 27).
    try {
      const [existing] = await db.select({ id: schema.users.id })
        .from(schema.users).where(eq(schema.users.id, raw)).limit(1);
      return existing?.id ?? null;
    } catch (err) {
      console.warn('[StudioRoute] resolveUserId failed to look up user:', (err as Error).message);
      return null;
    }
  }

  // Try lookup by accessKey
  try {
    const [byKey] = await db.select({ id: schema.users.id })
      .from(schema.users).where(eq(schema.users.accessKey, raw)).limit(1);
    if (byKey) return byKey.id;
  } catch {}

  // Try email: raw@empirelaunch.ai
  try {
    const [byEmail] = await db.select({ id: schema.users.id })
      .from(schema.users).where(eq(schema.users.email, `${raw}@empirelaunch.ai`)).limit(1);
    if (byEmail) return byEmail.id;
  } catch {}

  return null;
};


router.post('/process', mobileAuth, async (req: Request, res: Response) => {
  try {
    const { userId, brandId, request, attachments, conversationHistory, actionHint } = req.body as StudioRequest;
    const { voice, tone, duration } = req.body as StudioRequest;
    const mode: 'consult' | 'generate' = (req.body as StudioRequest).mode || 'generate';

    if (!request || typeof request !== 'string') {
      return res.status(400).json({ status: 'error', error: 'request is required' });
    }

    // Identity is the verified session — never the `userId` in the body, which
    // any caller can type. mobileAuth has already refused a request without one.
    const uid = String((req as any).userId);

    // 1. Fetch brand context if brandId provided
    let brandContext: any = undefined;
    if (brandId) {
      try {
        const [brand] = await db.select()
          .from(schema.goals)
          .where(eq(schema.goals.id, brandId))
          .limit(1);
        if (brand) {
          brandContext = {
            name: brand.title,
            niche: brand.description?.match(/Empire Niche:\s*(.*?)(?:\.|$)/)?.[1] || '',
            archetype: brand.archetype,
          };
        }
      } catch {}
    }

    // 2. Load durable locked facts (decisions from prior sessions) and route
    const lockedFacts = await loadLockedFacts(uid, brandId || null);
    // WHICH CHAT IS ASKING (owner, Dec 2). The Edit box sends context:'editor';
    // its consultant may only ask about picks the editor can actually render.
    const chatContext = typeof (req.body as any)?.context === 'string' ? String((req.body as any).context) : undefined;
    const decision = await aiRouter.route({
      userId: uid,
      request,
      mode,
      brandContext,
      conversationHistory,
      lockedFacts,
      actionHint,
      context: chatContext,
    });

    // A PER-SECTION QUESTION CAN NEVER REACH HER (owner, Dec 2). The prompt above
    // tells the editor consultant the words sit in one place for the whole clip;
    // this is the guarantee. Any sentence about a part of the clip is removed and
    // replaced with the plain statement of what we will do instead — so a model
    // that ignores its instructions still cannot make a promise we cannot keep.
    if (chatContext === 'editor') {
      const guarded = restrictEditorReply(decision.response || '');
      if (guarded.rewritten) {
        console.warn('[StudioRoute] editor consultant asked about a part of the clip — replaced with the whole-clip answer');
        decision.response = guarded.text;
      }
    }

    console.log(`[StudioRoute] Routed: ${decision.classification} ${decision.needsRefinement ? '(needs refinement)' : ''}`);

    // 2b. Persist newly-confirmed facts into durable memory (best-effort). Only
    // writes real UUID users; sentinel/anonymous users are skipped by the service.
    const confirmed = extractConfirmedFacts({ request, voice, tone, duration, conversationHistory }, decision);
    if (Object.keys(confirmed).length > 0) {
      await saveLockedFacts(uid, brandId || null, confirmed);
    }

    // Consult mode — chat only, never trigger generation pipeline
    if (mode === 'consult') {
      const genTypes = ['video_creation', 'image_creation', 'video_editing', 'image_editing', 'final_rendering'];
      if (genTypes.includes(decision.classification)) {
        decision.classification = 'ai_assistant';
      }
      // needs_refinement and ai_assistant pass through normally below
    }

    // 3. Handle each classification
    if (decision.needsRefinement) {
      return res.json({
        status: 'needs_refinement',
        classification: decision.classification,
        response: decision.response || "Let me understand better — what specifically would you like to create?",
      } as StudioResponse);
    }

    if (decision.classification === 'ai_assistant') {
      return res.json({
        status: 'ai_response',
        classification: 'ai_assistant',
        response: decision.response || 'How can I help with your creative project?',
      } as StudioResponse);
    }

    // 4. Execute based on classification
    let assets: StudioResponse['assets'] = [];

    switch (decision.classification) {
      case 'image_creation':
      case 'image_editing': {
        try {
          // Use the user's uploaded design/reference image (if any) to drive GPT-Image,
          // else text-only. Frontend sends it as sourceImages[0] or imageUrl.
          // ZERO-SOURCE-IMAGE POLICY: sourceImages are INPUT-ONLY — they drive
          // the gpt-image-2 edits endpoint but are never stored, cached, or served.
          let designInputImage: string | undefined;
          const bodyImages = (req.body as any)?.sourceImages;
          if (Array.isArray(bodyImages) && bodyImages.length) designInputImage = String(bodyImages[0]);
          if (!designInputImage && typeof (req.body as any)?.imageUrl === 'string') designInputImage = (req.body as any).imageUrl;

          // ── Anti-copycat-gated design generation (owner hard rule) ──────────
          // generateDesignAndRecord resolves the client's harvested Vault DNA
          // server-side, renders the design via GPT Image 2, runs the uniqueness
          // gate (uniquenessService.validateUniqueness) on the GENERATED image
          // BEFORE any storage — Visual Pivot once, 409 if still not unique —
          // then records the completed design creation + approval row so the
          // Operations Design Center shows it. Never stores source images.
          const outcome = await generateDesignAndRecord({
            userId: uid,
            description: decision.prompt || request,
            brandId: brandId || null,
            sourceImageUrl: designInputImage,
            explicitNiche: (brandContext as any)?.niche || null,
            explicitArchetype: (brandContext as any)?.archetype || null,
            classification: decision.classification,
            category: decision.classification === 'image_editing' ? 'custom-edit' : 'custom-design',
          });

          if (!outcome.ok) {
            return res.status(outcome.httpStatus).json({
              status: 'error',
              classification: decision.classification,
              response: outcome.error || 'Design generation failed.',
              ...(outcome.uniqueness
                ? { metadata: { uniquenessScore: outcome.uniqueness.uniquenessScore, geometricScore: outcome.uniqueness.geometricScore, uniquenessReasoning: outcome.uniqueness.reasoning } }
                : {}),
            } as StudioResponse);
          }

          if (outcome.imageUrl) {
            assets.push({ type: 'image', url: outcome.imageUrl, thumbnailUrl: outcome.imageUrl });
          } else {
            return res.status(500).json({
              status: 'error',
              classification: decision.classification,
              response: 'Design generated but no image URL was returned.',
            } as StudioResponse);
          }
        } catch (imgErr: any) {
          console.error('[StudioRoute] Design generation failed:', imgErr.message);
          return res.status(500).json({
            status: 'error',
            classification: decision.classification,
            response: `Design generation failed: ${imgErr.message}`,
          } as StudioResponse);
        }
        break;
      }

      case 'video_creation': {
        // Resolve userId to a valid UUID — creation FK requires it
        const resolvedUserId = await resolveUserId(uid);
        if (!resolvedUserId) {
          return res.status(400).json({
            status: 'error',
            error: `Cannot create video: user "${uid}" not found. Please log in again.`,
          } as StudioResponse);
        }

        // ── Single-Shot Pipeline ─────────────────────────────────────────

        // Quota check — rolling 7-day window, no subscription table needed.
        // NOTE: Customize Video creations are stored with type='enhanced_video'
        // (the router classification 'video_creation' lives in metadata, not the
        // creations.type column), so count 'enhanced_video' here or the counter
        // always reads 0 and the 7/week limit never blocks. Failed jobs are
        // excluded so a transient provider/deploy failure does not permanently
        // consume a customer's weekly generation allowance.
        let videoCount = 0;
        try {
          const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
          const [countResult] = await db.select({ count: count() })
            .from(schema.creations)
            .where(and(
              eq(schema.creations.userId, resolvedUserId),
              eq(schema.creations.type, 'enhanced_video'),
              ne(schema.creations.status, 'failed'),
              gte(schema.creations.createdAt, sevenDaysAgo)
            ));
          videoCount = Number(countResult?.count ?? 0);
        } catch (quotaErr: any) {
          console.warn('[StudioRoute] Quota check failed, allowing video creation:', quotaErr.message);
        }
        if (Number(videoCount) >= 7 && !(await usageService.isOwnerUser(resolvedUserId))) {
          return res.status(429).json({
            status: 'error',
            error: 'You\'ve used 7/7 videos this week. Try again later when a slot frees up (rolling 7-day window).',
          } as StudioResponse);
        }

        // Generate source images if needed (sync — fast enough)
        let sourceImages: string[] = [];
        if (decision.requiresSourceImages) {
          try {
            const imgResult = await renderingEngine.render({
              scenes: [{
                sceneId: uuidv4().slice(0, 8),
                imagePrompt: `Product scene: ${decision.prompt}`,
                textOverlays: [],
                durationSeconds: 0,
                transition: 'none',
              }],
              pacing: 'slow',
            });
            if (imgResult.success) sourceImages = imgResult.sceneImages;
          } catch {}
        }

        // Create creation record with status 'processing'
        const creationId = uuidv4();
        const platforms = decision.parameters.platform
          ? [decision.parameters.platform]
          : ['tiktok', 'instagram_reel', 'youtube_shorts'];

        // Shared voiceover + duration + screenshot controls (Customize Video).
        // Persisted in metadata so the queue worker reads them from the job.
        // voice:'none' = NO voiceover: it flows through (truthy) so the worker
        // persists it and skips GPT-Audio — never silently dropped.
        const duration = Number.isFinite(Number(req.body.duration)) ? Number(req.body.duration) : undefined;
        const voice = (req.body.voice === 'female' || req.body.voice === 'male' || req.body.voice === 'none') ? req.body.voice : undefined;
        const tone = ['enthusiastic', 'calm', 'serious', 'warm', 'auto'].includes(req.body.tone) ? req.body.tone : undefined;
        // Planner-layer inputs (owner directive): the full consultant conversation +
        // the concrete relayed components. Persisted into creation metadata so the
        // queue worker (and any planner) can use them — never silently dropped.
        const conversation = Array.isArray(req.body.conversation)
          ? req.body.conversation.filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          : undefined;
        const components = Array.isArray(req.body.components)
          ? req.body.components.filter((c: any) => typeof c === 'string' && c.trim().length > 0)
          : undefined;

        try {
          await db.insert(schema.creations).values({
            id: creationId, userId: resolvedUserId, type: 'enhanced_video',
            title: decision.prompt.slice(0, 60), status: 'processing',
            metadata: {
              classification: 'video_creation',
              prompt: decision.prompt,
              platforms,
              pipeline_trace: 'pending',
              ...(duration ? { duration } : {}),
              ...(voice || tone ? { voiceover: { voice, tone } } : {}),
              ...(sourceImages.length ? { sourceImages } : {}),
              ...(components?.length ? { components } : {}),
              ...(conversation?.length ? { conversation } : {}),
            },
          });
        } catch (creationErr: any) {
          console.error('[StudioRoute] Failed to insert creation record:', creationErr.message);
          return res.status(500).json({
            status: 'error',
            error: 'Failed to create video record — please try again.',
          } as StudioResponse);
        }

        // Insert video job into queue — a setInterval worker picks it up.
        // This completely avoids the async-in-handler problem.
        const { insertVideoJob } = await import('../services/videoQueueService.js');
        await insertVideoJob({
          creationId,
          prompt: decision.prompt,
          platforms,
          sourceImages,
          resolvedUserId,
          brandContext,
        });

        res.json({
          status: 'processing',
          classification: 'video_creation',
          creationId,
          response: 'Video generation started — this takes 60–90 seconds. Check back shortly.',
        } as StudioResponse);

        return;
      }

      case 'video_editing': {
        // The id is needed by the first log line of this branch — declaring it
        // further down (next to the approval insert) threw a temporal-dead-zone
        // ReferenceError BEFORE any work ran, so an edit always 500'd.
        const creationId = uuidv4();
        const sourceVideo = attachments?.[0] || decision.parameters.sourceVideo;
        if (sourceVideo) {
          try {
            // ── Cleanup intent detection ────────────────────────────
            const cleanupKeywords = ['edit', 'clean up', 'cleanup', 'fix', 'trim', 'cut out pauses',
              'remove mistakes', 'remove filler', 'tighten', 'polish', 'refine'];
            const wantsCleanup = cleanupKeywords.some(kw =>
              request.toLowerCase().includes(kw.toLowerCase()),
            );

            let cleanedSource = sourceVideo;
            let cleanupEdits = 0;

            if (wantsCleanup) {
              console.log('[StudioRoute] Cleanup intent detected — running speech cleanup pipeline');
              try {
                // NEVER overwrite the client's own file (owner, Nov 30): the cut
                // lands in a separate temp file and the original stays intact.
                const cleanupOutput = path.join(process.cwd(), 'temp', 'cleanup', `studio_${creationId}.mp4`);
                fs.mkdirSync(path.dirname(cleanupOutput), { recursive: true });
                const cleanupResult = await renderingEngine.renderWithCleanup(
                  sourceVideo,
                  cleanupOutput,
                  uid,
                );
                if (cleanupResult.success) {
                  cleanedSource = cleanupResult.outputPath || sourceVideo;
                  cleanupEdits = cleanupResult.editsApplied;
                  console.log(`[StudioRoute] Cleanup applied: ${cleanupEdits} edits`);
                }
              } catch (cleanupErr: any) {
                console.warn('[StudioRoute] Cleanup failed, proceeding with original:', cleanupErr.message);
              }
            }

            const aiProvider = cleanupEdits > 0 ? 'Whisper + FFmpeg' : 'FFmpeg';
            console.log(`[PIPELINE] ffmpeg_start creation=${creationId}`);
                const renderResult = await ffmpegRenderService.render(cleanedSource, {
              platforms: decision.parameters.platform ? [decision.parameters.platform] : undefined,
              enableWatermark: !!decision.parameters.brandName,
              callToAction: decision.parameters.callToAction,
            });

            if (!renderResult.success) {
              return res.status(500).json({
                status: 'error',
                classification: decision.classification,
                response: `Video editing failed: ${(renderResult as any).error || 'FFmpeg render returned no output'}`,
              } as StudioResponse);
            }

            for (const out of renderResult.outputs) {
              assets.push({
                type: 'video',
                url: out.videoUrl,
                thumbnailUrl: out.thumbnailUrl,
                platform: out.platform,
              });
            }

              // Create approval for Operations page
              try {
                await db.insert(schema.approvals).values({
                  id: uuidv4(),
                  userId: uid,
                  type: 'edit',
                  status: 'pending',
                  payload: {
                    assetId: creationId,
                    title: cleanupEdits > 0
                      ? `Cleaned & Edited Video - ${decision.parameters.platform || 'custom'}`
                      : `Edited Video - ${decision.parameters.platform || 'custom'}`,
                    videoUrl: renderResult.outputs[0]?.videoUrl,
                    platforms: decision.parameters.platform ? [decision.parameters.platform] : ['custom'],
                    status: 'pending',
                    cleanupEdits,
                  },
                  createdAt: new Date(),
                  updatedAt: new Date(),
                });
              } catch (approvalErr: any) {
                console.warn('[StudioRoute] Failed to insert approval record:', approvalErr.message);
              }
          } catch (editErr: any) {
            console.error('[StudioRoute] Video editing failed:', editErr.message);
            return res.status(500).json({
              status: 'error',
              classification: decision.classification,
              response: `Video editing failed: ${editErr.message}`,
            } as StudioResponse);
          }
        }
        break;
      }

      case 'final_rendering': {
        // Same use-before-declaration as the edit branch above: the log line
        // below read `creationId` before it was declared, so it threw first.
        const creationId = uuidv4();
        const sourceVideo = attachments?.[0] || decision.parameters.sourceVideo;
        if (sourceVideo) {
          try {
            console.log(`[PIPELINE] ffmpeg_start creation=${creationId}`);
                const renderResult = await ffmpegRenderService.render(sourceVideo, {
              platforms: undefined,
              enableWatermark: !!decision.parameters.brandName,
              titleOverlay: decision.parameters.titleOverlay,
              callToAction: decision.parameters.callToAction,
            });

            if (!renderResult.success) {
              return res.status(500).json({
                status: 'error',
                classification: decision.classification,
                response: `Final rendering failed: ${(renderResult as any).error || 'FFmpeg render returned no output'}`,
              } as StudioResponse);
            }

            const aiProvider = 'FFmpeg';
            for (const out of renderResult.outputs) {
              assets.push({
                type: 'video',
                url: out.videoUrl,
                thumbnailUrl: out.thumbnailUrl,
                platform: out.platform,
              });
            }

              // Create approval for Operations page
              try {
                await db.insert(schema.approvals).values({
                  id: uuidv4(),
                  userId: uid,
                  type: 'render',
                  status: 'pending',
                  payload: {
                    assetId: creationId,
                    title: `Final Render - ${decision.prompt.slice(0, 50)}`,
                    videoUrl: renderResult.outputs[0]?.videoUrl,
                    status: 'pending',
                  },
                  createdAt: new Date(),
                  updatedAt: new Date(),
                });
              } catch (approvalErr: any) {
                console.warn('[StudioRoute] Failed to insert approval record:', approvalErr.message);
              }
          } catch (renderErr: any) {
            console.error('[StudioRoute] Final rendering failed:', renderErr.message);
            return res.status(500).json({
              status: 'error',
              classification: decision.classification,
              response: `Final rendering failed: ${renderErr.message}`,
            } as StudioResponse);
          }
        }
        break;
      }
    }

    if (assets.length === 0) {
      return res.status(500).json({
        status: 'error',
        classification: decision.classification,
        response: 'No assets were generated — the pipeline produced no output.',
      } as StudioResponse);
    }

    return res.json({
      status: 'completed',
      classification: decision.classification,
      response: `Generated ${assets.length} asset(s) from your request.`,
      assets,
    } as StudioResponse);
  } catch (error: any) {
    console.error('[StudioRoute] Processing failed:', error.message);
    return res.status(500).json({ status: 'error', error: error.message } as StudioResponse);
  }
});

// ─── GET /api/studio/creation/:id — Poll async video status ──────────────────

router.get('/creation/:id', mobileAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // FIRST: Check creations table (single-shot videos), scoped to the caller:
    // someone else's creation simply does not exist here.
    const [creation] = await db.select()
      .from(schema.creations)
      .where(and(eq(schema.creations.id, id), eq(schema.creations.userId, (req as any).userId)))
      .limit(1);

    if (creation) {
      const meta = (creation.metadata as any) || {};
      const response: StudioResponse = {
        status: creation.status === 'completed' ? 'completed'
          : creation.status === 'failed' ? 'error'
          : 'processing',
        classification: meta.classification || 'video_creation',
        creationId: creation.id,
        metadata: meta,
        response: creation.status === 'completed' ? 'Video is ready.'
          : creation.status === 'failed' ? `Generation failed: ${meta.error || 'unknown error'}\n\nPrompt sent: "${meta.prompt || 'unknown'}"`
          : 'Still generating...',
      };

      if (creation.status === 'completed' && creation.fileUrl) {
        response.assets = [{
          type: 'video',
          url: await refreshR2Url(creation.fileUrl),
          platform: (meta.platforms?.[0]) || 'tiktok',
        }];
      }
      return res.json(response);
    }

    // SECOND: Check video_projects table (scene-based pipeline)
    const [project] = await db.select()
      .from(schema.videoProjects)
      .where(eq(schema.videoProjects.id, id))
      .limit(1);

    if (!project) {
      return res.status(404).json({ status: 'error', error: 'Creation not found' });
    }

    // Gather scene progress for the project
    const scenes = await db.select()
      .from(schema.videoScenes)
      .where(eq(schema.videoScenes.projectId, id))
      .orderBy(asc(schema.videoScenes.sceneNumber));

    const completedScenes = scenes.filter(s => s.status === 'completed').length;
    const failedScenes = scenes.filter(s => s.status === 'failed').length;
    const totalScenes = scenes.length;
    const progress = totalScenes ? Math.round(completedScenes / totalScenes * 100) : 0;

    const projectMeta = (project.metadata as any) || {};
    const response: StudioResponse = {
      status: project.status === 'completed' ? 'completed'
        : project.status === 'failed' ? 'error'
        : 'processing',
      classification: 'video_creation',
      creationId: project.id,
      pipeline: 'scene-based',
      metadata: {
        ...projectMeta,
        sceneProgress: { completed: completedScenes, failed: failedScenes, total: totalScenes, progress },
        pipeline_trace: project.status,
      },
      response: project.status === 'completed' ? 'Video is ready.'
        : project.status === 'failed' ? `Generation failed. ${failedScenes} of ${totalScenes} scenes failed.`
        : project.status === 'assembling' ? `Assembling final video... ${completedScenes}/${totalScenes} scenes complete.`
        : project.status === 'generating' ? `Generating scenes... ${completedScenes}/${totalScenes} complete.`
        : `Scripting...`,
    };

    if (project.status === 'completed' && project.finalVideoUrl) {
      response.assets = [{
        type: 'video',
        url: await refreshR2Url(project.finalVideoUrl),
        platform: (projectMeta.platforms?.[0]) || 'tiktok',
      }];
    }

    return res.json(response);
  } catch (err: any) {
    console.error('[StudioRoute] Failed to fetch creation:', err.message);
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

// ─── GET /api/studio/assets — List user's creations for Operations page ─────

/**
 * Regenerate an expiring R2 signed URL. Cloudflare signed URLs expire after
 * 1 hour — calling this on read ensures Library always shows working URLs.
 */

/**
 * Extract the R2 object key from a stored URL (signed, public, or custom domain).
 * Key format: brands/{userId}/{type}/{uuid}.{ext}
 */
function extractR2Key(storedUrl: string): string | null {
  try {
    const url = new URL(storedUrl);
    // Case 1: Custom public URL (R2_PUBLIC_URL) — key is the entire pathname minus leading /
    const r2PublicUrl = process.env.R2_PUBLIC_URL;
    if (r2PublicUrl && storedUrl.startsWith(r2PublicUrl)) {
      return url.pathname.replace(/^\//, '');
    }
    // Case 2: R2 endpoint URL — pathname is /{bucket}/{key}
    if (storedUrl.includes('r2.cloudflarestorage.com')) {
      const parts = url.pathname.split('/');
      // ['', '{bucket}', 'brands', ...] → skip bucket
      return parts.slice(2).join('/');
    }
    return null;
  } catch {
    return null;
  }
}

async function refreshR2Url(storedUrl: string): Promise<string> {
  if (!storedUrl.includes('r2.cloudflarestorage.com')) return storedUrl;
  try {
    // Extract key from URL: https://{host}/{bucket}/{key}?{params}
    const url = new URL(storedUrl);
    const pathParts = url.pathname.split('/');
    // pathname is like /{bucket}/brands/... — skip bucket prefix
    const key = pathParts.slice(2).join('/');
    const fresh = await r2Storage.getSignedUrl(key);
    return fresh || storedUrl;
  } catch {
    return storedUrl; // fall back to stored URL on any failure
  }
}

router.get('/assets', mobileAuth, async (req: Request, res: Response) => {
  try {
    const uid = (req as any).userId;
    if (!uid) return res.status(400).json({ status: 'error', error: 'userId required' });

    const resolvedUserId = await resolveUserId(String(uid));
    if (!resolvedUserId) return res.status(400).json({ status: 'error', error: 'User not found' });

    // Fetch single-shot creations
    const creations = await db.select()
      .from(schema.creations)
      .where(eq(schema.creations.userId, resolvedUserId))
      .orderBy(desc(schema.creations.createdAt))
      .limit(50);

    const creationAssets = await Promise.all(creations.map(async c => {
      const fileUrl = c.fileUrl ? await refreshR2Url(c.fileUrl) : null;
      const thumbnailUrl = c.thumbnailUrl ? await refreshR2Url(c.thumbnailUrl) : null;
      return {
        id: c.id,
        type: c.type,
        title: c.title,
        status: c.status,
        fileUrl,
        thumbnailUrl,
        metadata: c.metadata,
        createdAt: c.createdAt,
        pipeline: 'single-shot',
      };
    }));

    // Also fetch completed scene-based video projects
    const projects = await db.select()
      .from(schema.videoProjects)
      .where(and(
        eq(schema.videoProjects.userId, resolvedUserId),
        eq(schema.videoProjects.status, 'completed')
      ))
      .orderBy(desc(schema.videoProjects.createdAt))
      .limit(25);

    const projectAssets = await Promise.all(projects.map(async p => {
      const fileUrl = p.finalVideoUrl ? await refreshR2Url(p.finalVideoUrl) : null;
      const thumbnailUrl = p.thumbnailUrl ? await refreshR2Url(p.thumbnailUrl) : null;
      return {
        id: p.id,
        type: 'enhanced_video',
        title: p.title,
        status: p.status,
        fileUrl,
        thumbnailUrl,
        metadata: { ...((p.metadata || {}) as any), sceneCount: p.sceneCount, totalDuration: p.totalDuration },
        createdAt: p.createdAt,
        pipeline: 'scene-based',
      };
    }));

    // Merge and sort by createdAt descending
    const assets = [...creationAssets, ...projectAssets]
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
      .slice(0, 50);

    res.json({ status: 'ok', assets });
  } catch (err: any) {
    console.error('[StudioRoute] Failed to fetch assets:', err.message);
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

// ─── GET /api/studio/download/:id — Proxy download (solves R2 CORS on mobile) ─
router.get('/download/:id', mobileAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const idStr = String(id); // req.params ids are typed string | string[]; downloadFailureBody needs a plain string
    // Identity is the VERIFIED session and nothing else (owner, Nov 27): the
    // token is checked against `auth_sessions`, and `?userId=` / `x-user-id` are
    // never read — an id the caller can type is not authentication.
    const session = await findSession(sessionTokenFromRequest(req));
    if (!session) return res.status(401).json(streamAuthRequiredBody());
    const resolvedUserId = session.userId;

    // Resolve the underlying media row across BOTH namespaces the Operations
    // page surfaces: single-shot creations AND scene-based video projects.
    // (Operations "video boxes" are video_projects rows — their file lives in
    // finalVideoUrl, not the creations table.)
    const [creation] = await db.select()
      .from(schema.creations)
      .where(and(eq(schema.creations.id, id), eq(schema.creations.userId, resolvedUserId)))
      .limit(1);

    const [project] = creation?.fileUrl ? [null] : await db.select()
      .from(schema.videoProjects)
      .where(and(eq(schema.videoProjects.id, id), eq(schema.videoProjects.userId, resolvedUserId)))
      .limit(1);

    // Classify what the id resolves to, with a CLEAR failure for rows that exist
    // but have nothing to download (e.g. project.status='failed' with no
    // finalVideoUrl, or a creation with no fileUrl). Bare 404 stays reserved for
    // genuinely unknown ids. The { failed: true } flag lets the frontend branch.
    const download = classifyDownload(creation, project);
    if (download.kind === 'not-found') return res.status(404).json({ error: 'Not found' });
    if (download.kind === 'no-media') {
      const { status, body } = downloadFailureBody(idStr, 'no-media', {
        projectStatus: project?.status ?? null,
      });
      return res.status(status).json(body);
    }

    // Extract R2 key and download via S3 client (avoids signed URL expiry entirely).
    // Fall back to metadata.r2Key (stored since the URL-clobber fix) when the
    // fileUrl formatting can't be parsed — legacy rows may hold dead local paths.
    const meta: any = download.meta || {};
    const r2Key = extractR2Key(download.mediaUrl) || (typeof meta.r2Key === 'string' ? meta.r2Key : null);
    if (!r2Key) {
      const { status, body } = downloadFailureBody(idStr, 'bad-key');
      return res.status(status).json(body);
    }

    const { r2Storage } = await import('../services/r2StorageService.js');
    const buffer = await r2Storage.downloadBuffer(r2Key);
    if (!buffer) {
      const { status, body } = downloadFailureBody(idStr, 'r2-missing');
      return res.status(status).json(body);
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="empirelaunch-${idStr.slice(0, 8)}.mp4"`);
    res.setHeader('Content-Length', buffer.length.toString());
    res.send(buffer);
  } catch (err: any) {
    console.error('[StudioRoute] Download proxy failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/studio/video/:projectId/stream — PLAY a finished video in a browser ─
//
// The one link the owner can actually open. A finished render lives only in R2,
// and the public site answers `/*.mp4` with HTML — so a link handed to her used
// to open a web page instead of her video. This route proxies the bytes with
// `video/mp4`, `Content-Disposition: inline` and real byte-range support, which
// is what a browser checks before it offers a play button.
//
// AUTH: OWNERSHIP-SCOPED, exactly like GET /api/studio/download/:id above.
// A project id is not a credential, and neither is a user id — user privacy is a
// non-negotiable. Identity comes from ONE place: a real session token verified
// against `auth_sessions`, sent as `Authorization: Bearer` or as `?token=`
// (a browser `<video src>` cannot set a header). `?userId=` and `x-user-id` are
// not read here at all, so knowing someone's user id no longer opens their
// video. The project query filters on (id, sessionUserId); a project that
// belongs to someone else answers with the SAME 404 as an unknown id: a 403
// would confirm the id is real. This route still only reads bytes of one
// already-rendered project — it never writes, lists, deletes or spends — and no
// other route's auth is touched.
router.get('/video/:projectId/stream', mobileAuth, async (req: Request, res: Response) => {
  const projectId = String(req.params.projectId || '');
  try {
    // 1. Who is asking? Only a session token can answer. `mobileAuth` has
    //    already refused an unauthenticated caller; this second, explicit check
    //    against `auth_sessions` means the route cannot be opened by removing
    //    the middleware, and no typed id can stand in for a session.
    const session = await findSession(sessionTokenFromRequest(req));
    const identified = authorizeStreamAccess({ sessionUserId: session?.userId });
    if (identified.kind === 'deny') return res.status(identified.status).json(identified.body);
    const ownerUserId = identified.userId;

    // 2. A non-uuid id would make Postgres raise `invalid input syntax for uuid`,
    //    which would surface as a 500. Answer the honest 404 instead.
    if (!UUID_RE.test(projectId)) {
      return res.status(404).json(streamNotFoundBody());
    }

    // 3. The project, scoped to the caller. Someone else's project simply does
    //    not exist here — the query cannot return it, so nothing can leak.
    const [project] = await db.select()
      .from(schema.videoProjects)
      .where(and(
        eq(schema.videoProjects.id, projectId),
        eq(schema.videoProjects.userId, ownerUserId),
      ))
      .limit(1);

    // 4. Belt and braces: the same gate decides, so an edit that drops the
    //    scope from the query above cannot silently reopen the route.
    const ownerCheck = authorizeStreamAccess({
      sessionUserId: ownerUserId,
      projectOwnerId: project?.userId ?? null,
    });
    if (ownerCheck.kind === 'deny') return res.status(ownerCheck.status).json(ownerCheck.body);

    const target = resolveStreamTarget(project ?? null);
    if (target.kind === 'not-found' || target.kind === 'no-video') {
      return res.status(target.status).json(target.body);
    }

    if (!r2Storage.isAvailable) {
      return res.status(503).json({
        status: 'error',
        error: "Video storage isn't configured on this server, so the file can't be played right now.",
        reason: 'R2 not configured',
        id: projectId,
      });
    }

    // Size first, so a Range request can be answered with 206/416 without
    // pulling the whole file through the backend.
    const head = await r2Storage.headObject(target.r2Key);
    if (!head) {
      return res.status(502).json({
        status: 'error',
        error: "This video's file is missing from storage, so there is nothing to play.",
        reason: 'Media missing from storage',
        id: projectId,
      });
    }

    const plan = buildStreamHeaders({
      id: projectId,
      size: head.size,
      rangeHeader: typeof req.headers.range === 'string' ? req.headers.range : null,
    });

    if (plan.status === 416) {
      for (const [k, v] of Object.entries(plan.headers)) res.setHeader(k, v);
      return res.status(416).end();
    }

    const range = parseByteRange(typeof req.headers.range === 'string' ? req.headers.range : null, head.size);
    const object = await r2Storage.getObjectStream(target.r2Key, s3RangeHeader(range));
    if (!object) {
      return res.status(502).json({
        status: 'error',
        error: "This video's file could not be read from storage right now.",
        reason: 'R2 read failed',
        id: projectId,
      });
    }

    for (const [k, v] of Object.entries(plan.headers)) res.setHeader(k, v);
    res.status(plan.status);

    // HEAD (curl -I, some players): headers only, never pipe the body.
    if (req.method === 'HEAD') {
      (object.body as any).destroy?.();
      return res.end();
    }

    object.body.on('error', (streamErr: any) => {
      console.error('[StudioRoute] Video stream failed mid-flight:', streamErr?.message || streamErr);
      if (!res.headersSent) {
        res.status(502).json({ status: 'error', error: 'Video stream failed', id: projectId });
      } else {
        res.destroy(streamErr);
      }
    });
    return object.body.pipe(res);
  } catch (err: any) {
    console.error('[StudioRoute] Video stream failed:', err?.message || err);
    if (res.headersSent) return res.destroy(err);
    return res.status(500).json({ status: 'error', error: err?.message || 'Video stream failed', id: projectId });
  }
});

// ─── DELETE /api/studio/creation/:id — Delete a creation + R2 file + approval ─
router.delete('/creation/:id', mobileAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const uid = String((req as any).userId);
    const { r2Storage } = await import('../services/r2StorageService.js');

    // Delete an R2 object (best-effort — never fail the row delete on R2 errors).
    const deleteR2 = async (url?: string | null) => {
      if (!url) return;
      const key = extractR2Key(url);
      if (key) { try { await r2Storage.deleteFile(key); } catch {} }
    };

    // Delete a video project, its scenes' R2 assets/audio, and the project row
    // (video_scenes cascades on project delete). Best-effort per child.
    const deleteProject = async (projectId: string): Promise<void> => {
      if (!projectId) return;
      const [proj] = await db.select()
        .from(schema.videoProjects)
        .where(and(eq(schema.videoProjects.id, projectId), eq(schema.videoProjects.userId, uid)))
        .limit(1);
      if (!proj) return;
      try {
        const scenes = await db.select()
          .from(schema.videoScenes).where(eq(schema.videoScenes.projectId, proj.id));
        for (const s of scenes) { await deleteR2(s.assetUrl); await deleteR2(s.audioUrl); }
      } catch {}
      await deleteR2(proj.finalVideoUrl);
      await deleteR2(proj.thumbnailUrl);
      try { await db.delete(schema.videoProjects).where(eq(schema.videoProjects.id, proj.id)); } catch {}
    };

    // Delete EVERY approval row referencing this run. Each faceless/twin run
    // leaves ~5 approvals (1 x type=faceless approved with payload.assetId =
    // project id + N x type=video completed with scene-level assetIds). Deleting
    // only the clicked one leaves siblings that resurrect as ghost cards once
    // their backing rows are gone (owner Oct 9 defect). Sweep by payload.assetId
    // AND payload.projectId across {creation, project, scene} ids.
    const deleteApprovalsFor = async (ids: string[]): Promise<void> => {
      if (!ids.length) return;
      try {
        await db.delete(schema.approvals).where(and(
          eq(schema.approvals.userId, uid),
          sql`(
            ${schema.approvals.payload}->>'assetId' = ANY(${ids}) OR
            ${schema.approvals.payload}->>'projectId' = ANY(${ids})
          )`,
        ));
      } catch {}
    };

    // ── Resolve the true underlying object(s) across all id namespaces ──
    // Operations surfaces items from 3 sources: approvals (their id or payload.assetId),
    // assets/creations (their id), and video-projects (video_projects.id). A single X must
    // delete the creation row + R2 file + its linked video_project(+scenes) + approvals no
    // matter which namespace the clicked id belongs to.

    // 1) Creation found by its own id.
    let creation = (await db.select()
      .from(schema.creations)
      .where(and(eq(schema.creations.id, id), eq(schema.creations.userId, uid)))
      .limit(1))[0];

    // 2) Creation resolved through an approval (approval.payload.assetId == id, OR approval.id == id).
    //    Keep the approval row itself too: an orphaned approval (one whose payload.assetId has no
    //    linked creations row) is still a valid delete target — e.g. the Operations "Untitled
    //    Project" card whose pipeline died before writing a creations row.
    let approvalRow: any = undefined;
    if (!creation) {
      const [ap] = await db.select().from(schema.approvals)
        .where(and(eq(schema.approvals.userId, uid), sql`${schema.approvals.payload}->>'assetId' = ${id}`))
        .limit(1);
      const approval = ap || (await db.select()
        .from(schema.approvals)
        .where(and(eq(schema.approvals.id, id), eq(schema.approvals.userId, uid)))
        .limit(1))[0];
      approvalRow = approval;
      if (approval?.payload?.assetId) {
        creation = (await db.select()
          .from(schema.creations)
          .where(and(eq(schema.creations.id, approval.payload.assetId), eq(schema.creations.userId, uid)))
          .limit(1))[0];
      }
    }

    // 3) Video project found by its own id → link back to the creation the scene
    //    pipeline wrote (metadata.projectId == this project id).
    const [projectById] = await db.select()
      .from(schema.videoProjects)
      .where(and(eq(schema.videoProjects.id, id), eq(schema.videoProjects.userId, uid)))
      .limit(1);
    if (!creation && projectById) {
      const [linked] = await db.select().from(schema.creations)
        .where(and(
          eq(schema.creations.userId, uid),
          sql`${schema.creations.metadata}->>'projectId' = ${projectById.id}`,
        ))
        .limit(1);
      creation = linked;
    }

    const projectId = creation?.metadata?.projectId || projectById?.id;
    // Capture scene ids BEFORE deleteProject cascades the video_scenes away;
    // their assetIds are what the completed-video approvals reference.
    let sceneIds: string[] = [];
    try {
      if (projectId) {
        const scenes = await db.select({ id: schema.videoScenes.id })
          .from(schema.videoScenes).where(eq(schema.videoScenes.projectId, projectId));
        sceneIds = scenes.map((s) => s.id);
      }
    } catch {}

    // ── Delete ────────────────────────────────────────────────────────────────
    // An orphaned approval (payload.assetId has no creations row and no video
    // project) is still a valid target: best-effort delete its R2 media, then the
    // approval row. 404 only when nothing — creation, project, nor approval — resolves.
    if (!creation && !projectId && !approvalRow) return res.status(404).json({ error: 'Not found' });

    if (approvalRow) {
      // Best-effort R2 media cleanup from the approval payload — never fail the
      // row delete on R2 errors (matches deleteR2's best-effort pattern above).
      for (const url of mediaUrlsFromPayload(approvalRow.payload)) {
        try { await deleteR2(url); } catch {}
      }
      try {
        await db.delete(schema.approvals).where(and(eq(schema.approvals.id, approvalRow.id), eq(schema.approvals.userId, uid)));
      } catch (err: any) {
        throw new Error('Failed to delete approval row: ' + (err?.message ?? err));
      }
    }

    // Delete in dependency order: project (+ scenes + R2) → creation (+ R2) → approvals.
    if (projectId) await deleteProject(projectId);
    if (creation) {
      await deleteR2(creation.fileUrl);
      await deleteR2(creation.thumbnailUrl);
      await db.delete(schema.creations).where(and(eq(schema.creations.id, creation.id), eq(schema.creations.userId, uid)));
    }
    // Sweep EVERY approval row of the run (faceless + completed scene receipts) —
    // including the orphan-approval click path where only approvalRow resolved.
    await deleteApprovalsFor(collectApprovalSweepIds({
      creationId: creation?.id,
      projectId,
      sceneIds,
      approvalAssetId: approvalRow?.payload?.assetId,
      approvalProjectId: approvalRow?.payload?.projectId,
    }));
    res.json({ status: 'ok', deleted: approvalRow?.id || id });
  } catch (err: any) {
    console.error('[StudioRoute] Delete failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

/** Scene-based video project endpoints. All work is persisted and runs after response. */
router.post('/video-project', mobileAuth, async (req: Request, res: Response) => {
  try {
    const rawUser = (req as any).userId;
    const resolvedUserId = await resolveUserId(typeof rawUser === 'string' ? rawUser : undefined as any);
    if (!resolvedUserId) return res.status(401).json({ status: 'error', error: 'Valid userId is required' });
    const { title, idea, platforms, style, script } = req.body;
    const durationTarget = Number(req.body.durationTarget || req.body.duration || 30);
    // Reject out-of-range durations up front with a clear message (3 min max).
    if (!Number.isFinite(durationTarget) || durationTarget < 1 || durationTarget > MAX_SCENE_DURATION) {
      return res.status(400).json({ status: 'error', error: `duration must be between 1 and ${MAX_SCENE_DURATION} seconds (3 minutes)` });
    }
    // THE ENGINE MODE (wiring fix, Dec 18): this route never forwarded `mode`, so
    // createProject defaulted every request to 'scene' and the Faceless strict pass
    // (her whole sentences only, mode==='faceless') never ran on the real chat path.
    // Accepts ONLY 'faceless' | 'scene'; absent = 'scene' so existing callers are
    // unchanged. Anything else is a readable 400 and nothing is created.
    let projectMode: 'faceless' | 'scene' = 'scene';
    if (req.body.mode !== undefined && req.body.mode !== null && String(req.body.mode).trim() !== '') {
      const m = String(req.body.mode).trim().toLowerCase();
      if (m !== 'faceless' && m !== 'scene') {
        return res.status(400).json({ status: 'error', error: `Invalid mode "${req.body.mode}". Allowed: faceless, scene` });
      }
      projectMode = m;
    }
    // Shared voiceover controls (same options as Customize Video) + screenshot source images.
    // voice:'none' = NO voiceover mode: persists as metadata.voice so processScene
    // skips GPT-Audio narration → silent final MP4 (never silently dropped).
    const voice = (req.body.voice === 'female' || req.body.voice === 'male' || req.body.voice === 'none') ? req.body.voice : undefined;
    const tone = ['enthusiastic', 'calm', 'serious', 'warm', 'auto'].includes(req.body.tone) ? req.body.tone : undefined;
    // THE PICKED VOICE (owner, 23 Nov): the voice chosen in the picker reaches the
    // narration call. Absent / 'auto' = today's gender+tone behaviour (unchanged);
    // an id we cannot speak is a 400 with the real list, never a silent swap.
    const voiceChoice = parseVoiceChoice(req.body.voiceId);
    if (!voiceChoice.ok) return res.status(400).json({ status: 'error', error: voiceChoice.error });
    // Owner-locked mood (now applies to Scene-Based, shared with Faceless/Twin set).
    // Accept lowercase/trimmed; 'auto'/empty -> undefined (no mood hint). Reject invalid.
    let mood: string | undefined;
    if (req.body.mood !== undefined && req.body.mood !== null && String(req.body.mood).trim() !== '' && String(req.body.mood).toLowerCase() !== 'auto') {
      const m = String(req.body.mood).toLowerCase();
      if (!isValidMood(m)) {
        return res.status(400).json({ status: 'error', error: `Invalid mood "${req.body.mood}". Allowed: ${VIDEO_MOODS.join(', ')}` });
      }
      mood = m;
    }
    const sourceImages = Array.isArray(req.body.sourceImages)
      ? req.body.sourceImages.filter((u: any) => typeof u === 'string' && u.length > 0)
      : req.body.sourceImages;
    // Planner-layer inputs (owner directive): the FULL consultant conversation and
    // the concrete relayed components. The planner reads USER turns of the
    // conversation to build the COMPONENTS INVENTORY; both are persisted into the
    // project metadata for auditability. Never silently dropped.
    const conversation = Array.isArray(req.body.conversation)
      ? req.body.conversation.filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      : undefined;
    const components = Array.isArray(req.body.components)
      ? req.body.components.filter((c: any) => typeof c === 'string' && c.trim().length > 0)
      : undefined;
    if (!idea || typeof idea !== 'string') return res.status(400).json({ status: 'error', error: 'idea is required' });
    // UPLOADED-PHOTO PLACEMENT (owner Oct 30): "background for the whole video" /
    // "one scene" / "these scenes" / "from this point on" / "don't use it". An
    // explicit placement object beats the deterministic chat parser; malformed
    // input is a 400 with a readable message — a half-parsed object is NEVER
    // stored. Absent ⇒ unchanged legacy behaviour (scene 1 only).
    const placementInput = resolveSourceImagePlacementInput((req.body as any).sourceImagePlacement, {
      ...(Number.isFinite(durationTarget) ? { durationSeconds: durationTarget } : {}),
    });
    if (!placementInput.ok) {
      return res.status(400).json({ status: 'error', error: placementInput.error });
    }
    // ON-SCREEN OVERLAYS (owner Nov 4 — her launch video's blinking bottom bar).
    // The assembly pass has honoured `metadata.onScreenOverlays` since render #7,
    // but THIS route never forwarded it, so the only scene endpoint could not carry
    // an overlay spec at all: the bar was unreachable from the product, not broken
    // in the renderer. Validated here the way the approval route validates it —
    // malformed input is a readable 400 and nothing is stored (never a half-parsed
    // object that draws something the client did not ask for).
    const overlaysInput = validateOverlayPayload((req.body as any).onScreenOverlays);
    if (!overlaysInput.ok) {
      return res.status(400).json({ status: 'error', error: overlaysInput.error });
    }
    const projectInput = {
      userId: resolvedUserId,
      title: title || idea.slice(0, 80),
      idea,
      platforms,
      style,
      durationTarget,
      script,
      // THE MODE THE REQUEST ASKED FOR — absent = 'scene' (see the parse above).
      mode: projectMode,
      voice,
      voiceId: voiceChoice.voice,
      tone,
      mood,
      sourceImages,
      // Persisted by createProject to metadata.onScreenOverlays (normalized), and
      // consumed by the assembly pass (bottomBar / bottomBarBlink / perScene / flash).
      ...(overlaysInput.value ? { onScreenOverlays: overlaysInput.value } : {}),
      // Uploaded-photo placement (owner Oct 30): validated above through the ONE
      // shared helper ({mode:'background'|'scene'|'none', sceneNumbers:[...],
      // requestedSeconds?, anchor, fit, treatment, stated}), persisted to
      // metadata.sourceImagePlacement by createProject; absent ⇒ scene 1 only.
      sourceImagePlacement: placementInput.placement ?? undefined,
      conversation,
      components,
    };
    // ── PHASE 1 OF THE LAUNCH: THE PLAN, NOT THE RENDER (owner, Dec 11) ─────────────
    // `planOnly:true` builds and stores the plan on a DRAFT project and returns the exact
    // spoken lines, the dropped list and the end card — no image, no voice, no Veo, no
    // quota. The client reads the words, then `POST /video-project/:id/render` renders
    // that same stored plan and refuses if it would say anything else.
    const planOnly = req.body.planOnly === true || req.body.planOnly === 'true';
    if (planOnly) {
      const planned = await sceneVideoPipelineService.planProject(projectInput);
      return res.status(200).json({
        status: 'awaiting-approval',
        projectId: planned.projectId,
        preview: planned.preview,
        // Flattened for the chat, so the caller never has to dig for the words.
        spokenLines: planned.preview.spokenLines,
        dropped: planned.preview.droppedLines,
        endFlash: planned.preview.endFlash,
        costUsd: 0,
        quotaConsumed: false,
      });
    }
    const projectId = await sceneVideoPipelineService.createProject(projectInput);
    return res.status(202).json({ status: 'processing', projectId });
  } catch (error: any) {
    process.stderr.write(`[SCENE_PIPELINE] route_create_failed error=${error.message}\n`);
    // SCENE-BASED IS PARKED (owner Nov 9): a non-owner asking for a Scene-Based
    // video gets the plain-language reason with a 403, not a 500. The renderer is
    // the choke point (sceneVideoPipelineService.createProject) — this only
    // translates its typed refusal into the client-facing answer. No media was
    // bought, so nothing was spent on the refusal.
    if (isSceneUnavailableError(error)) {
      return res.status(403).json(sceneRefusalBody());
    }
    // PLANNING FAILURE (owner Nov 2): the brief could not be planned, so no video was
    // made. Answer with the client-facing reason and the recorded project id — never a
    // generic 500, and never a 202 for a render that will not happen.
    if (error?.code === 'PLANNING_FAILED') {
      return res.status(422).json({ status: 'error', error: error.clientMessage, code: error.code, projectId: error.projectId });
    }
    // COMPONENTS NOT PLACED (owner Nov 5): the plan was real, but a part of the
    // client's brief could not be placed into any scene. No media was bought, so
    // the answer is the client-facing reason, not a 500 and not a silent render
    // that quietly drops what she asked for.
    if (error?.code === 'COMPONENTS_NOT_PLACED') {
      return res.status(422).json({ status: 'error', error: error.clientMessage, code: error.code, projectId: error.projectId });
    }
    // SUPPLIED SCRIPT vs CHAT (owner Nov 4): the two inputs genuinely disagree about
    // the words to speak. Answer with the conflict in plain words instead of
    // silently picking one and rendering the wrong narration.
    if (error?.code === 'SCRIPT_CONFLICT') {
      return res.status(422).json({ status: 'error', error: error.clientMessage || error.message, code: error.code });
    }
    // A PLAN THAT WOULD NOT SAY HER WORDS ASKS, IT DOES NOT SHOW A BROKEN SCRIPT
    // (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md): the plan failed loudly, nothing was
    // rendered, and the client is asked rather than shown something she never wrote.
    if (isPlanApprovalError(error)) {
      return res.status(planRefusalStatus(error.code)).json({ status: 'error', error: error.clientMessage, code: error.code });
    }
    return res.status(500).json({ status: 'error', error: error.message });
  }
});
/**
 * PHASE 2 — RENDER THE APPROVED SCRIPT (owner, Dec 11 — SCRIPT-BEFORE-RENDER.md).
 *
 * The stored plan is rendered UNCHANGED. If the script the worker would read is not the
 * one that was approved — a different line, a different length, a different scene count —
 * the request STOPS with PLAN_CHANGED and nothing is bought.
 */
router.post('/video-project/:id/render', mobileAuth, async (req: Request, res: Response) => {
  try {
    const resolvedUserId = await resolveUserId(String((req as any).userId));
    if (!resolvedUserId) return res.status(401).json({ status: 'error', error: 'Valid userId is required' });
    const result = await sceneVideoPipelineService.renderApprovedProject(String(req.params.id), resolvedUserId);
    return res.status(202).json({ status: result.status, projectId: result.projectId });
  } catch (error: any) {
    process.stderr.write(`[SCENE_PIPELINE] route_render_approved_failed error=${error.message}\n`);
    if (isPlanApprovalError(error)) {
      return res.status(planRefusalStatus(error.code)).json({ status: 'error', error: error.clientMessage, code: error.code, projectId: String(req.params.id) });
    }
    return res.status(500).json({ status: 'error', error: error.message });
  }
});
router.get('/video-project/:id', mobileAuth, async (req: Request, res: Response) => {
  try { const userId = await resolveUserId(String((req as any).userId)); const result = userId ? await sceneVideoPipelineService.getProject(req.params.id, userId) : null; if (!result) return res.status(404).json({ status: 'error', error: 'Project not found' }); return res.json(result); }
  catch (error: any) { return res.status(500).json({ status: 'error', error: error.message }); }
});
router.post('/scene/:id/regenerate', mobileAuth, denyDemo, async (req: Request, res: Response) => {
  try { const userId = await resolveUserId(String((req as any).userId)); if (!userId) return res.status(401).json({ status: 'error', error: 'Valid userId is required' }); const projectId = await sceneVideoPipelineService.regenerateScene(req.params.id, userId); if (!projectId) return res.status(404).json({ status: 'error', error: 'Scene not found' }); return res.status(202).json({ status: 'processing', projectId, sceneId: req.params.id }); }
  catch (error: any) {
    // A parked-Scene refusal on regeneration is an answer, not a crash (owner Nov 9).
    if (isSceneUnavailableError(error)) return res.status(403).json(sceneRefusalBody());
    return res.status(500).json({ status: 'error', error: error.message });
  }
});

/** List all video projects for the authenticated user (Operations page). */
router.get('/video-projects', mobileAuth, async (req: Request, res: Response) => {
  try {
    const uid = (req as any).userId;
    if (!uid) return res.status(400).json({ status: 'error', error: 'userId required' });
    const resolvedUserId = await resolveUserId(String(uid));
    if (!resolvedUserId) return res.status(400).json({ status: 'error', error: 'User not found' });

    const projects = await db.select()
      .from(schema.videoProjects)
      .where(eq(schema.videoProjects.userId, resolvedUserId))
      .orderBy(desc(schema.videoProjects.createdAt))
      .limit(50);

    // Enrich each project with scene progress
    const enriched = await Promise.all(projects.map(async p => {
      const scenes = await db.select()
        .from(schema.videoScenes)
        .where(eq(schema.videoScenes.projectId, p.id))
        .orderBy(asc(schema.videoScenes.sceneNumber));
      const done = scenes.filter(s => s.status === 'completed').length;
      return {
        id: p.id,
        title: p.title,
        status: p.status,
        sceneCount: p.sceneCount,
        totalDuration: p.totalDuration,
        finalVideoUrl: p.finalVideoUrl ? await refreshR2Url(p.finalVideoUrl) : null,
        thumbnailUrl: p.thumbnailUrl ? await refreshR2Url(p.thumbnailUrl) : null,
        progress: scenes.length ? Math.round(done / scenes.length * 100) : 0,
        scenes: scenes.map(s => ({ id: s.id, sceneNumber: s.sceneNumber, status: s.status, visualType: s.visualType, duration: s.duration })),
        metadata: p.metadata,
        createdAt: p.createdAt,
      };
    }));

    res.json({ status: 'ok', projects: enriched });
  } catch (err: any) {
    console.error('[StudioRoute] Failed to fetch video projects:', err.message);
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

export default router;


// Diagnostic: test API connectivity
router.get('/diag', mobileAuth, async (_req: Request, res: Response) => {
  // 15-second hard deadline for the entire diag response
  let sent = false;
  const timer = setTimeout(() => {
    if (!sent) { sent = true; res.json({ timeout: true, message: 'Diag timed out' }); }
  }, 15000);

  const results: any = {};
  // Test OpenAI first (primary provider)
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    try {
      const r = await fetch('https://api.openai.com/v1/models', {
        headers: { 'Authorization': `Bearer ${openaiKey}` },
        signal: AbortSignal.timeout(5000)
      });
      results.openai = { status: r.status, ok: r.ok };
    } catch (e: any) { results.openai = { error: e.message }; }
  } else { results.openai = { error: 'No key configured' }; }

  // Test Gemini
  const geminiKey = process.env.GOOGLE_STUDIO_API_KEY || process.env.GOOGLE_API_KEY;
  if (geminiKey) {
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: 'Say OK' }] }] }),
          signal: AbortSignal.timeout(5000) }
      );
      results.gemini = { status: r.status, ok: r.ok };
      if (!r.ok) results.gemini.body = await r.text().catch(() => '');
    } catch (e: any) { results.gemini = { error: e.message }; }
  } else { results.gemini = { error: 'No key configured' }; }

  if (!sent) { sent = true; clearTimeout(timer); res.json(results); }
});

// ─── GET /api/studio/recent — the caller's own last 10 creations ───────────
router.get('/recent', mobileAuth, async (req: Request, res: Response) => {
  try {
    const recent = await db.select({
      id: schema.creations.id,
      userId: schema.creations.userId,
      status: schema.creations.status,
      type: schema.creations.type,
      createdAt: schema.creations.createdAt,
      metadata: schema.creations.metadata,
    }).from(schema.creations)
      .where(eq(schema.creations.userId, (req as any).userId))
      .orderBy(desc(schema.creations.createdAt))
      .limit(10);
    res.json(recent.map(r => ({
      ...r,
      trace: (r.metadata as any)?.pipeline_trace || 'no_trace',
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/studio/trace — Quick check: latest creation trace ──────────────
router.get('/trace', mobileAuth, async (req: Request, res: Response) => {
  try {
    const userId = (req as any).userId as string;
    if (!userId) return res.status(401).json({ error: 'AUTH_REQUIRED' });
    const [latest] = await db.select({
      id: schema.creations.id,
      status: schema.creations.status,
      metadata: schema.creations.metadata,
      created_at: schema.creations.createdAt,
    }).from(schema.creations)
      .where(and(eq(schema.creations.userId, userId), eq(schema.creations.type, 'enhanced_video')))
      .orderBy(desc(schema.creations.createdAt))
      .limit(1);
    if (!latest) return res.json({ message: 'No video creations yet' });
    const meta = latest.metadata as any;
    res.json({
      id: latest.id,
      status: latest.status,
      pipeline_trace: meta?.pipeline_trace || 'no_trace',
      created_at: latest.created_at,
      error: meta?.error,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /api/studio/openai-diag — Quick OpenAI connectivity check ──────
router.get('/openai-diag', mobileAuth, async (_req: Request, res: Response) => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return res.json({ ok: false, error: 'OPENAI_API_KEY not set in env' });
  try {
    const r = await fetch('https://api.openai.com/v1/models', {
      headers: { 'Authorization': `Bearer ${key}` },
      signal: AbortSignal.timeout(10000),
    });
    const text = await r.text().catch(() => '');
    return res.json({ ok: r.ok, status: r.status, preview: text.slice(0, 300) });
  } catch (e: any) {
    return res.json({ ok: false, error: e.message || String(e) });
  }
});
