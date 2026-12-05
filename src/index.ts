import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import morgan from 'morgan';
import { createServer } from 'http';
import path from 'path';

import agentRoutes from './routes/agentRoutes.js';
import authRoutes from './routes/authRoutes.js';
import stripeRoutes from './routes/stripeRoutes.js';
import mediaRoutes from './routes/mediaRoutes.js';
import emailRoutes from './routes/emailRoutes.js';
import approvalRoutes from './routes/approvalRoutes.js';
import analyticsRoutes from './routes/analyticsRoutes.js';
import socialCommerceRoutes from './routes/socialCommerceRoutes.js';
import campaignRoutes from './routes/campaignRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import stripeWebhookRoutes from './routes/stripeWebhookRoutes.js';
import { STRIPE_WEBHOOK_PATH } from './services/stripeWebhookService.js';
import blueprintRoutes from './routes/blueprintRoutes.js';
import neuralDiscoveryRoutes from './routes/neuralDiscoveryRoutes.js';
import onboardingRoutes from './routes/onboardingRoutes.js';
import paymentButtonRoutes from './routes/paymentButtonRoutes.js';
import protectedButtonRoutes from './routes/protectedButtonRoutes.js';
import reviewRoutes from './routes/reviewRoutes.js';
import paypalRoutes from './routes/paypalRoutes.js';
import pushRoutes from './routes/pushRoutes.js';
import empireStudioRoutes from './routes/empireStudioRoutes.js';
import studioRoutes from './routes/studioRoutes.js';
import accessRoutes from './routes/accessRoutes.js';
import libraryRoutes from './routes/libraryRoutes.js';
import settingsRoutes from './routes/settingsRoutes.js';
import vaultRoutes from './routes/vaultRoutes.js';
import verificationRoutes from './routes/verificationRoutes.js';
import retentionRoutes from './routes/retentionRoutes.js';
import revenueRoutes from './routes/revenueRoutes.js';
import marketDnaRoutes from './routes/marketDnaRoutes.js';
import massDnaRoutes from './routes/massDnaRoutes.js';
import dispatchRoutes from './routes/dispatchRoutes.js';
import integrationRoutes from './routes/integrationRoutes.js';
import mobileRoutes from './routes/mobileRoutes.js';
import auditRoutes from './routes/auditRoutes.js';
import cinemaRoutes from './routes/cinemaRoutes.js';
import setupRoutes from './routes/setupRoutes.js';
import actionRoutes from './routes/actionRoutes.js';
import subscriptionRoutes from './routes/subscriptionRoutes.js';
import etsyRoutes from './routes/etsyRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import repRoutes from './routes/repRoutes.js';
import billingRoutes from './routes/billingRoutes.js';
import versionRoutes from './routes/versionRoutes.js';
import voiceRoutes from './routes/voiceRoutes.js';
import { resolveCommitSha } from './services/versionInfo.js';

import { startVideoQueueWorker } from './services/videoQueueService.js';
import { sceneVideoPipelineService } from './services/sceneVideoPipelineService.js';

import { agentWorker } from './workers/agentWorker.js';
import { schedulerWorker } from './workers/schedulerWorker.js';
import { onboardingWorker } from './workers/onboardingWorker.js';
import { startNeuralBrowserWorker } from './workers/neuralBrowserWorker.js';
import { startDistributionWorker } from './workers/distributionWorker.js';
import { startDnaLabWorker } from './workers/dnaLabWorker.js';
import { startAIWorker } from './services/queueService.js';
import { webSocketService } from './services/websocketService.js';
import { globalRateLimiter } from './middleware/rateLimiter.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { requireActivePlan } from './middleware/requireActivePlan.js';
import { schedulerService } from './services/schedulerService.js';
import { dnaVaultService } from './utils/dnaVaultService.js';

import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { migrate as migrateLibsql } from 'drizzle-orm/libsql/migrator';
import { db } from './db/index.js';

dotenv.config();

const app = express();
const httpServer = createServer(app);
const port = parseInt(process.env.PORT || '3000', 10);

// Auto-run drizzle-kit migrations on PostgreSQL (Railway) — always on non-Vercel deploys
if (!process.env.VERCEL && process.env.DATABASE_URL && !process.env.DATABASE_URL.startsWith('libsql:') && !process.env.DATABASE_URL.startsWith('file:')) {
  console.log('[Database] Running drizzle-pg migrations...');
  try {
    await migratePg(db, { migrationsFolder: './drizzle-pg' });
    console.log('[Database] Migrations complete.');
  } catch (err) {
    console.error('[Database] Migration failed:', err);
  }
}

// Initialize WebSocket Service
webSocketService.init(httpServer);

if (!process.env.VERCEL) {
  // Start video queue worker — always on, no gating
  startVideoQueueWorker();
  // Scene pipeline restart-safety: recover projects stuck in generating/assembling
  // after a process restart, immediately on boot and then every 5 min.
  sceneVideoPipelineService.startWatchdog();

  // All background workers gated behind ENABLE_BACKGROUND_WORKERS env var
  // These call GPT 5.2 on a schedule — only enable when actively needed
  if (process.env.ENABLE_BACKGROUND_WORKERS === 'true') {
    console.log('[Worker] Activating background workers...');
    agentWorker.start();
    schedulerWorker.start();
    startAIWorker();
    startNeuralBrowserWorker();
    startDistributionWorker();
    startDnaLabWorker();
    
    // Start the weekly Canva gallery DNA harvest scheduler (Playwright-based)
    schedulerService.start();
  } else {
    console.log('[Worker] Background workers DISABLED (set ENABLE_BACKGROUND_WORKERS=true to enable).');
  }

  // DNA Vault daily pruning — caps at 100k strands, removes lowest-scoring 1%
  setInterval(async () => {
    try {
      const result = await dnaVaultService.pruneIfNeeded(100000);
      if (result.removed > 0) {
        console.log(`[VaultPrune] Removed ${result.removed} strands. ${result.remaining} remaining.`);
      }
    } catch (e: any) {
      console.error('[VaultPrune] Failed:', e.message);
    }
  }, 24 * 60 * 60 * 1000); // Daily
  
  // Note: onboardingWorker starts automatically upon import
  console.log('[Worker] Onboarding Surge Guard & Neural Browser Active');
}

