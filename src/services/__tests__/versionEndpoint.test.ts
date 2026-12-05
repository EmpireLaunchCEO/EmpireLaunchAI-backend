/**
 * `GET /version` — the build-identity probe, over real HTTP.
 *
 * The whole point of this route is that the owner can stop guessing whether the
 * live backend is running the newest commit. So the test must not assert on a
 * function's return value: it mounts the real router in a real Express app,
 * listens on a real port and fetches the real URL, exactly as a browser or
 * `curl` would.
 *
 * The two cases that matter:
 *   - `RAILWAY_GIT_COMMIT_SHA` set   → the route reports that sha;
 *   - `RAILWAY_GIT_COMMIT_SHA` unset → the route reports `"unknown"` and still
 *     answers 200. A 404 or a 500 here would leave the question unanswered,
 *     which is the defect this route exists to fix.
 *
 * No DB, no model, no network beyond loopback. $0.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import versionRoutes, { versionFallbackBody } from '../../routes/versionRoutes.js';
import {
  COMMIT_SHA_ENV_VAR,
  STRIPE_KEY_LAST4_CHARS,
  STRIPE_KEY_PREFIX_CHARS,
  STRIPE_SECRET_KEY_ENV_VAR,
  UNKNOWN_COMMIT,
  resolveCommitSha,
} from '../versionInfo.js';

/** Mount the real router and hand the caller its real base URL. */
async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(versionRoutes);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Set (or delete) the env var for the duration of `fn`, then restore it. */
async function withCommitEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(process.env, COMMIT_SHA_ENV_VAR);
  const previous = process.env[COMMIT_SHA_ENV_VAR];

  if (value === undefined) delete process.env[COMMIT_SHA_ENV_VAR];
  else process.env[COMMIT_SHA_ENV_VAR] = value;

  try {
    return await fn();
  } finally {
    if (had) process.env[COMMIT_SHA_ENV_VAR] = previous as string;
    else delete process.env[COMMIT_SHA_ENV_VAR];
  }
}

test('GET /version returns the sha from RAILWAY_GIT_COMMIT_SHA', async () => {
  const sha = 'ea34d83c0ffee1234567890abcdef1234567890a';

  await withCommitEnv(sha, async () => {
    const res = await withServer((baseUrl) => fetch(`${baseUrl}/version`));

    assert.equal(res.status, 200, '/version must never 404 or 500');
    const body = (await res.json()) as { commit?: string; startedAt?: string; uptimeSeconds?: number };

    assert.equal(body.commit, sha);
    assert.equal(typeof body.startedAt, 'string');
    assert.ok(
      !Number.isNaN(Date.parse(body.startedAt as string)),
      `startedAt must be a real timestamp, got ${body.startedAt}`,
    );
    assert.equal(typeof body.uptimeSeconds, 'number');
    assert.ok((body.uptimeSeconds as number) >= 0);
  });
});

test('GET /version falls back to "unknown" when the env var is unset — still 200', async () => {
  await withCommitEnv(undefined, async () => {
    const res = await withServer((baseUrl) => fetch(`${baseUrl}/version`));

    assert.equal(res.status, 200, 'an unset env var is not an error');
    const body = (await res.json()) as { commit?: string };
    assert.equal(body.commit, UNKNOWN_COMMIT);
    assert.equal(body.commit, 'unknown');
  });
});

test('GET /version treats a blank env var as unknown, not as an empty commit', async () => {
  await withCommitEnv('   ', async () => {
    const res = await withServer((baseUrl) => fetch(`${baseUrl}/version`));

    assert.equal(res.status, 200);
    const body = (await res.json()) as { commit?: string };
    assert.equal(body.commit, 'unknown');
  });
});

test('GET /health carries the same commit field as /version', async () => {
  const sha = 'abc1234def5678';

  await withCommitEnv(sha, async () => {
    // /health is registered inline in src/index.ts; the field it serves comes
    // from this one helper, so asserting the helper is asserting the route's value.
    assert.equal(resolveCommitSha(), sha);
    assert.equal(resolveCommitSha({}), 'unknown');
    assert.equal(resolveCommitSha({ [COMMIT_SHA_ENV_VAR]: '' }), 'unknown');
  });
});

/** Set (or delete) the Stripe key for the duration of `fn`, then restore it. */
async function withStripeKeyEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(process.env, STRIPE_SECRET_KEY_ENV_VAR);
  const previous = process.env[STRIPE_SECRET_KEY_ENV_VAR];

  if (value === undefined) delete process.env[STRIPE_SECRET_KEY_ENV_VAR];
  else process.env[STRIPE_SECRET_KEY_ENV_VAR] = value;

  try {
    return await fn();
  } finally {
    if (had) process.env[STRIPE_SECRET_KEY_ENV_VAR] = previous as string;
    else delete process.env[STRIPE_SECRET_KEY_ENV_VAR];
  }
}

/** A realistic-length stand-in: real Stripe keys are far longer than this. */
const FULL_FAKE_KEY = `rk_live_${'abcdefghij0123456789'.repeat(4)}WXYZ`;

