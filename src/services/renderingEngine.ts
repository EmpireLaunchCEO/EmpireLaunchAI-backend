import sharp from 'sharp';
import ffmpeg from 'fluent-ffmpeg';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { ProductionScene, TextOverlay } from './productionDirector.js';
import { r2Storage } from './r2StorageService.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface RenderParams {
  scenes: ProductionScene[];
  pacing: 'fast' | 'moderate' | 'slow';
  outputDir?: string;
  backgroundAudioUrl?: string;
  userId?: string; // For R2 upload
}

export interface RenderResult {
  success: boolean;
  videoUrl?: string;
  sceneImages: string[];
  error?: string;
}

/**
 * Outcome of trying to drive a still from a CLIENT-UPLOADED reference image.
 * Owner rule (Oct 30): anything a client uploads must actually change the
 * output — and if it cannot be used, the client must be TOLD, never silently
 * ignored. So every still that was handed a reference reports back whether the
 * bytes really reached the image model, and why not when they did not.
 */
export interface SourceImageOutcome {
  used: boolean;
  /** Human-readable reason the reference was dropped (only when used === false). */
  reason?: string;
  /** Safe, truncated description of the reference (never the full data-URI payload). */
  reference?: string;
}

/** Mime -> file extension for the multipart upload filename. */
function extForImageMime(mime: string): string {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('pdf')) return 'pdf';
  return 'jpg';
}

/**
 * Log-safe description of a reference. A data: URI carries the whole image in
 * the string, so never echo it — only its mime prefix and byte count.
 */
export function describeReferenceImage(ref: string): string {
  const r = String(ref || '');
  if (/^data:/i.test(r)) {
    const mime = (/^data:([^;,]+)/i.exec(r)?.[1]) || 'unknown';
    return `data-uri(${mime}, ${r.length} chars)`;
  }
  return r.length > 200 ? `${r.slice(0, 200)}…` : r;
}

/** Detect an image mime from magic bytes, falling back to the file extension. */
function sniffImageMime(bytes: Buffer, name: string): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.webp$/i.test(name)) return 'image/webp';
  if (/\.pdf$/i.test(name)) return 'application/pdf';
  return 'image/jpeg';
}

/**
 * Resolve a CLIENT-REFERENCE image into real bytes.
 *
 * WHY THIS EXISTS (owner Oct 30, defect "uploaded photos are ignored"): the
 * upload path returns a LOCAL FILESYSTEM PATH (`/app/public/assets/cinema/…`).
 * `generateFromInputImage` used to call `fetch(inputImageUrl)` on it, which
 * throws `TypeError: Failed to parse URL`, and the caller swallowed that and
 * silently fell back to text-to-image — so the client's photo never reached the
 * model and never appeared in the video.
 *
 * Accepts, in order:
 *   1. a `data:` URI (bytes already inline),
 *   2. an `http(s)` URL (R2 / any public or presigned link),
 *   3. a local path that EXISTS on disk (absolute container path, or relative
 *      to the process cwd) — read straight from disk, no HTTP round-trip.
 * Anything else throws a SPECIFIC, actionable error (never a bare URL parse
 * failure) so the caller can log exactly which reference was unusable.
 */
