/**
 * THE FACELESS CONSULTANT ASKS ONLY WHAT A FACELESS VIDEO CAN RENDER (owner, Dec 22).
 *
 * What went right and what went wrong: in Faceless the chat asked where the
 * captions go — top, spread out, bottom — and all three render. But the shared
 * consult prompt also told the model to "Cover vibe/colors, fonts" and to offer
 * "warm amber + a clean sans-serif", so the chat could ask about caption colour
 * or styling. Faceless captions are FIXED: bold white text with a black outline
 * at one fixed size. A question about colour, font, size, background or an
 * effect is a promise the pipeline cannot keep (rule 29) — whatever she answers,
 * the file comes out the same.
 *
 * So the Faceless chat gets this block, and the style-offering lines of the
 * shared consult prompt are dropped for Faceless (see buildConsultInstructions
 * in aiRouter.ts). Pure and exported so a $0 test can assert the exact text the
 * model receives.
 */

/** The fixed caption look Faceless always renders — the honest sentence she gets. */
export const FACELESS_FIXED_CAPTION_STATEMENT =
  'Faceless captions are always bold white text with a black outline at one fixed size — that part is fixed, not a setting.';

/** The caption styling the Faceless chat may NEVER ask about or offer. */
export const FACELESS_BANNED_CAPTION_STYLING = [
  'caption colour',
  'caption font',
  'caption size',
  'a background or box behind the words',
  'any text effect (outline, shadow, glow, animation)',
];

/**
 * Appended to the consult instructions when the request comes from the
 * Faceless chat. Keeps the captions placement question (top / bottom / spread
 * down the frame) and bans every caption styling question Faceless cannot
 * render. Pure and exported so a $0 test can assert the exact text.
 */
export function facelessConsultInstructions(): string {
  return [
    'FACELESS MODE — this chat sets up an AI-made Faceless video (the client\'s words, narrated, no cast).',
    'A question is a promise. Ask ONLY about what a Faceless video can actually set:',
    '  • look: "clean tech UI + abstract gradient" / "stylized 2D illustration animation" / "photoreal creator desk"',
    '  • captions placement: top / bottom / spread down the frame',
    '  • CTA text: the client\'s own words',
    '  • what the video is about — the subject, in their words',
    'Platform, length and voice/tone are already set by the controls — never ask about them again.',
    'CAPTIONS PLACEMENT is the one caption question you may ask: "Where should the captions sit for the whole clip: top, bottom, or spread down the frame?" — ONE place for the whole clip, always horizontally centred. Never ask about left, centre or right, never about a part of the clip, a scene or a time range.',
    'CAPTION STYLE IS FIXED — Faceless captions are ALWAYS bold white text with a black outline at one fixed size. NEVER ask about, offer or suggest caption colour, caption font, caption size, a background or box behind the words, or any text effect (outline, shadow, glow, animation).',
    `If they ask for any caption styling, say plainly: "${FACELESS_FIXED_CAPTION_STATEMENT}" — do not ask them a question about it.`,
    'Never mention price, cost, plan, quota or credits.',
  ].join('\n');
}
