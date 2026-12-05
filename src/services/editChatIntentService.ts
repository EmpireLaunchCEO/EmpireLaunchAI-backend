import {
  CAPTION_COLOURS,
  CAPTION_FONTS,
  CAPTION_FONT_KEYS,
  CAPTION_PLACEMENTS,
  CAPTION_SIZES,
  type CaptionColourKey,
  type CaptionFontKey,
  type CaptionPlacementKey,
  type CaptionSizeKey,
} from './editCaptionsService.js';
import {
  AIR_KEPT_PAUSE_THRESHOLDS,
  type AirKeptKey,
  type EditCutRequest,
} from './editCutService.js';

/**
 * THE EDIT BOX'S WORDS CHANGE THE OUTPUT (owner, Dec 1: *"the business is about
 * editing too"*; plan rule (1): anything the client agrees to in chat must
 * change the output).
 *
 * The client types a sentence in the Edit chat. Until now the frontend sent it
 * and the backend dropped it, so *"cut the ums and put the words at the top in
 * yellow"* produced exactly the default. That is a lie in the product.
 *
 * What a sentence is allowed to do, and all it is allowed to do: choose among
 * the picks the card ALREADY offers. One GPT call, a strict JSON schema of only
 * those fields, every value validated against the same allowlists the card's
 * own values go through. No free text ever reaches libass, ffmpeg or a file
 * path — a sentence selects a ROW from a table, exactly like a card tap does.
 *
 * Three rules the merge keeps:
 *   1. An explicit pick on the card outranks the sentence, and the card says
 *      which one was used and why.
 *   2. What the sentence asks for that this pipeline cannot do becomes ONE plain
 *      question in her chat — and nothing runs, so nothing is spent.
 *   3. The card says what her sentence changed, in her words; if it changed
 *      nothing, the card says that plainly.
 *
 * Money never enters this file: the model is never told about price, quota or
 * credits, and nothing here says a client-facing word about them.
 */

// ─── What the sentence may choose ───────────────────────────────────────────

export interface EditIntentPicks {
  captionsEnabled?: boolean;
  placement?: CaptionPlacementKey;
  font?: CaptionFontKey;
  colour?: CaptionColourKey;
  size?: CaptionSizeKey;
  air?: AirKeptKey;
}

export interface EditIntent {
  /** Resolved KEYS only — a value not on an allowlist can never appear here. */
  picks: EditIntentPicks;
  /** What the sentence asked for, in her words, one short phrase per pick. */
  asked: string[];
  /** Things the sentence asked for that this pipeline does not do. */
  unsupported: string[];
  /** One plain question when we cannot act on the sentence; null otherwise. */
  question: string | null;
  /** True when the sentence was understood as at least one pick. */
  understood: boolean;
  /** Values the model returned that are not on an allowlist (logged, never used). */
  rejected: string[];
}

/** One turn for the client's chat — the same shape a failed edit already uses. */
export interface EditIntentChatTurn {
  role: 'assistant';
  content: string;
  options?: string[];
}

// ─── The card's own picks, and what counts as an explicit one ───────────────

/**
 * The values the card holds when the client has touched nothing. They are the
 * CARD's defaults, not the renderer's: the card's placement default is `spaced`
 * because that is the owner's own pick.
 */
export const CARD_DEFAULTS = {
  captionsEnabled: true,
  placement: 'spaced' as CaptionPlacementKey,
  font: 'clean' as CaptionFontKey,
  colour: 'white' as CaptionColourKey,
  size: 'medium' as CaptionSizeKey,
  air: 'default' as AirKeptKey,
};

export interface CardEditPicks {
  captionsEnabled?: boolean;
  placement?: string;
  font?: string;
  colour?: string;
  size?: string;
  air?: string;
  /**
   * The fields the client actually TOUCHED on the card. When the client sends
   * this list we believe it; when it does not (an older page), a card value that
   * equals the card's default is treated as "nobody picked this" — and the log
   * says which rule was used, so no choice is ever made by position.
   */
  explicit?: string[];
}