export async function loadReferenceImageBytes(
  reference: string,
): Promise<{ bytes: Buffer; mime: string; filename: string }> {
  const ref = String(reference || '').trim();
  if (!ref) throw new Error('reference image reference is empty');

  // 1. data: URI
  const dataMatch = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(ref);
  if (dataMatch) {
    const mime = (dataMatch[1] || 'image/png').toLowerCase();
    const payload = dataMatch[3] || '';
    const bytes = dataMatch[2] ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
    if (!bytes.length) throw new Error('reference image data URI contained no bytes');
    return { bytes, mime, filename: `reference.${extForImageMime(mime)}` };
  }

  // 2. http(s) URL
  if (/^https?:\/\//i.test(ref)) {
    const res = await fetch(ref, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`reference image fetch failed (${res.status}) for ${describeReferenceImage(ref)}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length) throw new Error(`reference image fetch returned 0 bytes for ${describeReferenceImage(ref)}`);
    const declared = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const mime = declared.startsWith('image/') ? declared : sniffImageMime(bytes, ref);
    return { bytes, mime, filename: `reference.${extForImageMime(mime)}` };
  }

  // 3. local filesystem path (absolute container path first, then cwd-relative)
  const candidates = path.isAbsolute(ref) ? [ref] : [ref, path.resolve(process.cwd(), ref)];
  for (const candidate of candidates) {
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(candidate); } catch { stat = undefined; }
    if (!stat || !stat.isFile()) continue;
    const bytes = fs.readFileSync(candidate);
    if (!bytes.length) throw new Error(`reference image file is empty: ${candidate}`);
    return { bytes, mime: sniffImageMime(bytes, candidate), filename: path.basename(candidate) };
  }

  throw new Error(
    `reference image is not readable: ${describeReferenceImage(ref)} ` +
    `(not an http(s) URL, not a data: URI, and no such file on disk)`,
  );
}

// ─── Rendering Engine ───────────────────────────────────────────────────────

/**
 * Rendering Engine — takes a Production Script and renders it into a video.
 * Pipeline: GPT Image 2 + Sharp → FFmpeg (faceless engine — zero video API)
 */
/**
 * CONTENT HYGIENE (owner Sep 28): overlay text must ONLY ever be short, customer-facing
 * hook copy (e.g. "New drop", "Link in bio"). Never visualPrompt/scene/plan/quote echoes.
 * Exported for cheap unit tests (no Paid render required).
 */
export function isCustomerFacingOverlayText(text: string): boolean {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (t.split(/\s+/).length > 7) return false; // hooks are short; anything longer is copy/description
  if (/scene\s*\d|visual\s*prompt|narration|\bplan\b|director|overlay|prompt|\bcta\b|hook|payoff|opening|getting started|step\s*\d|story\s*arc|transcript|conversation|brief|internal|layout|placeholder/i.test(t)) return false;
  if (/['"\u2018\u2019\u201c\u201d]/.test(t)) return false; // no quoted/echoed fragments
  return true;
}

/** Deterministic no-text guard appended to faceless still prompts (F1). */
export function appendNoTextGuard(prompt: string): string {
  return `${String(prompt || '').trim()} — IMPORTANT: photography/3D style only. Absolutely NO text, NO words, NO letters, NO numbers, NO logos, NO UI screens, NO bullet points, NO captions, NO labels anywhere in the image. Create the scene as a purely visual cinematic shot (9:16 vertical composition).`;
}
/** RENDER #5 ADJUST (owner Oct 12 — "subject framing"): deterministic portrait-
 *  composition guidance for scene stills. GPT Image renders 1024x1792 portraits
 *  that the Ken Burns zoompan then pushes into; without framing instructions the
 *  subject can sit off-center, too small, or partially cropped out of the frame.
 *  Purely an IMAGERY/composition instruction (never adds claim/benefit text), so
 *  the F4 visual-prompt ban is unaffected. Mirrors appendNoTextGuard: idempotent. */
export function appendFramingGuard(prompt: string): string {
  const guard = 'Composition: portrait 9:16 — keep the subject fully in frame, centered, with comfortable headroom and margin around the subject; never crop the subject, face, or main product at the frame edge.';
  return `${String(prompt || '').trim()} — ${guard}`;
}
/** Guards applied TOGETHER to faceless scene stills (F1 no-text + owner framing). */
export function appendSceneStillGuards(prompt: string): string {
  return appendFramingGuard(appendNoTextGuard(prompt));
}


/** TIMEOUT HARDENING (task 285c9027 — owner-authorized Oct 19 after the fidelity
 *  fix landed): gpt-image-2 still-gen per-call window extended 180s → 300s. The
 *  Oct 19 scene-1 timeout (de36e7b0) died at exactly 180.0s while sibling scenes
 *  completed — healthy generations were being aborted at the cap. The scene
 *  worker deadline remains the outer safety net. */
export const GPT_IMAGE_STILL_TIMEOUT_MS = 300_000;

/** True only when a fetch rejection was caused by AbortSignal.timeout
 *  (TimeoutError) or an external abort (AbortError). Content-policy/400/429/5xx
 *  API errors are NOT abort-like and must never trigger a retry. */
export function isAbortLikeError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** fetch + per-call timeout window with retry-EXACTLY-ONCE-on-timeout semantics:
 *   - success         → returned as-is, NO second call (completed work is never
 *                       regenerated or duplicated);
 *   - timeout/abort   → ONE fresh attempt with a new timeout window;
 *   - any other error → propagated untouched (never retried).
 *  Used for gpt-image-2 still generation (generations + edits endpoints). */
export async function fetchWithRetryOnTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number = GPT_IMAGE_STILL_TIMEOUT_MS,
): Promise<Response> {
  const attempt = (): Promise<Response> => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  try {
    return await attempt();
  } catch (err) {
    if (!isAbortLikeError(err)) throw err;
    console.warn(`[RenderingEngine] still-gen fetch aborted after ${timeoutMs}ms — retrying once (never retried on success or API errors)`);
    return attempt();
  }
}
export class RenderingEngine {
  private tempDir: string;

  constructor() {
    this.tempDir = path.join(process.cwd(), 'temp', 'renders');
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * Full render pipeline (faceless engine — zero video API).
   * GPT Image 2 stills per scene -> Sharp text overlays -> FFmpeg compose -> R2.
   * Video-API path removed 2026-09-21 (vendor shutdown 2026-09-24; owner
   * Sep 18 decision: non-Scene motion = GPT Image 2 + FFmpeg pan/zoom on paid stills).
   */
  async render(params: RenderParams): Promise<RenderResult> {
    const taskId = uuidv4().slice(0, 8);
    const workingDir = path.join(this.tempDir, `render_${taskId}`);
    fs.mkdirSync(workingDir, { recursive: true });
    const sceneImages: string[] = [];
    try {
      // Phase 1+2: GPT Image 2 still per scene, then Sharp text overlays.
      const stillPaths: string[] = [];
      for (let i = 0; i < params.scenes.length; i++) {
        const scene = params.scenes[i];
        const { imagePath: localPath } = await this.generateSceneImage(scene.imagePrompt, workingDir, i, 'high');
        const overlayPath = await this.applyTextOverlays(localPath, scene.textOverlays, workingDir, i);
        stillPaths.push(overlayPath);
        sceneImages.push(overlayPath);
      }
      // Phase 3: FFmpeg compose — animates paid stills, never creates images.
      // Clamp durations: the source-images caller (studioRoutes) passes 0.
      const clampedScenes = params.scenes.map((sc) => ({
        ...sc,
        durationSeconds: sc.durationSeconds > 0 ? sc.durationSeconds : 2,
      }));
      const videoPath = await this.composeVideo(stillPaths, clampedScenes, params.pacing, workingDir, params.backgroundAudioUrl);
      let finalUrl = videoPath;
      if (params.userId && r2Storage.isAvailable) {
        const r2 = await r2Storage.uploadLocalFile(videoPath, params.userId, 'renders/native', 'video/mp4');
        finalUrl = r2.url || videoPath;
      }
      return { success: true, videoUrl: finalUrl, sceneImages };
    } catch (err: any) {
      console.error(`[RenderingEngine] Faceless render failed: ${err.message}`);
      this.cleanupDir(workingDir);
      return { success: false, sceneImages: [], error: err.message || 'Faceless render failed' };
    }
  }

  /**
   * Generate a single image using GPT Image 2. For image_creation/image_editing.
   * Returns the local path to the generated PNG.
   */
  async renderImage(prompt: string, userId?: string, inputImageUrl?: string, opts?: { size?: string; noText?: boolean; castReference?: string }): Promise<{ success: boolean; imageUrl?: string; error?: string; sourceImage?: SourceImageOutcome; castReference?: { used: boolean; reference: string } }> {
    const taskId = uuidv4().slice(0, 8);
    const workingDir = path.join(this.tempDir, `img_${taskId}`);
    fs.mkdirSync(workingDir, { recursive: true });

    try {
      const { imagePath: localPath, sourceImage, castReference } = await this.generateSceneImage(prompt, workingDir, 0, 'high', inputImageUrl, opts);
      let finalUrl = localPath;
      if (userId && r2Storage.isAvailable) {
        const r2 = await r2Storage.uploadLocalFile(localPath, userId, 'renders/images', 'image/png');
        finalUrl = r2.url || localPath;
      }
      return { success: true, imageUrl: finalUrl, ...(sourceImage ? { sourceImage } : {}), ...(castReference ? { castReference } : {}) };
    } catch (err: any) {
      console.error('[RenderingEngine] Image generation failed:', err.message);
      this.cleanupDir(workingDir);
      return { success: false, error: err.message };
    }
  }

  /**
   * Phase 1: Generate a single scene image using OpenAI gpt-image-2.
   * Calls POST /v1/images/generations with quality parameter (required).
   * Response: {data: [{b64_json: '...'}], output_format: 'png', size: '...'}
   */
  private async generateSceneImage(prompt: string, outputDir: string, index: number, quality: string = 'high', inputImageUrl?: string, opts?: { size?: string; noText?: boolean; castReference?: string }): Promise<{ imagePath: string; sourceImage?: SourceImageOutcome; castReference?: { used: boolean; reference: string } }> {
    const outputPath = path.join(outputDir, `scene_${index.toString().padStart(2, '0')}.png`);
    
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY not configured — cannot generate scene images');
    }

        // When the user uploaded a reference/design/hero image, drive the generation from it
    // via the edits endpoint (input image + prompt). Best-effort: fetch the remote bytes,
    // POST multipart to /v1/images/edits. If the provider rejects input-image editing,
    // we fall back to text-only generations (with the reference already injected into the
    // prompt upstream), so an upload never breaks the pipeline.
    let b64Json: string | undefined;
    // Owner rule (Oct 30): a dropped upload must never be silent. `sourceImage`
    // records whether the client's reference really reached the image model so the
    // pipeline can persist it on the project (metadata.sourceImageUsed) and the
    // video that lost its photo stays identifiable after the fact.
    let sourceImage: SourceImageOutcome | undefined;
    // THE CAST REFERENCE (owner, Nov 30): the anchor scene's picture, handed to every
    // other scene's call so the SAME face, hair, clothes and room are drawn again.
    // Words cannot carry an identity — this picture can, and it travels WITH the
    // client's photo rather than instead of it (both are sent as edit inputs).
    const castReference = opts?.castReference ? String(opts.castReference) : '';
    let castOutcome: { used: boolean; reference: string } | undefined;
    const references = [inputImageUrl, castReference || undefined].filter((r): r is string => Boolean(r));
    if (references.length) {
      const reference = describeReferenceImage(references[0]);
      try {
        b64Json = await this.generateFromInputImage(
          references.length === 1 ? references[0] : references,
          opts?.noText ? appendSceneStillGuards(prompt) : prompt, quality, apiKey, opts?.size,
        );
        sourceImage = inputImageUrl ? { used: true, reference } : undefined;
        if (castReference) castOutcome = { used: true, reference: describeReferenceImage(castReference) };
        console.log(`[RenderingEngine] Image generated via gpt-image-2 (input-image edit) reference=${reference}${castReference ? ` cast=${describeReferenceImage(castReference)}` : ''}`);
      } catch (inputErr: any) {
        // A CAST REFERENCE THAT CANNOT BE APPLIED IS A FAILURE TO REPORT (owner, Nov 30):
        // falling back to a text-only generation here would draw a STRANGER and the video
        // would look continuous while showing a different person. Never a quiet drift.
        if (castReference) {
          console.error(`[RenderingEngine] CAST REFERENCE NOT APPLIED — reference=${describeReferenceImage(castReference)} error=${inputErr?.message || inputErr} — failing the scene instead of drawing a different person.`);
          throw new Error(`the cast reference image could not be applied to this scene (${inputErr?.message || inputErr})`);
        }
        // LOUD: name the reference AND the error. This used to be a one-line
        // console.warn that hid a TypeError on a bare filesystem path — the exact
        // bug that made every uploaded photo vanish from the finished video.
        console.error(
          `[RenderingEngine] SOURCE IMAGE NOT USED — reference=${reference} error=${inputErr?.message || inputErr} ` +
          `— falling back to text-only generation; the uploaded photo will NOT appear in this scene.`,
        );
        sourceImage = { used: false, reference, reason: String(inputErr?.message || inputErr) };
        b64Json = undefined;
      }
    }
    if (!b64Json) {
      const response = await fetchWithRetryOnTimeout(fetch, 'https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: 'gpt-image-2',
          prompt: opts?.noText ? appendSceneStillGuards(prompt) : prompt,
          n: 1,
          quality,
          ...(opts?.size ? { size: opts.size } : {}),
        }),
      });
      // gpt-image-2 can legitimately take 60-120s+ to render a high-quality image.
      // 60s was aborting healthy generations ("The operation was aborted due to
      // timeout") before OpenAI had a chance to respond, failing every still scene.
      // The scene worker deadline in sceneVideoPipelineService is the safety net.
      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new Error(`gpt-image-2 API error (${response.status}): ${errorBody.slice(0, 200)}`);
      }
      const data = await response.json();
      b64Json = data?.data?.[0]?.b64_json;
    }
if (!b64Json) {
      throw new Error('No b64_json in gpt-image-2 response');
    }

    // Decode base64 and save as PNG
    const base64Data = b64Json.replace(/^data:image\/png;base64,/, '');
    const imageBuffer = Buffer.from(base64Data, 'base64');
    await sharp(imageBuffer).png().toFile(outputPath);

    console.log(`[RenderingEngine] Scene ${index} image generated via gpt-image-2 (quality: ${quality})`);
    return { imagePath: outputPath, sourceImage, ...(castOutcome ? { castReference: castOutcome } : {}) };
  }
  /** Drive gpt-image-2 from a user-uploaded image via the multipart edits endpoint.
   *  Takes ONE reference or SEVERAL (the client's photo and the cast anchor): the
   *  edits endpoint accepts an array of input images, sent as repeated `image` parts. */
  private async generateFromInputImage(inputImageUrl: string | string[], prompt: string, quality: string, apiKey: string, size?: string): Promise<string> {
    // A client reference may be an http(s) URL, a data: URI, or a LOCAL PATH on
    // this container (what the upload endpoint returns). loadReferenceImageBytes
    // turns all three into real bytes; a bare path used to throw
    // `TypeError: Failed to parse URL` here and the photo was silently dropped.
    const refs = Array.isArray(inputImageUrl) ? inputImageUrl : [inputImageUrl];
    const form = new FormData();
    form.append('model', 'gpt-image-2');
    form.append('prompt', prompt);
    form.append('n', '1');
    form.append('quality', quality);
    if (size) form.append('size', size);
    for (const ref of refs) {
      const { bytes, mime, filename } = await loadReferenceImageBytes(ref);
      // Copy into a fresh ArrayBuffer: a Node Buffer's backing store is typed
      // ArrayBufferLike (may be SharedArrayBuffer) and is not a valid BlobPart.
      const imageArrayBuffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(imageArrayBuffer).set(bytes);
      form.append('image', new Blob([imageArrayBuffer], { type: mime }), filename);
    }
    const response = await fetchWithRetryOnTimeout(fetch, 'https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}` },
      body: form as any,
    });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(`gpt-image-2 edits API error (${response.status}): ${errorBody.slice(0, 200)}`);
    }
    const data = await response.json();
    const b64 = data?.data?.[0]?.b64_json;
    if (!b64) throw new Error('No b64_json in gpt-image-2 edits response');
    return b64;
  }

  /**
   * FACELESS STILL GUARD (owner Oct 9 — F1 "still displaying the bullet points"):
   * gpt-image-2 paints any word-like content a prompt mentions (feature lists,
   * UI copy, benefit bullets) INTO the image. Appended deterministically at the
   * call site (never trusted to the LLM): the image must be photography/3D with
   * ZERO legible text, and 9:16 portrait so the 1080x1920 Ken Burns crop never
   * slices a horizontal text layout (the landscape stills 1672x941/1921x819
   * were fragments of painted bullets after portrait cropping).
   */
  /**
   * Phase 2: Apply text overlays via Sharp (SVG compositing).
   * Pure native rendering — no external design tool needed.
   *
   * CONTENT HYGIENE (owner Sep 28): overlay text must ONLY ever be short,
   * customer-facing hook copy (e.g. "New drop", "Link in bio"). It must NEVER
   * contain visualPrompt content, scene descriptions, "Scene N of M", prompt
   * echoes, or any planner/internal text. Any overlay that fails the check is
   * DROPPED entirely; if no overlay survives, the clean image is returned
   * untouched (safest: no text beats wrong text).
   */
  private async applyTextOverlays(
    imagePath: string,
    overlays: TextOverlay[],
    outputDir: string,
    index: number
  ): Promise<string> {
    const safe = (overlays || []).filter(o => isCustomerFacingOverlayText(o.text));
    if (safe.length === 0) {
      const dropped = (overlays || []).filter(o => !isCustomerFacingOverlayText(o.text));
      if (dropped.length > 0) {
        console.warn(`[PIPELINE] overlay_hygiene: dropped ${dropped.length} non-customer-facing overlay(s): ${dropped.map(o => JSON.stringify(o.text)).join(', ')}`);
      }
      return imagePath; // clean still — NO overlay rather than internal text
    }
    if (safe.length !== (overlays || []).length) {
      console.warn(`[PIPELINE] overlay_hygiene: kept ${safe.length}/${overlays.length} customer-facing overlay(s)`);
    }
    let image = sharp(imagePath);
    for (const overlay of safe) {
      const svg = this.buildTextSvg(overlay);
      image = image.composite([{
        input: Buffer.from(svg),
        gravity: 'south',
        top: 0,
        left: 0,
      }]);
    }
    const outputPath = path.join(outputDir, `scene_${index.toString().padStart(2, '0')}_text.png`);
    await image.toFile(outputPath);
    return outputPath;
  }
  /**
   * Phase 3: Compose video from scene images via FFmpeg.
   * Each scene has a configurable duration + transition.
   */
  private composeVideo(
    sceneImages: string[],
    scenes: ProductionScene[],
    pacing: string,
    outputDir: string,
    backgroundAudioUrl?: string
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const outputPath = path.join(outputDir, `final_render.mp4`);

      // Calculate frames per scene based on duration (30fps)
      const frameRates = scenes.map(s => `-framerate 1/${s.durationSeconds}`);

      // Build FFmpeg command
      const command = ffmpeg();

      // Add each scene as input
      sceneImages.forEach((img, i) => {
        command.input(img);
      });

      // Build filter complex for transitions and concatenation
      const filterParts: string[] = [];
      const inputLabels: string[] = [];

      for (let i = 0; i < sceneImages.length; i++) {
        const label = `[${i}:v]`;
        const scene = scenes[i];
        // Set frame duration by repeating the frame at target fps
        const totalFrames = scene.durationSeconds * 30;
        inputLabels.push(`[v${i}]`);
        filterParts.push(
          `${label}trim=duration=${scene.durationSeconds}[v${i}]`
        );
      }

      // Concat all scenes
      const concatInput = inputLabels.join('');
      filterParts.push(`${concatInput}concat=n=${sceneImages.length}:v=1:a=0[vout]`);

      command
        .outputOptions([
          '-filter_complex', filterParts.join(';'),
          '-map', '[vout]',
          '-c:v', 'libx264',
          '-preset', 'medium',
          '-crf', '23',
          '-pix_fmt', 'yuv420p',
          '-r', '30',
        ]);

      // Add background audio if provided
      if (backgroundAudioUrl) {
        command.input(backgroundAudioUrl)
          .outputOptions(['-c:a', 'aac', '-shortest']);
      }

      command
        .on('end', () => {
          console.log(`[RenderingEngine] Video rendered: ${outputPath}`);
          resolve(outputPath);
        })
        .on('error', (err) => {
          console.error('[RenderingEngine] FFmpeg error:', err.message);
          reject(err);
        })
        .save(outputPath);
    });
  }

  /**
   * Build SVG text overlay for Sharp compositing.
   */
  private buildTextSvg(overlay: TextOverlay): string {
    const fontFamily = overlay.fontStyle.includes('serif')
      ? "'Playfair Display', Georgia, serif"
      : "'Inter', Helvetica, sans-serif";

    const fontWeight = overlay.fontStyle.includes('bold') ? 700 : 300;

    const yPos = this.getTextYPosition(overlay.position);

    // Semi-transparent background for readability
    const bgHeight = overlay.fontSize * 1.8;
    const bgY = overlay.position === 'top' ? 20 :
               overlay.position === 'center' ? 512 - bgHeight / 2 :
               overlay.position === 'bottom_third' ? 650 - bgHeight / 2 :
               1024 - bgHeight - 30;

    return `
      <svg width="1024" height="1024">
        <style>
          .bg { fill: rgba(0,0,0,0.3); }
          .text { 
            font-family: ${fontFamily}; 
            font-weight: ${fontWeight}; 
            font-size: ${overlay.fontSize}px; 
            fill: ${overlay.color}; 
            text-anchor: middle;
            dominant-baseline: central;
          }
          .shadow {
            filter: drop-shadow(0px 2px 4px rgba(0,0,0,0.4));
          }
        </style>
        <rect class="bg" x="50" y="${bgY}" width="924" height="${bgHeight}" rx="12"/>
        <text class="text shadow" x="512" y="${yPos}">${this.escapeXml(overlay.text)}</text>
      </svg>
    `;
  }

  private getTextYPosition(position: string): number {
    switch (position) {
      case 'top': return 60 + 30; // 20px padding + half font
      case 'center': return 512;
      case 'bottom_third': return 650;
      case 'bottom': return 1024 - 50;
      default: return 512;
    }
  }

  private escapeXml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /**
   * Clean up temporary files.
   */
  cleanupDir(dirPath: string): void {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
      // Silently ignore cleanup errors
    }
  }

  /**
   * Render a video with intelligent speech cleanup applied.
   * Runs the cleanup pipeline BEFORE standard FFmpeg edits:
   *   1. Analyze audio (Whisper transcription + silence detection)
   *   2. Build Edit Decision List (pauses, fillers, false starts)
   *   3. Apply cuts via FFmpeg trim+concat
   *   4. Output to R2
   */
  async renderWithCleanup(
    inputPath: string,
    outputPath: string,
    userId?: string,
  ): Promise<{ success: boolean; outputPath?: string; r2Key?: string; editsApplied: number; error?: string }> {
    // Dynamic import to avoid circular dependency
    const { speechCleanupService } = await import('./speechCleanupService.js');

    const result = await speechCleanupService.processVideo(inputPath, userId);

    if (result.success && result.outputPath) {
      // Copy to the requested output path if different from the cleanup output
      if (result.outputPath !== outputPath) {
        try {
          fs.copyFileSync(result.outputPath, outputPath);
        } catch {}
      }
      return {
        success: true,
        outputPath,
        r2Key: result.r2Key,
        editsApplied: result.editsApplied,
      };
    }

    return {
      success: false,
      error: result.error || 'Cleanup pipeline failed',
      editsApplied: 0,
    };
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────────

export const renderingEngine = new RenderingEngine();