/**
 * FACELESS CAPTIONS (owner, Dec 21): in her chat she answered "Bottom" to the captions
 * question and render d1faaf09 came out with no captions at all. These tests hold the
 * three things that fix:
 *   1. her placement is read off her own turns (deterministic, no answer ⇒ no captions);
 *   2. her approved lines become short cues inside each delivered scene window, the
 *      real spelling, never the TTS spoken form, suppressed inside the end-flash window,
 *      drawn bottom-centre above TikTok's UI through the ASS + libass path;
 *   3. on the REAL delivered file (render 235, 15s 1080x1920) the burned caption text is
 *      visible in the bottom band at 1s / 7s / 11s and absent at 14.5s (end flash).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildFacelessCaptionCues,
  burnFacelessCaptions,
  captionsPlacementFromConversation,
  captionsPlacementLabel,
  deliveredFlashWindow,
  facelessCaptionStyle,
  parseCaptionsAnswer,
} from '../facelessCaptionsService.js';
import { buildAssDocument } from '../editCaptionsService.js';
import { resolveSceneVideoStarts } from '../assemblyOverlays.js';

const BRIEF =
  'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds doing that. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos. ' +
  'Start getting more done without doing and spending more! Join today- go to EmpireLaunchAI.com';

/** Her real chat (project 15fc1e8c): the assistant asks where the captions sit, she says Bottom. */
const REAL_CHAT = [
  { role: 'assistant', content: 'What niche should we dominate? Describe the vibe — backgrounds, motion graphics, overlays, text styles.' },
  { role: 'user', content: BRIEF },
  { role: 'assistant', content: 'What platform is this for (TikTok, Instagram Reels, YouTube Shorts, or Facebook), so I can lock the aspect ratio and pacing correctly?' },
  { role: 'user', content: 'TikTok' },
  { role: 'assistant', content: 'Where should the on-screen captions live for the whole clip: TOP, BOTTOM, or SPREAD DOWN the frame?' },
  { role: 'user', content: 'Bottom' },
  { role: 'assistant', content: 'Locked: TikTok, 30s, enthusiastic, captions at the bottom.' },
  { role: 'user', content: 'You pick - it\u2019s for a creation platform' },
];

const captionQuestion = (answer: string) => [
  { role: 'assistant', content: 'Where should the on-screen captions live for the whole clip: TOP, BOTTOM, or SPREAD DOWN the frame?' },
  { role: 'user', content: answer },
];

// ═══ 1. HER PLACEMENT IS READ OFF HER OWN TURNS ═════════════════════════════

test('her placement is read off her own chat answer; no answer means no captions', () => {
  assert.deepEqual(captionsPlacementFromConversation(REAL_CHAT), { placement: 'bottom', source: 'chat' });
  assert.deepEqual(captionsPlacementFromConversation(captionQuestion('Top')), { placement: 'top', source: 'chat' });
  assert.deepEqual(captionsPlacementFromConversation(captionQuestion('Spread down the frame')), { placement: 'spaced', source: 'chat' });
  assert.deepEqual(captionsPlacementFromConversation(captionQuestion('spread')), { placement: 'spaced', source: 'chat' });
  // A chat with only her answers (no question turns) still carries her answer.
  assert.deepEqual(
    captionsPlacementFromConversation([
      { role: 'user', content: BRIEF },
      { role: 'user', content: 'TikTok' },
      { role: 'user', content: 'Bottom' },
    ]),
    { placement: 'bottom', source: 'chat' },
  );
  // Her explicit NO — even though it names "bottom" for the end card — is not a placement.
  assert.equal(
    captionsPlacementFromConversation([
      { role: 'assistant', content: 'One quick lock-in: where should the on-screen text sit for the whole video—TOP, BOTTOM, or SPREAD DOWN the frame?' },
      { role: 'user', content: 'No captions, except for at the end showing EmpireLaunchAi.com at the bottom' },
    ]),
    null,
  );
  assert.equal(captionsPlacementFromConversation(captionQuestion('No captions')), null);
  // No answer at all ⇒ none (never invent one).
  assert.equal(captionsPlacementFromConversation([{ role: 'user', content: BRIEF }, { role: 'user', content: 'TikTok' }]), null);
  assert.equal(captionsPlacementFromConversation([]), null);
  assert.equal(captionsPlacementFromConversation(undefined), null);
  // A long brief that happens to contain "bottom" is not her answer.
  assert.equal(parseCaptionsAnswer('put my shop name at the bottom of the screen in the last scene please'), null);
  assert.equal(captionsPlacementLabel('bottom'), 'bottom');
  assert.equal(captionsPlacementLabel('top'), 'top');
  assert.equal(captionsPlacementLabel('spaced'), 'spread down');
});

// ═══ 2. HER LINES → CUES → ASS ══════════════════════════════════════════════