export type EditField = 'captions' | 'placement' | 'font' | 'colour' | 'size' | 'air';

export interface MergedEditPicks {
  /** Only fields something actually chose; anything absent falls to the defaults. */
  captionStyle: { font?: string; colour?: string; size?: string };
  captionPlacement?: string;
  captionsEnabled?: boolean;
  airKept?: AirKeptKey;
  /** Which source set each field, so the log and the card can say why. */
  won: Array<{ field: EditField; source: 'card' | 'sentence'; value: string }>;
  /** A card pick the sentence contradicted — the card's pick is what ran. */
  overridden: Array<{ field: EditField; cardValue: string; sentenceValue: string }>;
  /** What her sentence changed, in her words. Null when no sentence was sent. */
  cardLine: string | null;
  /** True when she answered OUR OWN question with a yes — the run went ahead. */
  agreed?: boolean;
  /** What she asked for that this run leaves out, in her words (agreed runs only). */
  notDone?: string[];
}

// ─── Words for the card ─────────────────────────────────────────────────────

const PLACEMENT_WORDS: Record<string, string> = {
  top: 'the words along the top',
  bottom: 'the words along the bottom',
  spaced: 'the words spread down the frame',
};

/** One pick, as the client reads it. */
export function describePick(field: EditField, value: string): string {
  switch (field) {
    case 'captions':
      return value === 'false' || value === 'off' ? 'no captions' : 'captions on';
    case 'placement':
      return PLACEMENT_WORDS[value] || `the words ${value}`;
    case 'colour':
      return `${CAPTION_COLOURS[value as CaptionColourKey]?.label.toLowerCase() || value} words`;
    case 'size':
      return `${CAPTION_SIZES[value as CaptionSizeKey]?.label.toLowerCase() || value} words`;
    case 'font':
      return `the ${(CAPTION_FONTS[value as CaptionFontKey]?.label || value).toLowerCase()} face`;
    case 'air':
      if (value === 'keep') return 'your pauses kept';
      if (value === 'tighter') return 'a tighter cut';
      return 'the normal pauses';
  }
}

function listWords(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// ─── What we cannot do, in plain words ──────────────────────────────────────

/**
 * The things a client is most likely to ask for that this pipeline does NOT do.
 * Each one gets a plain sentence naming the alternative — never a bare "no".
 * Anything unrecognised still gets a question; the sentence is honest either way.
 */
const CANNOT_DO_WORDS: Array<{ match: RegExp; words: string }> = [
  {
    // "but only after the first three seconds", "start at 0:12", "5s in".
    match: /only after|after the first|first \d+ seconds|start(?:s|ing)? (?:at|from) \d|\b\d+\s*(?:seconds?|secs?|s)\s*(?:in|onwards|on)\b|partway|part-way|halfway|mid-?clip|sections?|parts? of the clip/i,
    words: "I can't start the words partway in — they sit the same way for the whole clip.",
  },
  {
    match: /music|soundtrack|song|audio track|background track|beat\b|sfx|sound effect/i,
    words: "I can't add music or a soundtrack — you pick that in the app you post from.",
  },
  {
    match: /stock|b-?roll|footage library|other clips/i,
    words: "I can't drop in stock clips — this cuts and captions the video you upload.",
  },
  {
    match: /by hand|manually|timeline|frame by frame|scrub|trim it myself/i,
    words: "I can't hand-edit it frame by frame — the cut is automatic.",
  },
  {
    match: /change what (i|you) said|dub|re-?record|voice ?over|replace the words/i,
    words: "I can't change what you said — the words stay as you spoke them.",
  },
  {
    match: /filter|colou?r grade|colourgrade|lut\b|cinematic look|vignette/i,
    words: "I can't colour-grade the picture — it stays as you shot it.",
  },
  {
    match: /transition|zoom|effect|animation|sticker|emoji|logo|watermark/i,
    words: "I can't add effects, stickers or logos to it.",
  },
];

function cannotDoWords(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    const hit = CANNOT_DO_WORDS.find((c) => c.match.test(item));
    out.push(hit ? hit.words : `I can't ${item.replace(/^to\s+/i, '').slice(0, 60)}.`);
  }
  return out;
}

