import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import multer from 'multer';
import path from 'path';
import { cinemaEngineService } from '../services/cinemaEngineService.js';
import { editCutService } from '../services/editCutService.js';
import { editChatIntentService } from '../services/editChatIntentService.js';
import { CAPTION_COLOURS, CAPTION_PLACEMENTS, CAPTION_SIZES, DEFAULT_CAPTION_STYLE } from '../services/editCaptionsService.js';
import { captionFontChoices } from '../services/captionFonts.js';
import { VIDEO_MOODS, isValidMood } from '../services/voiceOptions.js';
import { usageService, WEEKLY_SCENE_LIMIT, WEEKLY_FACELESS_LIMIT, WEEKLY_TWIN_LIMIT, MONTHLY_DESIGN_LIMIT } from '../services/usageService.js';
import { isTwinUnavailableError, twinRefusalBody } from '../services/twinAccess.js';
import { creationEngine } from '../services/creationEngine.js';
import { neuralActionEngine } from '../services/neuralActionEngine.js';
import { db, schema } from '../db/index.js';
import { eq } from 'drizzle-orm';

// ─── Multer Configuration ───────────────────────────────────────────────────

const UPLOAD_DIR = path.join(process.cwd(), 'public', 'assets', 'cinema', 'uploads');
const PHOTO_DIR = path.join(process.cwd(), 'public', 'assets', 'cinema', 'facial_dna');

const storage = multer.diskStorage({
  destination: (req: any, file: any, cb: any) => {
    const isPhoto = file.fieldname === 'photo';
    cb(null, isPhoto ? PHOTO_DIR : UPLOAD_DIR);
  },
  filename: (req: any, file: any, cb: any) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${uuidv4()}${ext}`);
  },
});

const fileFilter = (req: any, file: any, cb: any) => {
  const isPhoto = file.fieldname === 'photo';
  const allowedPhoto = ['.jpg', '.jpeg', '.png', '.webp', '.pdf'];
  const allowedVideo = ['.mp4', '.mov', '.avi', '.webm', '.mkv'];
  const ext = path.extname(file.originalname).toLowerCase();
  
  if (isPhoto && allowedPhoto.includes(ext)) return cb(null, true);
  if (!isPhoto && allowedVideo.includes(ext)) return cb(null, true);
  cb(new Error(`Invalid file type: ${ext}`));
};

export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 200 * 1024 * 1024, // 200MB max
  },
});

// ─── Controller ─────────────────────────────────────────────────────────────

/**
 * Resolve the acting user id. Every cinema route now sits behind `mobileAuth`,
 * so the identity is the verified session and nothing else — never a header or
 * a body field the caller can type (owner, Nov 27).
 */
function resolveUserId(req: Request): string {
  const uid = (req as any).userId;
  return typeof uid === 'string' ? uid.trim() : '';
}

/**
 * The font name the client's brand DNA holds, if it holds one.
 *
 * Two sources, in order, and only names that were actually READ:
 *   1. the client's stored Style DNA (`master_assets.styleDna.fonts`), which the
 *      Studio wrote for THIS client, and
 *   2. the per-user `style_dna` profile.
 *
 * The harvester's `guessFontStyles(category)` is deliberately NOT a source: it
 * invents a headline/body face from a category, and a guess presented as the
 * client's brand font is a lie on the card. A read name is still only a
 * suggestion — the caption step substitutes it when it is not a face we can
 * legally burn into a video, and says so.
 *
 * A DNA read that fails must never stop an edit: no name simply means the
 * default face.
 */
async function readClientDnaFontName(userId: string): Promise<string | null> {
  if (!userId) return null;

  const firstFont = (profile: any): string | null => {
    if (!profile || typeof profile !== 'object') return null;
    const list = Array.isArray(profile.fonts) ? profile.fonts : [profile.fontFamily, profile.fontName];
    for (const candidate of list) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 60);
    }
    return null;
  };

  try {
    const assets = await db
      .select({ styleDna: schema.masterAssets.styleDna })
      .from(schema.masterAssets)
      .where(eq(schema.masterAssets.userId, userId))
      .orderBy(schema.masterAssets.createdAt)
      .limit(10);
    for (const row of assets.reverse()) {
      const name = firstFont(row.styleDna);
      if (name) return name;
    }
  } catch (e: any) {
    console.warn(`[Cinema] Could not read the client's Style DNA for a caption font: ${e?.message || e}`);
  }

  try {
    const profiles = await db
      .select({ profile: schema.styleDna.styleDnaProfile })
      .from(schema.styleDna)
      .where(eq(schema.styleDna.userId, userId))
      .limit(5);
    for (const row of profiles) {
      const name = firstFont(row.profile);
      if (name) return name;
    }
  } catch (e: any) {
    console.warn(`[Cinema] Could not read the client's Style DNA profile for a caption font: ${e?.message || e}`);
  }

  return null;
}
/**
 * Where the words sit, in the words a client reads — never the key the API
 * carries. `spaced` is the owner's own pick: words spread down the frame.
 */
