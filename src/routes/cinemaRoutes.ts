import { Router } from 'express';
import { cinemaController, upload } from '../controllers/cinemaController.js';
import { mobileAuth } from '../middleware/mobileAuth.js';
import { denyDemo } from '../middleware/demoRefusal.js';

const router = Router();

/**
 * Cinema Hub Routes — Secure Upload & Neural Twin Generation
 */

// Upload facial photo for Neural Twin (max 10MB)
router.post('/upload-photo', mobileAuth, upload.single('photo'), (req, res) =>
  cinemaController.uploadPhoto(req, res)
);

// Upload raw video material for AI editing (max 200MB)
router.post('/upload-video', mobileAuth, upload.single('video'), (req, res) =>
  cinemaController.uploadVideo(req, res)
);

// Enhance uploaded video with Empire Style
router.post('/enhance-video', mobileAuth, (req, res) =>
  cinemaController.enhanceVideo(req, res)
);

// The caption faces, colours and sizes a client may pick from — the allowlist
// itself, so the picker offers exactly what the renderer can draw.
router.get('/caption-options', mobileAuth, (req, res) =>
  cinemaController.captionOptions(req, res)
);

// Create Neural Twin video from photo + script
router.post('/create-twin', mobileAuth, (req, res) =>
  cinemaController.createNeuralTwin(req, res)
);

// Generate video from text idea (Gemini → Sora 2 / GPT Image 2 + FFmpeg pipeline)
router.post('/generate-video', mobileAuth, denyDemo, (req, res) =>
  cinemaController.generateVideo(req, res)
);

// Get daily usage remaining
router.get('/usage', mobileAuth, (req, res) =>
  cinemaController.getUsage(req, res)
);

// Check asset status
router.get('/status/:assetId', mobileAuth, (req, res) =>
  cinemaController.getAssetStatus(req, res)
);

// Get user's creations (for Operations Base display)
router.get('/creations', mobileAuth, (req, res) =>
  cinemaController.getCreations(req, res)
);

// Post video to TikTok via Neural Action Engine
router.post('/post-tiktok', mobileAuth, upload.single('video'), (req, res) =>
  cinemaController.postToTikTok(req, res)
);

// Post video to Instagram Reels via Neural Action Engine
router.post('/post-instagram-reel', mobileAuth, upload.single('video'), (req, res) =>
  cinemaController.postToInstagramReel(req, res)
);

export default router;