/** The question she gets when the sentence asks for something we cannot render. */
export function questionForUnsupported(unsupported: string[], picks: EditIntentPicks): string {
  const can = ['cut the ums and the dead air'];
  const askedWords = Object.entries(picks).map(([field, value]) =>
    describePick(field as EditField, String(value)),
  );
  if (askedWords.length) can.push(`set ${listWords(askedWords)}`);
  const cannot = cannotDoWords(unsupported);
  return `I can ${listWords(can)}, but ${listWords(cannot)} Want me to run it like that?`;
}

/** The question she gets when the sentence asked for nothing we could act on. */
export const NOT_UNDERSTOOD_QUESTION =
  "I couldn't tell from that what you'd like changed. I can cut the ums and the dead air, put the words along the top, along the bottom or spread down the frame, change their font, colour and size, and keep or trim your pauses — which of those do you want? Nothing has been used up.";

export const NOT_UNDERSTOOD_OPTIONS = [
  'Just run the default cut',
  'Put the words along the top',
  'No captions',
];

// ─── Her answer to OUR OWN question ─────────────────────────────────────────

/**
 * THE CONSULTANT MUST NOT ASK THE SAME QUESTION TWICE (owner, Dec 2, reproduced
 * live: sentence → "want me to run it like that?" → yes → Generate → the same
 * question again, and the edit never ran).
 *
 * The client's turns travel to this file joined into one string, so the answer
 * to our question sits at the END of her words: *"…only after the first three
 * seconds Yes, run it like that"*. When that tail is one of the answers WE
 * offered, the run proceeds with the picks her words did give — the question
 * has been answered, and asking it again is a loop, not a question.
 *
 * Only the exact answers we offer count, longest first, and only as whole words
 * at the end of what she said — a request that merely contains "yes" is not an
 * answer to anything.
 */
export const AGREEMENT_ANSWERS = [
  'yes, run it like that',
  'yes run it like that',
  'yes, please run it like that',
  'run it like that',
  'just run the default cut',
  'yes, please',
  'yes please',
  'go ahead',
  'please do',
  'do it',
  'sounds good',
  'that works',
  'yes',
  'yeah',
  'yep',
  'yup',
  'sure',
  'okay',
  'ok',
];

export interface AnswerSplit {
  /** What she asked for, with the answer to our question taken off the end. */
  request: string;
  /** True when her words END with a yes to the question we asked. */
  agreed: boolean;
}

export function splitAnswerToConsultant(text: string): AnswerSplit {
  const original = String(text || '').trim();
  if (!original) return { request: '', agreed: false };

  const trimmedEnd = original.replace(/[\s.!…]+$/, '');
  const lower = trimmedEnd.toLowerCase();

  for (const phrase of AGREEMENT_ANSWERS) {
    if (!lower.endsWith(phrase)) continue;
    const cut = trimmedEnd.length - phrase.length;
    // It must be a word of its own — "yes" inside "yesterday" is not an answer.
    if (cut > 0 && /[a-z0-9]/i.test(trimmedEnd[cut - 1])) continue;
    const request = trimmedEnd.slice(0, cut).replace(/[\s,;:.!–—-]+$/, '').trim();
    return { request, agreed: true };
  }

  return { request: original, agreed: false };
}

/** The card's line for a run she said yes to: what ran, and what it left out. */
export function agreedCardLine(
  won: MergedEditPicks['won'],
  overridden: MergedEditPicks['overridden'],
  notDone: string[],
): string {
  const chosen = won.filter((w) => w.source === 'sentence');
  const parts: string[] = ['You said yes, so I ran it.'];
  parts.push(
    chosen.length
      ? `That means ${listWords(chosen.map((c) => describePick(c.field, c.value)))} — done.`
      : 'It ran exactly as the card says.',
  );
  const cannot = notDone.length ? cannotDoWords(notDone) : [];
  if (cannot.length) parts.push(listWords(cannot));
  if (overridden.length) {
    parts.push(
      `You'd also picked ${listWords(overridden.map((o) => describePick(o.field, o.cardValue)))} on the card, so that is what I used.`,
    );
  }
  return parts.join(' ');
}