const LINES = [
  { sceneNumber: 1, text: 'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds.', startSec: 0, endSec: 6 },
  { sceneNumber: 2, text: 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos.', startSec: 6, endSec: 12 },
  { sceneNumber: 3, text: 'Join today- go to EmpireLaunchAI.com', startSec: 12, endSec: 15 },
];

test('every word of her line appears exactly once, in order, inside the scene window', () => {
  const cues = buildFacelessCaptionCues({ lines: LINES });
  const shown = cues.flatMap((c) => c.text.split(' '));
  const expected = LINES.flatMap((l) => l.text.split(' '));
  assert.deepEqual(shown, expected, 'every word shown exactly once, in order');

  for (const cue of cues) {
    const line = LINES.find((l) => l.sceneNumber === cue.sceneNumber)!;
    assert.ok(cue.start >= line.startSec - 1e-6, `cue starts inside its scene: ${JSON.stringify(cue)}`);
    assert.ok(cue.end <= line.endSec + 1e-6, `cue ends inside its scene: ${JSON.stringify(cue)}`);
    assert.ok(cue.end > cue.start, `cue has positive length: ${JSON.stringify(cue)}`);
    const words = cue.text.split(' ');
    assert.ok(words.length <= 4, `cue is short (max 4 words): ${cue.text}`);
    assert.ok(cue.text.length <= 30, `cue is short (max 30 chars): ${cue.text}`);
  }
  // One cue at a time, in order — no overlap.
  for (let i = 1; i < cues.length; i++) {
    assert.ok(cues[i].start >= cues[i - 1].end - 1e-6, `cues never overlap: ${JSON.stringify([cues[i - 1], cues[i]])}`);
  }
});

test('the end-flash window suppresses caption cues so the two never stack', () => {
  const flash = { startSec: 13.5, endSec: 15 };
  const cues = buildFacelessCaptionCues({ lines: LINES, flashWindow: flash });
  assert.ok(cues.length > 0, 'earlier cues still show');
  for (const cue of cues) {
    assert.ok(cue.end <= flash.startSec + 1e-6, `no cue is drawn inside the flash window: ${JSON.stringify(cue)}`);
  }
  // Without the flash window the last words are shown; with it they are suppressed.
  const without = buildFacelessCaptionCues({ lines: LINES });
  assert.ok(without.some((c) => c.end > flash.startSec), 'sanity: without the flash the late cue exists');
  assert.ok(cues.length < without.length, 'the flash suppresses at least one cue');
});

test('the ASS puts bottom captions in the lower band, bold white with a black outline', () => {
  const cues = buildFacelessCaptionCues({ lines: LINES });
  const style = facelessCaptionStyle('bottom');
  const ass = buildAssDocument(cues, style, 1080, 1920, { bottomMarginFraction: 0.16 });
  const styleLine = ass.split('\n').find((l) => l.startsWith('Style: Caption,'))!;
  const cols = styleLine.split(',');
  // Format: Name, Fontname, Fontsize, Primary, Secondary, Outline, Back, Bold, ..., Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
  assert.equal(cols[18], '2', 'Alignment 2 = bottom centre');
  assert.equal(Number(cols[21]), Math.round(1920 * 0.16), 'MarginV puts the words ~16% up from the bottom');
  assert.ok(Number(cols[21]) >= Math.round(1920 * 0.15) && Number(cols[21]) <= Math.round(1920 * 0.18), 'above TikTok UI (15–18%)');
  assert.equal(cols[3], '&H00FFFFFF', 'white text');
  assert.equal(cols[5], '&H00000000', 'black outline');
  assert.ok(Number(cols[2]) >= Math.round(1920 * 0.05), 'large enough for mobile');
  assert.equal(ass.split('\n').filter((l) => l.startsWith('Dialogue:')).length, cues.length, 'one Dialogue per cue');
  // Top sits at the top; spread down draws one positioned line per word.
  const topAss = buildAssDocument(cues, facelessCaptionStyle('top'), 1080, 1920);
  assert.equal(topAss.split('\n').find((l) => l.startsWith('Style: Caption,'))!.split(',')[18], '8');
  const spacedAss = buildAssDocument(cues, facelessCaptionStyle('spaced'), 1080, 1920);
  assert.ok(spacedAss.includes('\\an5\\pos(540,'), 'spaced words are placed down the frame');
});

test('captions carry the real spelling, never the TTS spoken form', () => {
  const cues = buildFacelessCaptionCues({ lines: LINES });
  const all = cues.map((c) => c.text).join(' ');
  assert.ok(all.includes('EmpireLaunchAI.com'), 'the real site spelling is shown');
  assert.equal(/Empire Launch AI|dot com|dotcom/i.test(all), false, 'never the spoken form');
  const ass = buildAssDocument(cues, facelessCaptionStyle('bottom'), 1080, 1920, { bottomMarginFraction: 0.16 });
  assert.ok(ass.includes('EmpireLaunchAI.com'));
});

// ═══ 3. ON THE REAL DELIVERED FILE (render 235) ═════════════════════════════

const RENDER_235 = '/home/team/shared/render-235/video.mp4';
const OUT_DIR = '/home/team/shared/render-235/captions-check';

/** Mean abs luma difference between two frames' caption band, and bright-pixel counts. */
function bandStats(fileA: string, fileB: string, t: number): { mad: number; brightA: number; brightB: number } {
  const band = (file: string) =>
    execFileSync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', file, '-frames:v', '1',
        '-vf', 'crop=1080:280:0:1400,format=gray', '-f', 'rawvideo', '-'],
      { maxBuffer: 64 * 1024 * 1024 },
    );
  const a = band(fileA);
  const b = band(fileB);
  let sum = 0;
  let brightA = 0;
  let brightB = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i]);
    if (a[i] >= 220) brightA++;
    if (b[i] >= 220) brightB++;
  }
  return { mad: sum / a.length, brightA, brightB };
}