function placementWords(placement: string): string {
  if (placement === 'top') return 'along the top';
  if (placement === 'spaced') return 'spread down the frame';
  return 'along the bottom';
}

export class CinemaController {

  /**
   * GET /api/cinema/caption-options
   * The faces, colours and sizes a client may pick for their captions.
   *
   * This endpoint IS the allowlist: the picker renders what it returns and sends
   * back a `key`, so the list can never drift from what the renderer accepts and
   * a client never types a font name. `installed` says whether the face's file is
   * on disk — a face that is not installed still renders (libass substitutes),
   * but the picker should not offer it.
   */
  async captionOptions(_req: Request, res: Response): Promise<void> {
    res.json({
      fonts: captionFontChoices(),
      colours: Object.values(CAPTION_COLOURS).map((c) => ({ key: c.key, label: c.label, hex: c.hex })),
      sizes: Object.values(CAPTION_SIZES).map((s) => ({ key: s.key, label: s.label })),
      placements: Object.values(CAPTION_PLACEMENTS).map((p) => ({
        key: p.key,
        label: p.label,
        description: p.description,
      })),
      defaultFont: DEFAULT_CAPTION_STYLE.font,
      defaultColour: DEFAULT_CAPTION_STYLE.colour,
      defaultSize: DEFAULT_CAPTION_STYLE.size,
      defaultPlacement: DEFAULT_CAPTION_STYLE.placement,
    });
  }

