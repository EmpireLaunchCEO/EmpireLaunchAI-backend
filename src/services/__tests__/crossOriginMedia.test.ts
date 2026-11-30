/**
 * THE MEDIA THE SITE PLAYS IS LOADABLE CROSS-ORIGIN (owner, 30 Nov).
 *
 * The defect: helmet's default `Cross-Origin-Resource-Policy: same-origin` was on
 * every response, and the Studio (www.empirelaunchai.com) loads
 * `/api/voices/:voice/sample` from the Railway API — a different origin — as a
 * no-cors media load. Chrome refuses that combination, so every card in her
 * picker said "the sound could not be fetched" while curl saw `200 audio/mpeg`.
 *
 * What this asserts, on REAL responses from a REAL Express app:
 *   1. the voice sample answers `cross-origin-resource-policy: cross-origin`
 *      (and is still audio/mpeg, and still carries CORS);
 *   2. a refused (400 JSON) response carries the same header — the header is
 *      decided once for the whole app, not per route;
 *   3. the static media trees the site also loads (`/renders`, `/assets`) carry
 *      it too;
 *   4. the app really mounts this one middleware: `index.ts` has no second,
 *      inline helmet configuration that could put `same-origin` back.
 *
 * Everything here is $0: the audio provider is a stubbed `fetch`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CROSS_ORIGIN_RESOURCE_POLICY, securityHeaders } from '../../middleware/securityHeaders.js';
import voiceRoutes from '../../routes/voiceRoutes.js';
import { __clearVoiceSampleCache } from '../voiceSampleService.js';
import { __resetPaidCallAttempts, __resetPaidFailures } from '../paidCallGate.js';

const FAKE_MP3 = Buffer.from('ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000-fake-mp3-payload', 'binary');

/** Mount the SAME middleware order index.ts uses: headers, then CORS, then routes. */
async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corp-media-'));
  fs.writeFileSync(path.join(mediaDir, 'clip.mp4'), Buffer.from([0, 0, 0, 0x18]));
  fs.writeFileSync(path.join(mediaDir, 'still.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const app = express();
  app.use(securityHeaders);
  app.use(cors());
  app.use('/renders', express.static(mediaDir));
  app.use('/assets', express.static(mediaDir));
  app.use('/api/voices', voiceRoutes);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(mediaDir, { recursive: true, force: true });
  }
}

/** The provider is a stub; anything not addressed to OpenAI goes to the real fetch. */
async function withStubbedAudioProvider<T>(fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url.includes('api.openai.com')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { audio: { data: FAKE_MP3.toString('base64') } } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

function withFreshCacheDir(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corp-sample-cache-'));
  const previous = process.env.VOICE_SAMPLE_CACHE_DIR;
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.VOICE_SAMPLE_CACHE_DIR = dir;
  process.env.OPENAI_API_KEY = 'test-key-not-a-real-credential';
  __clearVoiceSampleCache();
  __resetPaidCallAttempts();
  __resetPaidFailures();
  return () => {
    if (previous === undefined) delete process.env.VOICE_SAMPLE_CACHE_DIR;
    else process.env.VOICE_SAMPLE_CACHE_DIR = previous;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    __clearVoiceSampleCache();
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

// ── 1. the sample she clicks ────────────────────────────────────────────────
test('the voice sample is loadable cross-origin and still audio/mpeg', async () => {
  const restore = withFreshCacheDir();
  try {
    await withStubbedAudioProvider(async () => {
      await withServer(async (base) => {
        const r = await fetch(`${base}/api/voices/sage/sample?tone=auto`);
        assert.equal(r.status, 200);
        assert.match(String(r.headers.get('content-type')), /^audio\/mpeg/);
        // The one header that decides whether her browser may play it at all.
        assert.equal(
          r.headers.get('cross-origin-resource-policy'),
          CROSS_ORIGIN_RESOURCE_POLICY,
          'a sample with CORP same-origin is refused by every browser on the site',
        );
        // The bytes are unchanged by any of this.
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), FAKE_MP3);
      });
    });
  } finally {
    restore();
  }
});

// ── 2. the header is app-wide, not per route ────────────────────────────────
test('a refused request carries the same policy — the header is decided once', async () => {
  const restore = withFreshCacheDir();
  try {
    await withStubbedAudioProvider(async () => {
      await withServer(async (base) => {
        const r = await fetch(`${base}/api/voices/not-a-voice/sample?tone=auto`);
        assert.equal(r.status, 400);
        assert.equal(r.headers.get('cross-origin-resource-policy'), CROSS_ORIGIN_RESOURCE_POLICY);
      });
    });
  } finally {
    restore();
  }
});

// ── 3. the stills and finished videos the site also loads ───────────────────
test('static video and image responses are loadable cross-origin too', async () => {
  await withServer(async (base) => {
    for (const [route, mime] of [
      ['/renders/clip.mp4', /^video\/mp4/],
      ['/assets/still.png', /^image\/png/],
    ] as const) {
      const r = await fetch(`${base}${route}`);
      assert.equal(r.status, 200, `${route} must answer`);
      assert.match(String(r.headers.get('content-type')), mime);
      assert.equal(
        r.headers.get('cross-origin-resource-policy'),
        CROSS_ORIGIN_RESOURCE_POLICY,
        `${route} would be unloadable in her browser with same-origin`,
      );
    }
  });
});

// ── 4. the running app mounts this middleware and no other helmet config ────
test('index.ts mounts the shared security headers and configures helmet nowhere else', () => {
  const indexSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'index.ts'),
    'utf8',
  );
  assert.match(indexSource, /app\.use\(securityHeaders\)/, 'the app must mount the shared middleware');
  // A second, inline helmet(...) call is how `same-origin` would come back.
  assert.doesNotMatch(indexSource, /helmet\s*\(/, 'helmet must only be configured in middleware/securityHeaders.ts');
});
