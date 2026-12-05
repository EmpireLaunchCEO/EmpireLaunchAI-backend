/**
 * BUILD IDENTITY — which commit is actually serving, answered at runtime.
 *
 * Until now there was no way to tell whether the live Railway service was
 * running the newest merged commit: `/health` returned a hard-coded version
 * string, `/debug-build` returned the same one, and the GitHub deployment
 * record on backend commits is a Vercel job for a different service. Railway
 * injects `RAILWAY_GIT_COMMIT_SHA` into every deploy, so reading that env var
 * at REQUEST time — never cached at import, never baked in at build time — is
 * the only honest answer available from inside the process.
 *
 * Two rules, both from the plan's own lessons:
 *   1. Never crash and never 404. A missing or blank env var is `"unknown"`,
 *      not an error — a version probe that fails is worse than no probe.
 *   2. Nothing here may throw, so `/health` (which now carries the same commit
 *      field) cannot be taken down by it.
 */

/** Railway injects this into every deploy; it is the commit that was built. */
export const COMMIT_SHA_ENV_VAR = 'RAILWAY_GIT_COMMIT_SHA';

/** What we report when the variable is absent, blank or unreadable. */
export const UNKNOWN_COMMIT = 'unknown';

/** The variable every Stripe caller in this repo reads (planAccess, stripeService, …). */
export const STRIPE_SECRET_KEY_ENV_VAR = 'STRIPE_SECRET_KEY';

/** Most leading characters of the key that may ever leave this process. */
export const STRIPE_KEY_PREFIX_CHARS = 8;

/** Most trailing characters of the key that may ever leave this process. */
export const STRIPE_KEY_LAST4_CHARS = 4;

/**
 * Below this length, `prefix` + `last4` would overlap and the two hints together
 * would reconstruct the whole key — so a short key gets no hints at all.
 */
export const STRIPE_KEY_MIN_LENGTH_FOR_HINTS =
  STRIPE_KEY_PREFIX_CHARS + STRIPE_KEY_LAST4_CHARS + 4;

/** Which Stripe key this process is holding — described, never disclosed. */
export interface StripeKeyIdentity {
  /** Whether THIS PROCESS can read a Stripe secret key at all. */
  stripeKeyConfigured: boolean;
  /** First 8 characters of the key (`sk_live_`, `rk_live_`, …), or null. */
  stripeKeyPrefix: string | null;
  /** Last 4 characters of the key, or null. */
  stripeKeyLast4: string | null;
  /** The env var the key was read from — the name, never the value. */
  stripeKeyVar: string;
}

/**
 * Describe the Stripe secret key the running process holds, safely.
 *
 * "Did my key land?" used to be a guess: a boolean said *something* was set but
 * not *which* key, so a restricted `rk_` key pasted where a live `sk_live_` key
 * belonged looked identical to the right one. The mode prefix and the last four
 * characters answer that without handing anyone a usable key:
 *
 *   - never more than 8 leading and 4 trailing characters, ever;
 *   - never the value, and never both halves of a key short enough for the two
 *     hints to overlap;
 *   - nothing here throws, so `/version` cannot be taken down by a bad env var.
 */
export function describeStripeKey(
  env: Record<string, string | undefined> = process.env,
): StripeKeyIdentity {
  const described: StripeKeyIdentity = {
    stripeKeyConfigured: false,
    stripeKeyPrefix: null,
    stripeKeyLast4: null,
    stripeKeyVar: STRIPE_SECRET_KEY_ENV_VAR,
  };

  let key: string;
  try {
    const raw = env?.[STRIPE_SECRET_KEY_ENV_VAR];
    key = typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return described;
  }

  if (key.length === 0) return described;

  described.stripeKeyConfigured = true;

  // Too short to hint at without the hints adding up to the whole key.
  if (key.length < STRIPE_KEY_MIN_LENGTH_FOR_HINTS) return described;

  described.stripeKeyPrefix = key.slice(0, STRIPE_KEY_PREFIX_CHARS);
  described.stripeKeyLast4 = key.slice(-STRIPE_KEY_LAST4_CHARS);
  return described;
}

export interface VersionInfo extends StripeKeyIdentity {
  /** The commit Railway built and is running, or `"unknown"`. */
  commit: string;
  /** ISO timestamp of when this process started. */
  startedAt: string;
  /** Whole seconds since this process started. */
  uptimeSeconds: number;
}

/**
 * The instant this process started, derived from `process.uptime()` so it
 * reflects the process and not merely the moment this module was imported.
 */
function processStartedAtIso(): string {
  try {
    const uptime = process.uptime();
    const ms = Number.isFinite(uptime) && uptime >= 0 ? Date.now() - uptime * 1000 : Date.now();
    return new Date(ms).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

const PROCESS_STARTED_AT = processStartedAtIso();

/**
 * The running commit sha from the environment, trimmed, or `"unknown"`.
 * `env` is injectable so the behaviour is testable without touching the real
 * process environment.
 */
export function resolveCommitSha(
  env: Record<string, string | undefined> = process.env,
): string {
  try {
    const raw = env?.[COMMIT_SHA_ENV_VAR];
    if (typeof raw !== 'string') return UNKNOWN_COMMIT;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : UNKNOWN_COMMIT;
  } catch {
    return UNKNOWN_COMMIT;
  }
}

/** The body served by `GET /version`, and the `commit` field added to `/health`. */
export function getVersionInfo(
  env: Record<string, string | undefined> = process.env,
): VersionInfo {
  let uptimeSeconds = 0;
  try {
    const uptime = process.uptime();
    uptimeSeconds = Number.isFinite(uptime) && uptime >= 0 ? Math.round(uptime) : 0;
  } catch {
    uptimeSeconds = 0;
  }

  return {
    commit: resolveCommitSha(env),
    startedAt: PROCESS_STARTED_AT,
    uptimeSeconds,
    ...describeStripeKey(env),
  };
}
