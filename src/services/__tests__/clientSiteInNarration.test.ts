import { test } from 'node:test';
import assert from 'node:assert';
import {
  extractClientIdentity,
  extractEndFlash,
  extractRequestedVisuals,
  buildBriefOverlaySpec,
} from '../requestedVisuals.js';
import {
  sanitizeComponentSpliceFromNarration,
  sanitizePlanComponentSplices,
} from '../plannerFidelity.js';
import { normalizeAssemblyOverlays } from '../assemblyOverlays.js';

/**
 * OWNER (Dec 11): "when a client specifies 'go to <their site>', the video must
 * SAY it and their business name must flash on screen."
 *
 * Two deterministic defects, no paid calls:
 *   1. the defect-2 splice pass stripped her own CTA out of narration, because
 *      "Go to Empirelaunchai.com." is also one of her relayed components;
 *   2. "go to <domain>" only produced an end flash if she ALSO said the word
 *      "flash" — so her real brief produced no flash at all.
 *
 * Fixture: prod video_projects ddbb8c27 (owner's 15s Faceless, Dec 5). Her user
 * turn ended "Joint today- go to EmpireLaunchAI.com"; the stored plan came back
 * with scene 3 saying only "Joint today." and metadata.requestedVisuals {} —
 * no end flash, because she never typed "flash".
 */

// Her relayed components / F4 selling points, verbatim from the stored project.
const FIXTURE_COMPONENTS = [
  'IAre you sick and tired of paying for.',
  'Go to Empirelaunchai.com.',
  'IAre you sick and tired of paying for credits to get 1 thing done?',
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos.',
];
const FIXTURE_USER_TURN =
  'IAre you sick and tired of paying for credits to get 1 thing done? Spending hundreds to accomplish tasks. ' +
  'EmpireLaunchAi gives you 60 faceless videos a month, plus unlimited edits of your own videos. ' +
  'Joint today- go to EmpireLaunchAI.com';
const FIXTURE_BRIEF = `${FIXTURE_COMPONENTS.join(' ')} ${FIXTURE_USER_TURN}`;

const IDENTITY = extractClientIdentity(FIXTURE_BRIEF);

// ─── 1. THE CLIENT'S OWN DOMAIN SURVIVES THE SPLICE PASS ─────────────────────

test('1. defect-2 splice pass NEVER strips the client\'s own domain out of narration', () => {
  // The CTA sits mid-sentence, where the pass has a complete clause to keep and
  // so really does remove the component phrase (this is the pre-fix behaviour).
  const narration = 'You get 60 faceless videos a month — go to EmpireLaunchAI.com and start saving time.';
  const phrases = ['Go to Empirelaunchai.com.', ...FIXTURE_COMPONENTS];

  const before = sanitizeComponentSpliceFromNarration(narration, { phrases });
  assert.ok(
    !/empirelaunchai\.com/i.test(before.text),
    `DISCRIMINATOR: without the guard the pass strips her own site ("${before.text}") — the defect this test pins`,
  );

  const after = sanitizeComponentSpliceFromNarration(narration, { phrases, mustKeep: IDENTITY });
  assert.match(after.text, /empirelaunchai\.com/i, 'her own domain must still be SPOKEN after the pass');
  assert.equal(after.text, narration, 'a line that carries her site is returned whole');
  assert.ok(
    !after.removed.some((r) => /empirelaunchai/i.test(r)),
    'her CTA is never reported as a removed fragment',
  );
});

test('2. the stored fixture line keeps her CTA (ddbb8c27, scene 3)', () => {
  const narration = 'Joint today- go to EmpireLaunchAI.com';
  const res = sanitizeComponentSpliceFromNarration(narration, {
    phrases: FIXTURE_COMPONENTS,
    mustKeep: IDENTITY,
  });
  assert.match(res.text, /EmpireLaunchAI\.com/i, 'scene 3 must still say where to go');
  assert.equal(res.text, narration);
});

test('3. CONTROL — a fragment that is NOT the client\'s identity is still stripped', () => {
  // The defect-2 case this pass exists for (owner Oct 30, project 399ef884).
  const glued = 'And it clicks — the EmpireLaunch Ai Your go-to content creation platform.';
  const res = sanitizeComponentSpliceFromNarration(glued, {
    phrases: ['EmpireLaunch Ai Your go-to content creation platform', ...FIXTURE_COMPONENTS],
    mustKeep: IDENTITY,
  });
  assert.equal(res.text, 'And it clicks.', 'a non-client fragment is still tidied away');
  assert.ok(!res.identityKept, 'the guard does not fire on a line with no client identity in it');
});