  /**
   * POST /api/cinema/upload-photo
   * Upload a facial photo for Neural Twin generation.
   */
  async uploadPhoto(req: Request, res: Response): Promise<void> {
    try {
      if (!(req as any).file) {
        res.status(400).json({ error: 'No photo uploaded' });
        return;
      }

      const filePath = (req as any).file.path;
      const validation = cinemaEngineService.validateUpload(filePath, 'photo');
      if (!validation.valid) {
        res.status(400).json({ error: validation.error });
        return;
      }

      // Store securely AND publish to R2 (owner Oct 30 — uploaded photos were
      // ignored). The local copy is on the ephemeral container disk: it dies on
      // redeploy and cannot be fetched by URL, which is why every upload used to
      // be silently dropped by the image model. `photoUrl` is now the durable R2
      // URL; `photoPath` stays for Neural Twin's on-disk facial-DNA read.
      const userId = resolveUserId(req) || 'anonymous';
      const stored = await cinemaEngineService.storeUploadAndPublish(filePath, 'photo', userId);
      const storedPath = stored.localPath;
      const photoUrl = stored.publicUrl || storedPath;

      // Save to creations table so it shows up in Operations page
      await db.insert(schema.creations).values({
        id: uuidv4(),
        userId,
        type: 'facial_dna',
        title: `Photo - ${path.basename(storedPath)}`,
        status: 'completed',
        fileUrl: photoUrl,
        metadata: {
          fileSize: (req as any).file?.size,
          originalName: (req as any).file?.originalname,
          photoPath: storedPath,
          ...(stored.r2Key ? { r2Key: stored.r2Key } : {}),
          ...(stored.r2Error ? { r2Error: stored.r2Error } : {}),
        },
      }).onConflictDoNothing();

      res.json({
        success: true,
        photoUrl,
        photoPath: storedPath,
        ...(stored.r2Key ? { photoR2Key: stored.r2Key } : {}),
        durable: Boolean(stored.publicUrl),
        ...(stored.publicUrl
          ? {}
          : { warning: `Photo saved locally only (${stored.r2Error || 'storage unavailable'}) — it may not survive a redeploy.` }),
        filename: path.basename(storedPath),
        message: 'Photo uploaded successfully. Ready for Neural Twin generation.',
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * POST /api/cinema/upload-video
   * Upload raw video material for AI editing.
   */
  async uploadVideo(req: Request, res: Response): Promise<void> {
    try {
      if (!(req as any).file) {
        res.status(400).json({ error: 'No video uploaded' });
        return;
      }

      const filePath = (req as any).file.path;
      const validation = cinemaEngineService.validateUpload(filePath, 'video');
      if (!validation.valid) {
        res.status(400).json({ error: validation.error });
        return;
      }

      const storedPath = cinemaEngineService.storeUpload(filePath, 'video');
      const userId = resolveUserId(req) || 'anonymous';

      // Save to creations table so it shows up in Operations page
      await db.insert(schema.creations).values({
        id: uuidv4(),
        userId,
        type: 'raw_video',
        title: `Video - ${path.basename(storedPath)}`,
        status: 'completed',
        fileUrl: storedPath,
        metadata: { fileSize: (req as any).file?.size, originalName: (req as any).file?.originalname },
      }).onConflictDoNothing();

      res.json({
        success: true,
        videoUrl: storedPath,
        filename: path.basename(storedPath),
        fileSize: (req as any).file.size,
        message: 'Video uploaded successfully. Ready for AI Empire Style editing.',
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * POST /api/cinema/create-twin
   * Create a Neural Twin video from uploaded photo and script.
   */
  async createNeuralTwin(req: Request, res: Response): Promise<void> {
    try {
      const { photoPath, script, voiceStyle, mood, voice, conversation, conversationHistory } = req.body;
      const userId = resolveUserId(req) || 'system';

      if (!photoPath && !req.body.photoUrl) {
        res.status(400).json({ error: 'photoPath or photoUrl and script are required' });
        return;
      }
      // Owner-locked mood (shared with Faceless/Scene-Based). Validate; 'auto'/empty -> undefined.
      let moodVal: string | undefined;
      if (mood !== undefined && mood !== null && String(mood).trim() !== '' && String(mood).toLowerCase() !== 'auto') {
        const m = String(mood).toLowerCase();
        if (!isValidMood(m)) {
          res.status(400).json({ error: `Invalid mood "${mood}". Allowed: ${VIDEO_MOODS.join(', ')}` });
          return;
        }
        moodVal = m;
      }

      // Neural Twin requested duration (seconds). Frontend sends 15/30/'' (default '15').
      // Validate to 15 or 30; empty/absent keeps current default behavior.
      let durationVal: number | undefined;
      const rawDuration = req.body.duration;
      if (rawDuration !== undefined && rawDuration !== null && String(rawDuration).trim() !== '' && String(rawDuration).toLowerCase() !== 'auto') {
        const d = Number(rawDuration);
        if (!Number.isFinite(d) || (d !== 15 && d !== 30)) {
          res.status(400).json({ error: `Invalid Neural Twin duration "${rawDuration}". Allowed: 15 or 30 seconds` });
          return;
        }
        durationVal = d;
      }

      // Conversation memory (owner Oct 19, ALL-MODES bar): union prior USER turns
      // into dictation extraction in the twin engine so earlier asks (dictated
      // opening, end flash, bullets, mood) are remembered — never dropped.
      // Accept `conversation` or legacy `conversationHistory` from the cinema tab.
      const convRaw = Array.isArray(conversation)
        ? conversation
        : Array.isArray(conversationHistory)
          ? conversationHistory
          : undefined;
      const conv: { role?: string; content?: unknown }[] | undefined = Array.isArray(convRaw)
        ? (convRaw as any[])
            .filter((m) => m && typeof m === 'object' && typeof (m as any).content === 'string')
            .map((m: any) => ({
              role: typeof m.role === 'string' ? m.role : 'user',
              content: m.content,
            }))
        : undefined;
      const result = await cinemaEngineService.createNeuralTwin({
        userId,
        photoPath,
        photoUrl: req.body.photoUrl,
        script,
        voiceStyle,
        mood: moodVal,
        voice: ['female', 'male', 'none'].includes(String(voice || '').toLowerCase()) ? String(voice).toLowerCase() as 'female' | 'male' | 'none' : undefined,
        duration: durationVal,
        conversation: conv,
      });

      // Save to creations table so it shows up in Operations page
      if (result.status === 'completed' && result.videoUrl) {
        await db.insert(schema.creations).values({
          id: uuidv4(),
          userId,
          type: 'neural_twin',
          title: `Neural Twin - ${path.basename(result.videoUrl || '')}`,
          status: 'completed',
          fileUrl: result.videoUrl,
          metadata: { photoPath, voiceStyle, script: script?.slice(0, 100) },
        }).onConflictDoNothing();

        // Owner auto-save change: also deliver the twin + its export variants as
        // OPERATIONS DRAFTS (draft approval rows, saved:false) so the client can
        // preview/download each and Save (POST /api/approval/save-to-library) to
        // move it into the Library with 90-day expiry from save time. Never auto-
        // saved to Library.
        try {
          // Master draft
          await db.insert(schema.approvals).values({
            id: uuidv4(),
            userId,
            type: 'video',
            status: 'completed',
            payload: {
              assetId: uuidv4(),
              title: `Neural Twin - ${path.basename(result.videoUrl || '')}`,
              videoUrl: result.videoUrl,
              platforms: [],
              status: 'completed',
              mode: 'twin',
              saved: false,
            },
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          // Variant drafts
          for (const v of (result.variants || [])) {
            await db.insert(schema.approvals).values({
              id: uuidv4(),
              userId,
              type: 'video',
              status: 'completed',
              payload: {
                assetId: uuidv4(),
                title: `Neural Twin (${v.variant.aspectRatio})`,
                videoUrl: v.fileUrl,
                r2Key: v.r2Key,
                platforms: [],
                status: 'completed',
                aspectRatio: v.variant.aspectRatio,
                ratioLabel: v.variant.label,
                shape: v.variant.shape,
                mode: 'twin',
                saved: false,
              },
              createdAt: new Date(),
              updatedAt: new Date(),
            });
          }
        } catch (draftErr: any) {
          console.warn('[Cinema] Twin draft approvals failed:', draftErr?.message);
        }
      }

      res.json({
        success: result.status === 'completed',
        asset: result,
      });
    } catch (error: any) {
      // NEURAL TWIN IS PARKED (owner Nov 9): a non-owner asking for a Twin gets
      // the plain-language reason, not a 500. The renderer is the choke point —
      // this only translates its typed refusal into the client-facing answer.
      if (isTwinUnavailableError(error)) {
        res.status(403).json(twinRefusalBody());
        return;
      }
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * POST /api/cinema/enhance-video
   * Cut the uploaded video down — fillers, dead air and false starts out, half a
   * second of air kept before speech resumes (owner, Nov 30).
   *
   * This used to run a colour grade (`cinemaEngineService.enhanceRawVideo`) and
   * nothing else: the speech cleanup engine existed but no upload path reached
   * it, so a client's "edit" never removed a word. It now runs the real cut, and
   * `editCutService` files the result in the Operations Edit box with a
   * permanent download link.
   */
  async enhanceVideo(req: Request, res: Response): Promise<void> {
    try {
      // THE EDIT BOX'S WORDS TRAVEL WITH THE REQUEST (owner, Dec 1; plan rule 1:
      // anything a client agrees to in chat must change the output). `idea` is
      // her sentence; `cardPicked` is the list of card controls she actually
      // touched, so an explicit pick can outrank the sentence and the card can
      // say which one ran.
      const { videoPath } = req.body;
      const userId = resolveUserId(req);

      if (!videoPath) {
        res.status(400).json({ error: 'videoPath is required' });
        return;
      }
      if (!userId) {
        res.status(401).json({ error: 'Sign in to edit a video' });
        return;
      }

      // The client's caption choices — font style, colour, size and where the
      // words sit — plus the switch that says whether there are captions at all.
      // Presets only: `editCaptionsService` maps each to a row of its allowlist,
      // so an unknown value falls back to the default instead of reaching ffmpeg.
      //
      // When the client picks no font, the font their brand DNA holds chooses
      // the default. The DNA gives a DEFAULT, never an override: a font the
      // client picked always wins, and a DNA name we cannot burn into a video is
      // substituted with the reason written on the card.
      const dnaFontName = await readClientDnaFontName(userId);

      // One place turns her sentence + the card's picks into the exact request
      // the cut runs: her words can only choose among the picks the card already
      // offers, an explicit card pick outranks them, and anything this pipeline
      // cannot do becomes ONE plain question instead of a silent default.
      const plan = await editChatIntentService.planEditRequest({ userId, body: req.body, dnaFontName });

      if (!plan.request) {
        // NOTHING RUNS, SO NOTHING IS SPENT: a sentence we could not act on gets
        // one answerable question in her chat, and the upload is untouched.
        const question = plan.chat[0];
        console.log(`[CinemaController] Edit not run for ${userId} — one question asked instead`);
        res.status(422).json({
          success: false,
          status: 'needs_answer',
          error: question?.content || 'Tell me what you would like changed.',
          chat: plan.chat,
          awaitingAnswer: true,
          asset: { id: null, videoUrl: '', status: 'needs_answer', error: question?.content || '' },
        });
        return;
      }

      const outcome = await editCutService.runEditCut(plan.request);

      if (outcome.status !== 'completed') {
        // A FAILED EDIT IS A QUESTION, NOT A DEAD-END RED LINE (owner, Nov 9:
        // "repair before refusal; a refusal is one question in her chat").
        // The cause is named on the record and in the log, the client's screen
        // gets one turn she can answer, and nothing is spent on a failure.
        const message = outcome.failure?.message || outcome.error || 'The edit failed';
        console.error(
          `[CinemaController] Edit failed for ${userId} — ${outcome.failure?.cause || 'unknown'}: ${outcome.failure?.detail || message}`,
        );
        res.status(422).json({
          success: false,
          status: outcome.chat ? 'needs_answer' : 'failed',
          error: message,
          ...(outcome.failure
            ? { failure: { cause: outcome.failure.cause, detail: outcome.failure.detail, message: outcome.failure.message } }
            : {}),
          chat: outcome.chat ? [outcome.chat] : [],
          awaitingAnswer: !!outcome.chat,
          asset: { id: outcome.editId, videoUrl: '', status: 'failed', error: message },
        });
        return;
      }

      res.json({
        success: true,
        asset: {
          id: outcome.editId,
          videoUrl: outcome.videoUrl,
          status: 'completed',
          metadata: {
            cutsApplied: outcome.cutsApplied,
            removedSeconds: outcome.removedSeconds,
            originalDurationSeconds: outcome.originalDurationSeconds,
            deliveredDurationSeconds: outcome.deliveredDurationSeconds,
            pass: outcome.pass,
            airKept: outcome.airKept ?? null,
            captions: outcome.captions,
          },
        },
        edit: {
          approvalId: outcome.approvalId,
          // What her sentence changed, machine-readable, for the card and the log.
          sentence: plan.merged
            ? {
                line: plan.merged.cardLine,
                won: plan.merged.won,
                overridden: plan.merged.overridden,
                // She answered our own question with a yes, so it ran instead of
                // being asked again — and this is what the run left out.
                agreed: !!plan.merged.agreed,
                notDone: plan.merged.notDone || [],
              }
            : null,
          downloadUrl: outcome.downloadUrl,
          originalUrl: outcome.originalUrl,
          cutsApplied: outcome.cutsApplied,
          removedSeconds: outcome.removedSeconds,
          pass: outcome.pass,
          airKept: outcome.airKept ?? null,
          captions: outcome.captions,
        },
        message: [
          outcome.cutsApplied > 0
            ? `Cut ${outcome.cutsApplied} spot${outcome.cutsApplied === 1 ? '' : 's'} — ${outcome.removedSeconds.toFixed(1)}s tighter.`
            : 'Nothing to cut in this clip.',
          // WHAT HER SENTENCE CHANGED, in her words — or plainly that it changed
          // nothing. The card reads this sentence, so it can never claim a change
          // the file does not carry.
          plan.merged?.cardLine || '',
          outcome.captions.applied
            ? `Captions are on it ${placementWords(outcome.captions.placement)}, in ${outcome.captions.fontLabel.toLowerCase()} ${outcome.captions.colourLabel.toLowerCase()}, ${outcome.captions.sizeLabel.toLowerCase()}.` +
              (outcome.captions.placementNote ? ` ${outcome.captions.placementNote}` : '') +
              (outcome.captions.fontNote ? ` ${outcome.captions.fontNote}` : '')
            : outcome.captions.note || '',
          'It is in your Edit box on Operations.',
        ]
          .filter(Boolean)
          .join(' '),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * GET /api/cinema/usage
   * Get usage remaining for the user.
   */
  async getUsage(req: Request, res: Response): Promise<void> {
    try {
      const userId = resolveUserId(req) || 'anonymous';
      const neuralRemaining = await usageService.getDailyRemaining(userId, 'neural_twin');
      const enhancedRemaining = await usageService.getDailyRemaining(userId, 'enhanced_video');
      const designRemaining = await usageService.getDailyRemaining(userId, 'high_res_design');
      const customizeRemaining = await usageService.getDailyRemaining(userId, 'customize_video');
      const facelessRemaining = await usageService.getDailyRemaining(userId, 'faceless');

      res.json({
        userId,
        neural: {
          remaining: neuralRemaining,
          limit: WEEKLY_TWIN_LIMIT,
          period: 'week',
        },
        enhanced: {
          remaining: enhancedRemaining,
          limit: 'unlimited',
        },
        design: {
          remaining: designRemaining,
          limit: MONTHLY_DESIGN_LIMIT,
          period: 'month',
        },
        customize: {
          remaining: customizeRemaining,
          limit: WEEKLY_SCENE_LIMIT,
          period: 'week',
        },
        faceless: {
          remaining: facelessRemaining,
          limit: WEEKLY_FACELESS_LIMIT,
          period: 'week',
        },
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * GET /api/cinema/status/:assetId
   * Check status of a cinema asset.
   */
  async getAssetStatus(req: Request, res: Response): Promise<void> {
    const { assetId } = req.params;
    // For now, return mock status — in production, check DB/queue
    res.json({
      assetId,
      status: 'completed',
      message: 'Neural Twin ready',
    });
  }

  /**
   * POST /api/cinema/generate-video
   * Generate a video from a text idea using the creation pipeline.
   */
  async generateVideo(req: Request, res: Response): Promise<void> {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const { niche, angle, platforms } = req.body;
      if (!niche || !angle) {
        res.status(400).json({ error: 'niche and angle are required' });
        return;
      }
      
      // Delegate to the creation engine pipeline
      const result = await creationEngine.generateMasterAsset({
        userId,
        campaignId: uuidv4(),
        niche,
        productName: angle,
        platforms: platforms || ['tiktok'],
        archetype: 'creator',
      });
      
      // Save to creations table so it shows up in Operations page
      if (result.masterAssetUrl) {
        await db.insert(schema.creations).values({
          id: uuidv4(),
          userId,
          type: 'enhanced_video',
          title: `${niche} - ${angle}`,
          status: 'completed',
          fileUrl: result.masterAssetUrl,
          metadata: { niche, angle, platforms: platforms || ['tiktok'] },
        }).onConflictDoNothing();
      }
      
      res.json({
        message: 'Video generated successfully',
        status: 'completed',
        videoUrl: result.masterAssetUrl,
        assetId: uuidv4(),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * GET /api/cinema/creations
   * Get user's video creations for Operations Base display.
   */
  async getCreations(req: Request, res: Response): Promise<void> {
    try {
      const userId = (req as any).user?.id || (req.query.userId as string);
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      
      const userCreations = await db.select()
        .from(schema.creations)
        .where(eq(schema.creations.userId, userId))
        .orderBy(schema.creations.createdAt)
        .limit(50);
      
      res.json({ creations: userCreations });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * POST /api/cinema/post-tiktok
   * Post a video to TikTok via Neural Action Engine.
   */
  async postToTikTok(req: Request, res: Response): Promise<void> {
    try {
      const userId = (req as any).userId || (req as any).user?.id;
      if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

      const file = (req as any).file;
      if (!file) { res.status(400).json({ error: 'No video file provided' }); return; }

      const { caption, hashtags, music } = req.body;

      const result = await neuralActionEngine.postToTikTok(
        userId,
        file.path,
        caption || 'Check this out!',
        music ? { searchTerm: music, startTime: 0, duration: 15 } : undefined,
        hashtags ? hashtags.split(',').map((h: string) => h.trim()) : undefined
      );

      if (result) {
        res.json({ status: 'success', message: 'Video posted to TikTok' });
      } else {
        res.status(500).json({ error: 'Failed to post to TikTok' });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  /**
   * POST /api/cinema/post-instagram-reel
   * Post a video to Instagram Reels via Neural Action Engine.
   */
  async postToInstagramReel(req: Request, res: Response): Promise<void> {
    try {
      const userId = (req as any).userId || (req as any).user?.id;
      if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }

      const file = (req as any).file;
      if (!file) { res.status(400).json({ error: 'No video file provided' }); return; }

      const { caption, hashtags, music } = req.body;

      const result = await neuralActionEngine.postToInstagramReel(
        userId,
        file.path,
        caption || 'Check this out!',
        undefined,
        music ? { searchTerm: music } : null,
        hashtags ? hashtags.split(',').map((h: string) => h.trim()) : undefined
      );

      if (result) {
        res.json({ status: 'success', message: 'Reel posted to Instagram' });
      } else {
        res.status(500).json({ error: 'Failed to post to Instagram' });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
}

export const cinemaController = new CinemaController();