test('render 235: her words are visible at the bottom at 1s / 7s / 11s and absent at 14.5s (end flash)', { timeout: 240_000 }, async () => {
  if (!existsSync(RENDER_235)) {
    // The artefact lives outside the repo; without it there is nothing to measure.
    console.log('render-235 video.mp4 not present — skipping the frame check');
    return;
  }
  // The real render's own numbers (render 235, d1faaf09): scenes 7/7/5, xfade 0.8s,
  // durationFit 17.5s → 15s (factor 0.8571), end flash 1.5s at the bottom.
  const scale = 0.8571;
  const deliveredEnd = 15;
  const starts = resolveSceneVideoStarts([7, 7, 5], 0.8).map((s) => s * scale);
  const lines = [
    {
      sceneNumber: 1,
      text: 'Are you sick and tired of paying for credits to get 1 thing done? You can spend hundreds.',
      startSec: starts[0],
      endSec: Math.min(starts[0] + 7 * scale, starts[1]),
    },
    {
      sceneNumber: 2,
      text: 'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of personal videos.',
      startSec: starts[1],
      endSec: Math.min(starts[1] + 7 * scale, starts[2]),
    },
    { sceneNumber: 3, text: 'Join today- go to EmpireLaunchAI.com', startSec: starts[2], endSec: deliveredEnd },
  ];
  const flash = deliveredFlashWindow({ flash: { durationSec: 1.5 }, deliveredEndSec: deliveredEnd, timeScale: scale });
  assert.ok(flash, 'the render has an end flash');
  const cues = buildFacelessCaptionCues({ lines, flashWindow: flash });
  assert.ok(cues.length >= 8, `her three lines produce short cues (got ${cues.length})`);
  for (const cue of cues) assert.ok(cue.end <= flash!.startSec + 1e-6, 'no cue inside the flash window');

  const dir = mkdtempSync(join(tmpdir(), 'ela-faceless-captions-'));
  const out = join(dir, 'video-captioned.mp4');
  const burn = await burnFacelessCaptions(RENDER_235, cues, 'bottom', out);
  assert.equal(burn.success, true, `burn failed: ${burn.error || burn.reason}`);
  assert.equal(burn.cues.length, cues.length);
  assert.ok(Math.abs(Number(burn.facts?.durationDriftSeconds ?? 0)) <= 0.15, 'the burn does not move the length');

  mkdirSync(OUT_DIR, { recursive: true });
  for (const t of [1, 7, 11, 14.5]) {
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', out,
      '-frames:v', '1', '-q:v', '2', join(OUT_DIR, `frame-${t}s.jpg`),
    ]);
  }

  // A caption is drawn in the band (y 1400..1680) at 1s, 7s and 11s: bright white
  // glyphs appear where the delivered file had almost none.
  for (const t of [1, 7, 11]) {
    const s = bandStats(RENDER_235, out, t);
    assert.ok(s.brightB - s.brightA > 5000, `t=${t}s: caption glyphs must appear in the bottom band (bright ${s.brightA} → ${s.brightB})`);
    assert.ok(s.mad > 8, `t=${t}s: the band must change where the caption is drawn (mad ${s.mad.toFixed(2)})`);
  }
  // 14.5s is inside the end-flash window: the caption band is untouched — the flash
  // bar and the caption never stack.
  const flashBand = bandStats(RENDER_235, out, 14.5);
  assert.ok(flashBand.mad < 3, `t=14.5s: no caption drawn during the end flash (mad ${flashBand.mad.toFixed(2)})`);
  assert.ok(flashBand.brightB - flashBand.brightA < 500, `t=14.5s: no bright caption glyphs during the end flash (${flashBand.brightA} → ${flashBand.brightB})`);
});
