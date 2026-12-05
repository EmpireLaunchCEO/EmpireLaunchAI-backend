/**
 * `GET /version` — what commit is serving, and which Stripe key it holds,
 * without guessing.
 *
 * Mounted at the app root, ahead of the rate limiter and every other route, so
 * the answer is reachable even from a client that has been throttled, and so no
 * future auth middleware can hide it. It has no dependencies beyond the
 * environment: no DB, no model, no network.
 *
 * It always answers 200. A missing `RAILWAY_GIT_COMMIT_SHA` is `"unknown"` — a
 * build probe that 404s or 500s tells you nothing, which is exactly the state
 * this route exists to end.
 *
 * The Stripe fields are a DESCRIPTION, never the secret: the key's mode prefix
 * (at most 8 characters), its last 4, and the name of the variable it came from.
 * "Did my key land?" is answered; the key itself never leaves the process.
 */
import { Router } from 'express';

import {
  describeStripeKey,
  getVersionInfo,
  UNKNOWN_COMMIT,
} from '../services/versionInfo.js';

const versionRoutes = Router();

/**
 * The body served when the happy path throws. Same shape as `getVersionInfo()`
 * — including the Stripe identity fields — so a caller never has to branch on
 * which path answered, and the Stripe fields never silently vanish.
 */
export function versionFallbackBody(): ReturnType<typeof getVersionInfo> {
  return {
    commit: UNKNOWN_COMMIT,
    startedAt: new Date().toISOString(),
    uptimeSeconds: 0,
    ...describeStripeKey(),
  };
}

versionRoutes.get('/version', (_req, res) => {
  try {
    res.json(getVersionInfo());
  } catch {
    // Belt and braces: the probe must never be the thing that takes the app down.
    res.json(versionFallbackBody());
  }
});

export default versionRoutes;