// ─── Reading the model's answer ─────────────────────────────────────────────

const NONE = 'none';

function matchKey<T extends string>(
  value: unknown,
  table: Record<string, { key: T; label?: string; family?: string }>,
): T | null {
  if (typeof value !== 'string') return null;
  const needle = value.trim().toLowerCase();
  if (!needle || needle === NONE) return null;
  for (const row of Object.values(table)) {
    if (needle === row.key) return row.key;
    if (row.label && needle === row.label.toLowerCase()) return row.key;
    if (row.family && needle === row.family.toLowerCase()) return row.key;
  }
  return null;
}

/** The raw shape the model is allowed to return. Nothing else is read. */
interface ModelAnswer {
  captions?: string;
  placement?: string;
  font?: string;
  colour?: string;
  size?: string;
  air?: string;
  asked?: string[];
  cannotDo?: string[];
}

/**
 * Turn the model's answer into KEYS. Every value goes through the same tables
 * the card's values go through; anything that is not a row is dropped and named
 * in `rejected`, so the log never shows a silent fallback.
 */
export function normaliseModelAnswer(raw: ModelAnswer): {
  picks: EditIntentPicks;
  asked: string[];
  unsupported: string[];
  rejected: string[];
} {
  const picks: EditIntentPicks = {};
  const rejected: string[] = [];

  const captions = String(raw.captions ?? NONE).toLowerCase();
  if (captions === 'on' || captions === 'off') picks.captionsEnabled = captions === 'on';
  else if (captions !== NONE) rejected.push(`captions:${captions.slice(0, 20)}`);

  const placement = raw.placement;
  if (placement !== undefined && String(placement).toLowerCase() !== NONE) {
    const key = matchKey<CaptionPlacementKey>(placement, CAPTION_PLACEMENTS);
    if (key) picks.placement = key;
    else rejected.push(`placement:${String(placement).slice(0, 40)}`);
  }

  const font = raw.font;
  if (font !== undefined && String(font).toLowerCase() !== NONE) {
    const key = matchKey<CaptionFontKey>(font, CAPTION_FONTS);
    if (key) picks.font = key;
    else rejected.push(`font:${String(font).slice(0, 40)}`);
  }

  const colour = raw.colour;
  if (colour !== undefined && String(colour).toLowerCase() !== NONE) {
    const key = matchKey<CaptionColourKey>(colour, CAPTION_COLOURS);
    if (key) picks.colour = key;
    else rejected.push(`colour:${String(colour).slice(0, 40)}`);
  }

  const size = raw.size;
  if (size !== undefined && String(size).toLowerCase() !== NONE) {
    const key = matchKey<CaptionSizeKey>(size, CAPTION_SIZES);
    if (key) picks.size = key;
    else rejected.push(`size:${String(size).slice(0, 40)}`);
  }

  const air = String(raw.air ?? NONE).toLowerCase();
  if (air === 'keep' || air === 'default' || air === 'tighter') picks.air = air;
  else if (air !== NONE) rejected.push(`air:${air.slice(0, 20)}`);

  const asked = Array.isArray(raw.asked)
    ? raw.asked.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim().slice(0, 80)).slice(0, 6)
    : [];
  const unsupported = Array.isArray(raw.cannotDo)
    ? raw.cannotDo.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim().slice(0, 80)).slice(0, 6)
    : [];

  return { picks, asked, unsupported, rejected };
}

// ─── The one GPT call ───────────────────────────────────────────────────────

export interface EditIntentDeps {
  /** Returns the model's raw JSON text. Swapped in the suite — no paid calls. */
  ask: (systemPrompt: string, userPrompt: string) => Promise<string>;
}

const MODEL = 'gpt-5.2';