if (!process.env.VERCEL) {
  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Bizrunner Scaling-Ready Server is running on port ${port} [v6-job-queue]`);
  });
}

// Security headers come from ONE module (`middleware/securityHeaders.ts`), which
// sends `Cross-Origin-Resource-Policy: cross-origin` so the site can play the
// API's own voice samples, stills and videos. Mounted before every route below.
app.use(securityHeaders);
app.use(cors());
app.use(morgan('dev'));

// Stripe payment webhook — MUST be mounted before the global express.json().
// Signature verification needs the exact raw bytes Stripe signed; a body that has
// been through a JSON parser can never match. It also sits before the rate limiter
// so a Stripe retry is never answered 429. Nothing else touches this path.
app.use(STRIPE_WEBHOOK_PATH, stripeWebhookRoutes);

app.use(express.json());

// Build identity (GET /version) — mounted before the rate limiter and before
// every route that could ever sit behind auth, so the running commit is always
// readable. It answers 200 with `"unknown"` when RAILWAY_GIT_COMMIT_SHA is unset.
app.use(versionRoutes);

app.use(globalRateLimiter);

// Serve static assets
app.use('/assets', express.static(path.join(process.cwd(), 'public/assets')));
// Serve rendered video files
app.use('/renders', express.static(path.join(process.cwd(), 'temp', 'renders')));

app.use('/api/agent', agentRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/stripe', stripeRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/email', emailRoutes);
app.use('/api/approval', approvalRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/social-commerce', socialCommerceRoutes);
app.use('/api/campaign', campaignRoutes);
app.use('/api/webhook', webhookRoutes);
app.use('/api/blueprint', blueprintRoutes);
app.use('/api/discovery', neuralDiscoveryRoutes);
app.use('/api/onboarding', onboardingRoutes);
app.use('/api/payment-buttons', paymentButtonRoutes);
app.use('/protected', protectedButtonRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/paypal', paypalRoutes);
app.use('/api/push', pushRoutes);
// ─── THE PAID-ACCESS GATE (owner, Dec 5: no payment, no Studio) ─────────────
// Studio opens only for an account Stripe says has an active plan. The owner's
// account and the two test clients are exempt (read from the user row, never a
// header). A missing key or a Stripe outage resolves to 'unverified' and lets
// the request through — the record on the user row says so. See
// services/planAccess.ts and middleware/requireActivePlan.ts.
app.use('/api/studio', requireActivePlan, studioRoutes);
app.use('/api/studio', requireActivePlan, empireStudioRoutes);
app.use('/api/library', libraryRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/vault', vaultRoutes);
app.use('/api/verification', verificationRoutes);
app.use('/api/retention', retentionRoutes);
app.use('/api/revenue', revenueRoutes);
app.use('/api/market-dna', marketDnaRoutes);
app.use('/api/mass-dna', massDnaRoutes);
app.use('/api/dispatch', dispatchRoutes);
app.use('/api/integrations', integrationRoutes);
app.use('/api/mobile', mobileRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/cinema', cinemaRoutes);
app.use('/api/setup', setupRoutes);
app.use('/api/actions', actionRoutes);
app.use('/api/etsy', etsyRoutes);
// Owner-only admin numbers (must be mounted before the catch-all '/api' router)
app.use('/api/admin', adminRoutes);
// Sales-rep tracking (spec REP-TRACKING-SPEC.md): a rep's own link + numbers,
// and the owner's view of what she owes. Mounted before the catch-all '/api'.
app.use('/api/rep', repRoutes);
// Real billing truth (GET /api/billing/me, POST /api/billing/cancel) — also
// mounted before the catch-all '/api' router.
app.use('/api/billing', billingRoutes);
// What the Studio page asks on entry: is this account's plan active? Mounted
// before the catch-all '/api' router. It is a courtesy to the UI — the gate
// itself is `requireActivePlan` on /api/studio.
app.use('/api/access', accessRoutes);
// THE VOICE PICKER (owner, 23 Nov): the per-gender voice catalogue + a cached
// ~4s sample of each voice in the chosen tone. Mounted BEFORE the catch-all
// '/api' router, or its paths would be swallowed by the subscription router.
app.use('/api/voices', voiceRoutes);
app.use('/api', subscriptionRoutes);

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    scale: 'ready',
    version: 'v3.1.2_debug_reg_v3',
    commit: resolveCommitSha(),
  });
});

app.get('/debug-build', (req, res) => {
  res.json({ 
    message: 'Build successful', 
    timestamp: new Date().toISOString(),
    env: process.env.NODE_ENV,
    version: 'v3.1.2_debug_reg_v3'
  });
});
app.get('/infra-health-v13', (req, res) => {
  res.json({ status: 'ok', scale: 'ready', version: 'v3.1.2_debug_reg_v3' });
});

// Global Express error handler to prevent crashes
app.use((err: any, req: any, res: any, next: any) => {
  console.error('[GlobalErrorHandler]', err?.message || err);
  res.status(err?.status || 500).json({ error: err?.message || 'Internal server error' });
});

export default app;
/* Tech Troubleshooter Fix - Sat Jun 27 20:45:00 UTC 2026 */