test('4. CONTROL — the guard is precise: an unrelated fragment in the SAME line still goes', () => {
  const line = 'Spending hundreds to accomplish tasks. Go to EmpireLaunchAI.com.';
  const res = sanitizeComponentSpliceFromNarration(line, {
    phrases: ['Spending hundreds to accomplish tasks', 'Go to Empirelaunchai.com.'],
    mustKeep: IDENTITY,
  });
  assert.ok(!/spending hundreds/i.test(res.text), 'the non-client fragment is still stripped');
  assert.match(res.text, /empirelaunchai\.com/i, "the client's own site stays");
});

test('5. plan-level pass never empties the CTA scene', () => {
  const plan = [
    { sceneNumber: 1, narration: 'Are you sick and tired of paying for credits to get 1 thing done?' },
    { sceneNumber: 2, narration: 'You get 60 faceless videos a month — go to EmpireLaunchAI.com and start saving time.' },
    { sceneNumber: 3, narration: 'Joint today- go to EmpireLaunchAI.com' },
  ];
  const out = sanitizePlanComponentSplices(plan, {
    phrases: FIXTURE_COMPONENTS,
    mustKeep: IDENTITY,
  });
  assert.ok(
    [1, 2].every((i) => /empirelaunchai\.com/i.test(String(out.script[i]!.narration))),
    'every scene that said the site still says it',
  );
  assert.ok(out.script[1]!.narration === plan[1]!.narration, 'scene 2 untouched');
  assert.ok(out.script[2]!.narration === plan[2]!.narration, 'scene 3 untouched');
});

// ─── 2. "go to <domain>" PRODUCES THE END FLASH ──────────────────────────────

test('6. a brief that says "go to <their site>" produces the end flash (no "flash" word needed)', () => {
  assert.ok(!/flash/i.test(FIXTURE_BRIEF), 'fixture guard: her brief never says "flash" — that is the defect');
  const v = extractRequestedVisuals(FIXTURE_BRIEF);
  assert.ok(v.endFlash, 'expected an end flash from her CTA alone');
  assert.equal(v.endFlash!.text, 'EmpireLaunchAI.com', 'the flash carries HER domain');
});

test('7. the flash reaches the assembly spec, bottom-positioned, on the end of the video', () => {
  const v = extractRequestedVisuals(FIXTURE_BRIEF);
  const spec = buildBriefOverlaySpec(v, 3);
  assert.ok(spec?.flash, 'derived overlay spec must carry the flash');
  assert.equal(spec!.flash!.text, 'EmpireLaunchAI.com');
  const normalized = normalizeAssemblyOverlays(spec, 3);
  assert.ok(normalized?.flash, 'the normalizer keeps the flash');
  assert.equal(normalized!.flash!.text, 'EmpireLaunchAI.com');
  assert.equal(normalized!.flash!.position, 'bottom', 'owner Oct 26: the domain flashes at the BOTTOM');
  assert.ok(Number(normalized!.flash!.durationSec) > 0, 'the flash has a window at the end of the video');
});

test('8. CTA forms: visit / check out / head to; a CTA with no domain invents nothing', () => {
  assert.equal(extractEndFlash('Visit bloomandco.com to shop the new line.')?.text, 'bloomandco.com');
  assert.equal(extractEndFlash('Check out glowcandles.co today!')?.text, 'glowcandles.co');
  assert.equal(extractEndFlash('Head to our site empirelaunchai.com')?.text, 'empirelaunchai.com');
  assert.equal(extractEndFlash('Go to the store and grab one.'), undefined, 'no domain → no flash (never invents)');
  assert.equal(extractEndFlash('You get 60 videos a month.'), undefined, 'no CTA, no domain → no flash');
});

test('9. the flash-word path is unchanged (regression)', () => {
  const v = extractRequestedVisuals('Make EmpireLaunchAi.com flash at the very end.');
  assert.equal(v.endFlash?.text, 'EmpireLaunchAi.com');
  // An earlier USER turn still unions in (existing relay contract).
  const unioned = extractRequestedVisuals(
    'A faceless promo for a candle business. flash empirelaunchai.com at the end',
  );
  assert.equal(unioned.endFlash?.text, 'empirelaunchai.com');
});

test('10. client identity is her domain AND the business name inside it', () => {
  assert.deepEqual(extractClientIdentity('Joint today- go to EmpireLaunchAI.com'), [
    'EmpireLaunchAI.com',
    'EmpireLaunchAI',
  ]);
  assert.deepEqual(extractClientIdentity('nothing to see here'), [], 'no domain → no identity');
  assert.deepEqual(extractClientIdentity('see www.bloomandco.com'), ['bloomandco.com', 'bloomandco']);
});
