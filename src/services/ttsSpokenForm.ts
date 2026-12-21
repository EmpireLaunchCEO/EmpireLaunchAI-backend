/**
 * SPOKEN FORM FOR SITE / DOMAIN NAMES — voice only (owner, Dec 21).
 *
 * What the owner heard in render d1faaf09: the closing line is stored as
 *   "Join today- go to EmpireLaunchAI.com"
 * and the voice ran "dot" and "com" together ("EmpireLaunchAI.TOM"). The voice
 * DOES say "dot com" — it just needs room between the words.
 *
 * This helper returns the text the TTS call should SPEAK. Everything the client
 * sees keeps the real spelling: the stored/previewed script line, the client copy,
 * captions, the end card, and every QC comparison (renderQcGate / copy-gap gate)
 * compare the ORIGINAL words — never this string.
 *
 * Rules:
 *  - Find site/domain tokens: optional www., one or more labels, a common TLD.
 *  - Split camelCase and letter/digit boundaries in the name
 *    (EmpireLaunchAI -> Empire Launch AI); drop "www.".
 *  - Every dot becomes ", dot " so the voice pauses before "dot"
 *    (EmpireLaunchAI.com -> Empire Launch AI, dot com).
 *  - Everything else in the text is untouched, character for character.
 */

/** Common TLDs (case-insensitive). Longest first so "com" wins over "co". */
const COMMON_TLDS = [
  'online', 'store', 'shop', 'info', 'site', 'link', 'com', 'net', 'org',
  'app', 'xyz', 'biz', 'io', 'ai', 'co', 'us', 'uk', 'me', 'tv', 'ly',
];

const SITE_TOKEN_RE = new RegExp(
  `\\b(?:www\\.)?(?:[A-Za-z0-9][A-Za-z0-9-]*\\.)+(?:${COMMON_TLDS.join('|')})(?![A-Za-z0-9])`,
  'gi',
);

/**
 * Names whose run-together lowercase spelling has a known spoken split. The owner's
 * own brand and the client sites we have seen. Key = labels joined, lowercase.
 */
const KNOWN_SPLITS: Record<string, string> = {
  empirelaunchai: 'Empire Launch AI',
  bellavibes: 'Bella Vibes',
};

/** Split camelCase, acronym-to-word and letter/digit boundaries. */
function splitBoundaries(label: string): string {
  return label
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2');
}

/** Spoken form of one domain label (never a TLD). */
function speakLabel(label: string): string {
  const clean = label.replace(/[-_]+/g, ' ').trim();
  if (!clean) return '';
  const known = KNOWN_SPLITS[clean.replace(/\s+/g, '').toLowerCase()];
  if (known) return known;
  const split = splitBoundaries(clean);
  // Capitalize the first letter of each word; leave the rest of its casing alone.
  return split
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

/** Rewrite one matched domain token into its clearly separated spoken form. */
function speakToken(token: string): string {
  const raw = token.replace(/^www\./i, '');
  const parts = raw.split('.');
  const tld = (parts.pop() || '').toLowerCase();
  const spokenLabels = parts.map(speakLabel).filter(Boolean);
  const pieces = [...spokenLabels, tld].filter(Boolean);
  return pieces.join(', dot ');
}

/**
 * Pure: return the text to hand to the voice. A line with no domain is returned
 * unchanged, character for character.
 */
export function ttsSpokenForm(text: string): string {
  if (!text) return text;
  return text.replace(SITE_TOKEN_RE, (match) => speakToken(match));
}