function allowlistLines(): string {
  const fonts = Object.values(CAPTION_FONTS)
    .map((f) => `"${f.key}" (${f.label})`)
    .join(', ');
  return [
    `- captions: "on", "off" or "${NONE}" — whether the words are burnt into the picture`,
    `- placement: "top", "bottom", "spaced" or "${NONE}" — where the caption words sit`,
    `- font: ${fonts} or "${NONE}"`,
    `- colour: ${Object.values(CAPTION_COLOURS).map((c) => `"${c.key}" (${c.label})`).join(', ')} or "${NONE}"`,
    `- size: ${Object.values(CAPTION_SIZES).map((s) => `"${s.key}" (${s.label})`).join(', ')} or "${NONE}"`,
    `- air: "keep", "default", "tighter" or "${NONE}" — how much silence survives the cut. "keep" leaves pauses up to ${AIR_KEPT_PAUSE_THRESHOLDS.keep}s alone, "default" trims anything longer than ${AIR_KEPT_PAUSE_THRESHOLDS.default}s, "tighter" trims anything longer than ${AIR_KEPT_PAUSE_THRESHOLDS.tighter}s.`,
  ].join('\n');
}

export function buildIntentSystemPrompt(): string {
  return [
    'You read ONE sentence a client typed in a video editor and turn it into choices from a fixed list.',
    'You never edit video yourself and you never invent an option.',
    '',
    'The only fields you may return, and their only legal values:',
    allowlistLines(),
    '',
    'Rules:',
    `- "${NONE}" means the sentence did not ask for that field. Most sentences ask for one or two things; return "${NONE}" for the rest. Never fill a field in to be helpful.`,
    '- "asked" lists, for each field you DID set, the client\'s own words for it, short — e.g. "the words at the top", "yellow", "bigger words".',
    '- "cannotDo" lists anything the sentence asks for that is NOT on the list above — music, stock clips, hand editing, changing what was said, filters, effects — one short phrase each. Never put caption, cut or pause requests in there.',
    '- Cutting filler words ("ums"), dead air and false starts ALWAYS happens. If the sentence asks for it, set nothing for it (only "air" if they said how tight) and put nothing in "cannotDo".',
    '- If the sentence asks for nothing on the list, return "none" for every field and empty "asked" and "cannotDo".',
    '- Never mention price, cost, plan, quota, credits or money.',
    'Return only the JSON object.',
  ].join('\n');
}

export function buildIntentUserPrompt(sentence: string, card: CardEditPicks): string {
  return [
    `The client typed: ${JSON.stringify(sentence.slice(0, 600))}`,
    '',
    `For context only, the card currently reads: placement ${card.placement ?? CARD_DEFAULTS.placement}, font ${card.font ?? CARD_DEFAULTS.font}, colour ${card.colour ?? CARD_DEFAULTS.colour}, size ${card.size ?? CARD_DEFAULTS.size}, captions ${card.captionsEnabled === false ? 'off' : 'on'}.`,
    'Do NOT report the card back to me. Only report what the SENTENCE asks for.',
  ].join('\n');
}