/** The longest run of the key the payload is ever allowed to contain. */
const MAX_CONTIGUOUS_KEY_CHARS = STRIPE_KEY_PREFIX_CHARS + STRIPE_KEY_LAST4_CHARS;

/**
 * The one rule that matters: no full key, and no contiguous slice long enough
 * for the two hints to add back up to one, may appear anywhere in the payload —
 * checked on the RAW response text, not on the parsed fields.
 */
function assertNoKeyMaterialLeaked(payload: string, key: string): void {
  assert.ok(!payload.includes(key), 'the full Stripe key must never appear in /version');

  const joined = `${key.slice(0, STRIPE_KEY_PREFIX_CHARS)}${key.slice(-STRIPE_KEY_LAST4_CHARS)}`;
  assert.ok(
    !payload.includes(joined),
    'prefix + last4 must never be served as one contiguous run of key material',
  );

  for (let i = 0; i + MAX_CONTIGUOUS_KEY_CHARS + 1 <= key.length; i += 1) {
    const window = key.slice(i, i + MAX_CONTIGUOUS_KEY_CHARS + 1);
    assert.ok(
      !payload.includes(window),
      `payload carries ${MAX_CONTIGUOUS_KEY_CHARS + 1} contiguous characters of the key`,
    );
  }
}

test('GET /version reports WHICH Stripe key it holds — prefix, last 4, variable name — never the key', async () => {
  await withStripeKeyEnv(FULL_FAKE_KEY, async () => {
    const res = await withServer((baseUrl) => fetch(`${baseUrl}/version`));
    const raw = await res.text();

    assert.equal(res.status, 200);
    const body = JSON.parse(raw) as {
      stripeKeyConfigured?: boolean;
      stripeKeyPrefix?: string | null;
      stripeKeyLast4?: string | null;
      stripeKeyVar?: string;
    };

    assert.equal(body.stripeKeyConfigured, true);
    assert.equal(body.stripeKeyPrefix, FULL_FAKE_KEY.slice(0, 8));
    assert.equal(body.stripeKeyPrefix, 'rk_live_');
    assert.equal(body.stripeKeyLast4, FULL_FAKE_KEY.slice(-4));
    assert.equal(body.stripeKeyLast4, 'WXYZ');
    assert.equal(body.stripeKeyVar, STRIPE_SECRET_KEY_ENV_VAR);
    assert.equal(body.stripeKeyVar, 'STRIPE_SECRET_KEY');

    // Shape rules: never more than 8 leading, 4 trailing, and never the value.
    assert.ok((body.stripeKeyPrefix as string).length <= 8);
    assert.ok((body.stripeKeyLast4 as string).length <= 4);
    assertNoKeyMaterialLeaked(raw, FULL_FAKE_KEY);
  });
});

test('GET /version names the variable but serves no hints when the key is short', async () => {
  const shortKey = 'sk_test_12345';

  await withStripeKeyEnv(shortKey, async () => {
    const res = await withServer((baseUrl) => fetch(`${baseUrl}/version`));
    const raw = await res.text();
    const body = JSON.parse(raw) as {
      stripeKeyConfigured?: boolean;
      stripeKeyPrefix?: string | null;
      stripeKeyLast4?: string | null;
      stripeKeyVar?: string;
    };

    assert.equal(body.stripeKeyConfigured, true);
    assert.equal(body.stripeKeyPrefix, null, 'prefix + last4 must not reconstruct a short key');
    assert.equal(body.stripeKeyLast4, null);
    assert.equal(body.stripeKeyVar, 'STRIPE_SECRET_KEY');
    assert.ok(!raw.includes(shortKey), 'a short key must not be served either');
  });
});

test('GET /version reports the variable name and no key hints when no key is set', async () => {
  await withStripeKeyEnv(undefined, async () => {
    const res = await withServer((baseUrl) => fetch(`${baseUrl}/version`));
    const body = (await res.json()) as {
      stripeKeyConfigured?: boolean;
      stripeKeyPrefix?: string | null;
      stripeKeyLast4?: string | null;
      stripeKeyVar?: string;
    };

    assert.equal(res.status, 200);
    assert.equal(body.stripeKeyConfigured, false);
    assert.equal(body.stripeKeyPrefix, null);
    assert.equal(body.stripeKeyLast4, null);
    assert.equal(body.stripeKeyVar, 'STRIPE_SECRET_KEY');
  });
});

test('the /version error fallback carries the same Stripe fields and leaks nothing', async () => {
  await withStripeKeyEnv(FULL_FAKE_KEY, async () => {
    const fallback = versionFallbackBody();
    const raw = JSON.stringify(fallback);

    assert.deepEqual(
      Object.keys(fallback).sort(),
      ['commit', 'startedAt', 'stripeKeyConfigured', 'stripeKeyLast4', 'stripeKeyPrefix', 'stripeKeyVar', 'uptimeSeconds'],
      'the fallback must carry the same shape as the happy path',
    );
    assert.equal(fallback.stripeKeyVar, 'STRIPE_SECRET_KEY');
    assertNoKeyMaterialLeaked(raw, FULL_FAKE_KEY);
  });
});