/** Strict JSON schema — only the fields above, nothing free-form. */
export function intentJsonSchema(): any {
  return {
    type: 'json_schema',
    json_schema: {
      name: 'edit_picks',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['captions', 'placement', 'font', 'colour', 'size', 'air', 'asked', 'cannotDo'],
        properties: {
          captions: { type: 'string', enum: ['on', 'off', NONE] },
          placement: { type: 'string', enum: [...Object.keys(CAPTION_PLACEMENTS), NONE] },
          font: { type: 'string', enum: [...CAPTION_FONT_KEYS, NONE] },
          colour: { type: 'string', enum: [...Object.keys(CAPTION_COLOURS), NONE] },
          size: { type: 'string', enum: [...Object.keys(CAPTION_SIZES), NONE] },
          air: { type: 'string', enum: ['keep', 'default', 'tighter', NONE] },
          asked: { type: 'array', items: { type: 'string' } },
          cannotDo: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  };
}

/**
 * The production call. Strict schema first; if the endpoint refuses the schema
 * the same call is repeated without it and the answer is still validated value
 * by value — a refused schema must never turn into a silent default.
 */
async function askModel(systemPrompt: string, userPrompt: string): Promise<string> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set — cannot read the sentence');
  const body = (withSchema: boolean) =>
    JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      ...(withSchema ? { response_format: intentJsonSchema() } : {}),
    });

  const send = async (withSchema: boolean) =>
    fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: body(withSchema),
      signal: AbortSignal.timeout(45_000),
    });

  let response = await send(true);
  if (!response.ok && (response.status === 400 || response.status === 404)) {
    const first = await response.text().catch(() => '');
    console.warn(`[EditIntent] schema call refused (${response.status}) — retrying without it: ${first.slice(0, 200)}`);
    response = await send(false);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`model ${response.status}: ${text.slice(0, 300)}`);
  }
  const data: any = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('model returned no content');
  return String(content);
}

/** Parse the model's JSON — fences and stray prose stripped, never guessed at. */
export function parseModelJson(text: string): ModelAnswer {
  const cleaned = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('model did not return a JSON object');
  return JSON.parse(cleaned.slice(start, end + 1));
}

/**
 * Read the sentence. Returns picks (validated), what she asked for, what we
 * cannot do, and the ONE question when we cannot act on it.
 */
export async function readEditIntent(
  sentence: string,
  card: CardEditPicks = {},
  deps: Partial<EditIntentDeps> = {},
): Promise<EditIntent> {
  const ask = deps.ask ?? askModel;
  const text = await ask(buildIntentSystemPrompt(), buildIntentUserPrompt(sentence, card));
  const answer = parseModelJson(text);
  const { picks, asked, unsupported, rejected } = normaliseModelAnswer(answer);

  if (rejected.length) {
    console.warn(`[EditIntent] values not on any allowlist, dropped: ${rejected.join(', ')}`);
  }

  const understood = Object.keys(picks).length > 0;
  let question: string | null = null;
  if (unsupported.length) {
    question = questionForUnsupported(unsupported, picks);
  } else if (!understood && asked.length === 0) {
    // The sentence matched nothing we render. One plain question, and nothing is
    // spent on a guess — no default is applied behind her back.
    question = NOT_UNDERSTOOD_QUESTION;
  }

  console.log(
    `[EditIntent] "${sentence.slice(0, 80)}" → ${understood ? JSON.stringify(picks) : 'no picks'}`
      + `${unsupported.length ? `, cannot do: ${unsupported.join(', ')}` : ''}`
      + `${question ? ' — one question asked, nothing spent' : ''}`,
  );

  return { picks, asked, unsupported, question, understood, rejected };
}

// ─── The merge: the card outranks the sentence, and the card says why ───────

function cardValueFor(card: CardEditPicks, field: EditField): string | undefined {
  switch (field) {
    case 'captions':
      return card.captionsEnabled === undefined ? undefined : String(card.captionsEnabled);
    case 'placement':
      return card.placement || undefined;
    case 'font':
      return card.font || undefined;
    case 'colour':
      return card.colour || undefined;
    case 'size':
      return card.size || undefined;
    case 'air':
      return card.air || undefined;
  }
}

function sentenceValueFor(intent: EditIntent | null, field: EditField): string | undefined {
  if (!intent) return undefined;
  const p = intent.picks;
  switch (field) {
    case 'captions':
      return p.captionsEnabled === undefined ? undefined : String(p.captionsEnabled);
    case 'placement':
      return p.placement;
    case 'font':
      return p.font;
    case 'colour':
      return p.colour;
    case 'size':
      return p.size;
    case 'air':
      return p.air;
  }
}

function sameValue(field: EditField, a: string, b: string): boolean {
  if (field === 'captions') return a === b;
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Merge the card's picks with what her sentence asked for.
 *
 * The card wins wherever the client actually picked something on it — and when
 * the sentence contradicted that pick, `overridden` records both values so the
 * card can say which one ran and why. Nothing here is decided by position: the
 * `source` on every field says who chose it.
 */
export function mergeEditPicks(
  card: CardEditPicks,
  intent: EditIntent | null,
  sentenceWasSent: boolean,
): MergedEditPicks {
  const fields: EditField[] = ['captions', 'placement', 'font', 'colour', 'size', 'air'];
  const won: MergedEditPicks['won'] = [];
  const overridden: MergedEditPicks['overridden'] = [];
  const merged: MergedEditPicks = { captionStyle: {}, won, overridden, cardLine: null };

  for (const field of fields) {
    const cardValue = cardValueFor(card, field);
    const sentenceValue = sentenceValueFor(intent, field);

    // Explicit on the card: the client named it, or (older page) the value is not
    // the card's own default — so it cannot be an untouched control.
    const explicit =
      cardValue !== undefined &&
      (card.explicit
        ? card.explicit.includes(field)
        : cardValue !== String(CARD_DEFAULTS[field === 'captions' ? 'captionsEnabled' : field]));

    let chosen: string | undefined;
    let source: 'card' | 'sentence' = 'card';

    if (explicit && cardValue !== undefined) {
      chosen = cardValue;
      source = 'card';
      if (sentenceValue !== undefined && !sameValue(field, sentenceValue, cardValue)) {
        overridden.push({ field, cardValue, sentenceValue });
      }
    } else if (sentenceValue !== undefined) {
      chosen = sentenceValue;
      source = 'sentence';
    } else if (cardValue !== undefined) {
      chosen = cardValue;
      source = 'card';
    }

    if (chosen === undefined) continue;

    // The FONT is the one field a non-explicit card value does not travel on:
    // leaving it out lets the brand DNA choose the default face (the card's own
    // `clean` is still what the renderer falls back to), which a card value of
    // `clean` sent every time used to block.
    if (field === 'font' && source === 'card' && !explicit) continue;

    won.push({ field, source, value: chosen });

    switch (field) {
      case 'captions':
        merged.captionsEnabled = chosen === 'true';
        break;
      case 'placement':
        merged.captionPlacement = chosen;
        break;
      case 'font':
        merged.captionStyle.font = chosen;
        break;
      case 'colour':
        merged.captionStyle.colour = chosen;
        break;
      case 'size':
        merged.captionStyle.size = chosen;
        break;
      case 'air':
        merged.airKept = chosen as AirKeptKey;
        break;
    }
  }

  if (sentenceWasSent) merged.cardLine = cardLineFor(won, overridden);
  return merged;
}

/** What her sentence changed — in her words, on the card. */
export function cardLineFor(
  won: MergedEditPicks['won'],
  overridden: MergedEditPicks['overridden'],
): string {
  const changed = won.filter((w) => w.source === 'sentence');
  const parts: string[] = [];

  if (changed.length) {
    parts.push(`You asked for ${listWords(changed.map((c) => describePick(c.field, c.value)))} — done.`);
  }
  if (overridden.length) {
    const cardWords = overridden.map((o) => describePick(o.field, o.cardValue));
    const askedWords = overridden.map((o) => describePick(o.field, o.sentenceValue));
    parts.push(
      `You also asked for ${listWords(askedWords)}, but you'd picked ${listWords(cardWords)} on the card, so I used your pick.`,
    );
  }
  if (!parts.length) {
    parts.push("Your note didn't change anything — I ran it exactly as the card says.");
  }
  return parts.join(' ');
}

// ─── The whole plan for one request, so the route cannot forget a step ──────

export interface EditPlanInput {
  userId: string;
  body: any;
  dnaFontName?: string | null;
  ask?: EditIntentDeps['ask'];
}

export interface EditPlan {
  /** Null when we could not act on the sentence: nothing runs, nothing is spent. */
  request: EditCutRequest | null;
  /** Zero or one turn for her chat. */
  chat: EditIntentChatTurn[];
  merged: MergedEditPicks | null;
  intent: EditIntent | null;
}

/**
 * Everything the route does between reading the body and calling the cut. It
 * lives here, not in the controller, so the test drives the exact function a
 * real request drives.
 */
export async function planEditRequest(input: EditPlanInput): Promise<EditPlan> {
  const body = input.body || {};
  const sentence = typeof body.idea === 'string' ? body.idea.trim() : '';
  const cardPicks = body.captionStyle && typeof body.captionStyle === 'object' ? body.captionStyle : {};
  const card: CardEditPicks = {
    captionsEnabled: body.captionsEnabled === undefined ? undefined : body.captionsEnabled !== false,
    placement: typeof body.captionPlacement === 'string' ? body.captionPlacement : cardPicks.placement,
    font: cardPicks.font ?? cardPicks.fontStyle ?? cardPicks.fontFamily,
    colour: cardPicks.colour ?? cardPicks.color,
    size: cardPicks.size,
    air: typeof body.air === 'string' ? body.air : undefined,
    explicit: Array.isArray(body.cardPicked) ? body.cardPicked.filter((f: any) => typeof f === 'string') : undefined,
  };

  let intent: EditIntent | null = null;
  // HER YES TO OUR OWN QUESTION IS AN INSTRUCTION TO RUN, NOT A NEW REQUEST.
  // The answer sits at the end of her words; what she asked for sits before it.
  const answer = splitAnswerToConsultant(sentence);
  if (answer.agreed && sentence) {
    console.log(
      `[EditIntent] she answered our question with a yes — running with what she agreed to`
        + `${answer.request ? `: "${answer.request.slice(0, 80)}"` : ' (the card as it stands)'}`,
    );
  }
  if (answer.request) {
    try {
      intent = await readEditIntent(answer.request, card, { ask: input.ask });
    } catch (err: any) {
      // We could not read the sentence at all. That is not a reason to refuse a
      // client's edit and it is not a reason to guess: the cut runs on the card's
      // picks and the card says the sentence was not acted on.
      console.error(`[EditIntent] could not read the sentence: ${err?.message || err}`);
      const merged = mergeEditPicks(card, null, false);
      return {
        request: buildRequest(input, merged),
        chat: [],
        merged,
        intent: null,
      };
    }
    if (intent.question && !answer.agreed) {
      // ONE plain question, nothing runs — a sentence we could not act on never
      // spends the upload.
      return {
        request: null,
        chat: [
          {
            role: 'assistant',
            content: intent.question,
            options: intent.unsupported.length ? ['Yes, run it like that', 'Change something'] : NOT_UNDERSTOOD_OPTIONS,
          },
        ],
        merged: null,
        intent,
      };
    }
  }

  const merged = mergeEditPicks(card, intent, !!sentence);
  if (answer.agreed) {
    // The question was asked and answered. Nothing is asked a second time: the
    // run goes ahead on the picks she agreed to, and the card says what it left
    // out instead of putting the same question back in her chat.
    merged.agreed = true;
    merged.notDone = intent?.unsupported ?? [];
    merged.cardLine = agreedCardLine(merged.won, merged.overridden, merged.notDone);
    console.log(
      `[EditIntent] agreed run: ${JSON.stringify({ placement: merged.captionPlacement, colour: merged.captionStyle.colour, notDone: merged.notDone })}`,
    );
  }
  return { request: buildRequest(input, merged), chat: [], merged, intent };
}

function buildRequest(input: EditPlanInput, merged: MergedEditPicks): EditCutRequest {
  const body = input.body || {};
  return {
    userId: input.userId,
    videoPath: String(body.videoPath || ''),
    captionStyle: merged.captionStyle,
    captionPlacement: merged.captionPlacement ?? null,
    captionsEnabled: merged.captionsEnabled,
    airKept: merged.airKept ?? null,
    dnaFontName: input.dnaFontName ?? null,
  };
}

export const editChatIntentService = {
  readEditIntent,
  mergeEditPicks,
  planEditRequest,
  describePick,
  splitAnswerToConsultant,
};
