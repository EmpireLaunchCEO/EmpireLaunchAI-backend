/**
 * ONE OR TWO PEOPLE, THE SAME PEOPLE, IN EVERY SCENE (owner, Nov 30 2026).
 *
 * Her words: "the WHOLE CONVERSATION should be sent to the pipeline — GPT should make it
 * known the one or 2 people need to be the same … which scene goes to Veo. Then the part
 * where a person is created however it breaks down the scene, once it's created, it
 * should relay that photo so that same person is in the other part that matters."
 *
 * What she saw: a real 15s Faceless render changed the person between scene 2 and scene 3.
 * The cause is not a bad prompt — every scene was generated from a fresh TEXT prompt
 * saying "same stylized character on the same couch", and text cannot carry a face, so the
 * image model invented a new person each time.
 *
 * So the CAST is planned here, in the plan, and the picture — not the words — is what
 * travels: the plan names one or two people with a concrete written description plus the
 * room, marks the scene whose still DEFINES them (the anchor), and that still is handed to
 * every other scene's image call as a reference image and to the Veo call as its first
 * frame.
 *
 * Everything in this module is pure: no DB, no provider, no clock.
 */

export interface CastMember {
  /** A short handle the plan may use ("the founder"). Never shown to the client. */
  name?: string;
  /** Age range, hair, build, clothing — the concrete description the still must show. */
  description: string;
  /** 'lead' | 'second' | free text. The lead is the person every scene must show. */
  role?: string;
}

export interface SceneCast {
  /** One or two people. Order is the plan's: characters[0] leads the video. */
  characters: CastMember[];
  /** The room and its lighting — one set for the whole video. */
  room: string;
  /** The scene whose rendered still DEFINES the cast (and seeds Veo's first frame). */
  anchorScene: number;
  /** The scene the PLAN says should move (Veo), and why. The election still decides. */
  motionScene?: number;
  motionReason?: string;
}

/** What the renderer is handed: the plan's cast plus the anchor picture it may reference. */
export interface CastRender extends SceneCast {
  /** Local path (or URL) of the anchor scene's rendered still. Empty before it renders. */
  anchorPath: string;
}

export interface CastResolution {
  cast: SceneCast | null;
  /** Why there is no cast — a reason to report, never a silent default. */
  reason?: string;
}

const MIN_DESCRIPTION_CHARS = 12;
const MAX_CHARACTERS = 2;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function firstString(...vals: unknown[]): string {
  for (const v of vals) {
    const s = str(v);
    if (s) return s;
  }
  return '';
}

function sceneNumberFrom(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? '').replace(/[^0-9]/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** A scene whose visualPrompt is a URL is a pixel-exact picture, not a drawing: it can
 *  never DEFINE a cast, because nothing is drawn from it. */
function looksLikeDirectImageUrl(prompt: unknown): boolean {
  const s = str(prompt);
  if (!/^https?:\/\//i.test(s)) return false;
  return !/\.(mp4|mov|webm|m4v|mkv|avi)(\?|$)/i.test(s.split('?')[0] || s);
}

/**
 * THE PLAN'S CAST. Reads what the planner was asked to return and keeps only what is
 * concrete enough to render: one or two people, each with a real written description,
 * plus the room. Anything thinner is NOT turned into a plausible default — a cast the
 * plan never named is worse than no cast, because it would look like continuity while
 * the model invented a stranger anyway.
 */
export function parseCastPlan(raw: any): SceneCast | null {
  if (!raw || typeof raw !== 'object') return null;
  const rawCast = raw.cast ?? raw.characters ?? raw.people;
  const list: any[] = Array.isArray(rawCast)
    ? rawCast
    : rawCast && typeof rawCast === 'object'
      ? [rawCast]
      : [];

  const characters: CastMember[] = [];
  for (const entry of list) {
    const description = typeof entry === 'string'
      ? entry.trim()
      : firstString(entry?.description, entry?.look, entry?.appearance, entry?.details, entry?.visual);
    if (description.length < MIN_DESCRIPTION_CHARS) continue;
    const name = typeof entry === 'object' && entry ? firstString(entry.name, entry.who) : '';
    const role = typeof entry === 'object' && entry ? firstString(entry.role) : '';
    characters.push({ ...(name ? { name } : {}), description, ...(role ? { role } : {}) });
    if (characters.length >= MAX_CHARACTERS) break;
  }
  if (!characters.length) return null;

  const rawRoom = raw.room ?? raw.setting ?? raw.location;
  const room = typeof rawRoom === 'string'
    ? rawRoom.trim()
    : firstString(rawRoom?.description, rawRoom?.look, rawRoom?.details, rawRoom?.setting);
  // The room is part of the cast: her brief asked for "the background going from someone
  // stressed out to happy signing up" — one person, one room. Without it the still has no
  // set to hold constant, so the plan has not named the cast.
  if (room.length < MIN_DESCRIPTION_CHARS) return null;

  const anchorScene = sceneNumberFrom(raw.anchorScene ?? raw.castAnchor ?? raw.anchor ?? raw.anchorSceneNumber);
  if (!anchorScene) return null;

  const motionScene = sceneNumberFrom(raw.motionScene ?? raw.veoScene ?? raw.movingScene ?? raw.motionSceneNumber);
  const motionReason = firstString(raw.motionSceneReason, raw.motionReason, raw.veoSceneReason);

  return {
    characters,
    room,
    anchorScene,
    ...(motionScene ? { motionScene } : {}),
    ...(motionReason ? { motionReason } : {}),
  };
}

/**
 * THE ANCHOR MUST BE A SCENE THIS VIDEO CAN ACTUALLY DRAW. A plan that names an anchor
 * scene which does not exist (or is a pixel-exact URL picture nothing is drawn from)
 * cannot define the cast — that is a failure to report, never a quiet fallback to
 * whichever scene happened to be first.
 */
export function resolveCastForPlan(
  cast: SceneCast | null,
  scenes: Array<{ sceneNumber: number; visualPrompt?: string | null }>,
): CastResolution {
  if (!cast) return { cast: null, reason: 'the plan named no cast' };
  const anchor = scenes.find((s) => s.sceneNumber === cast.anchorScene);
  if (!anchor) {
    return { cast: null, reason: `the plan's anchor scene ${cast.anchorScene} is not in the plan` };
  }
  if (looksLikeDirectImageUrl(anchor.visualPrompt)) {
    return { cast: null, reason: `scene ${cast.anchorScene} is a supplied picture, so it cannot define the cast` };
  }
  return { cast };
}

/**
 * DOES THIS PLAN SHOW A PERSON? Words that name one in a scene's visual. Used only to
 * decide whether a plan that named NO cast is incomplete — never to invent a cast.
 */
const PERSON_WORDS = /\b(man|woman|men|women|person|people|guy|girl|boy|lady|character|avatar|someone|customer|owner|founder|creator|host|himself|herself|his face|her face|talking head)\b/i;

const VISIBLE_PERSON_WORDS = /\b(man|woman|men|women|person|people|guy|girl|boy|lady|someone|human|portrait|talking head|face|hands|himself|herself|his face|her face)\b/i;

/** A negated mention ("no people", "without a person") is NOT a person in the frame. */
function withoutNegatedPeople(text: string): string {
  return text.replace(/\b(?:no|without|never|not)\s+(?:a\s+|any\s+)?(?:people|person|persons|characters?|faces?|humans?|anyone)\b/gi, ' ');
}

/** `visibleOnly` is the GRAPHIC-look check: only words that mean a person is DRAWN in
 *  the frame — no business nouns ("creator", "customer", "owner", "host") that a clean
 *  tech UI scene uses for a panel or a card. */
export function planNamesAPerson(scenes: Array<{ visualPrompt?: string | null }>, opts?: { visibleOnly?: boolean }): boolean {
  const words = opts?.visibleOnly ? VISIBLE_PERSON_WORDS : PERSON_WORDS;
  return (scenes || []).some((s) => words.test(withoutNegatedPeople(str(s?.visualPrompt))));
}

/** THE INSTRUCTION THE PLANNER MUST FOLLOW. Appended to the planner request.
 *  A GRAPHIC look (owner decision, Dec 21 — clean tech UI + abstract gradient) has NO
 *  person, NO room and NO cast: the photoreal cast requirement is only for a photoreal
 *  look, so a graphic plan is never forced back into a photographed person. */
export function buildPlannerCastSection(look?: { family?: string } | null): string {
  if (look && look.family === 'graphic') {
    return `

NO CAST (mandatory — this video is a GRAPHIC look, not a photograph): this video shows NO person and NO room. Every scene's "visualPrompt" describes clean graphic imagery — tech UI panels, abstract gradient shapes, icons, cards, charts — and NEVER a person, a face, hands, a character, an avatar or a room. Do NOT return "cast", "room", "anchorScene", "motionScene" or "motionSceneReason": there is no cast to keep consistent.`;
  }
  return `

THE CAST (mandatory — the whole point of this video): this video shows ONE person, or at most TWO, and they must be the SAME people in every scene, in the SAME room.
Read the WHOLE conversation above — her brief and every turn — and decide who is in this video. Do not leave it to the image step: the picture that carries the person is chosen from what you return here.
Return these ADDITIONAL top-level keys alongside "scenes" (every other key keeps its exact current shape):
  • "cast": an array of ONE or TWO objects — {"name": "<short handle, e.g. the founder>", "description": "<CONCRETE: age range, hair colour and style, build, and exactly what they are wearing>"}. The description must be specific enough that two artists would draw the same person. Never "a person", never "the same character".
  • "room": "<CONCRETE: the room or set they are in, its furniture and its lighting>". One room for the whole video — a video whose background changes room between scenes has not obeyed this brief.
  • "anchorScene": <the sceneNumber whose first frame shows the lead person most clearly, front-on and well lit — this scene is drawn FIRST and its picture becomes the reference every other scene is drawn from>
  • "motionScene": <the sceneNumber that should MOVE (be filmed rather than held as a still) — the beat that sells: the moment the change happens, or the payoff>
  • "motionSceneReason": "<one short sentence saying why that scene is the one that moves>"
Then, in EVERY scene's "visualPrompt", name the same person and the same room in the same words you used above (for example "the founder — a woman in her early thirties with short curly black hair, a mustard knit jumper — sitting on the dark navy sofa in the dim living room"). Scenes differ in the MOMENT, the action and the camera angle — never in the person, their clothes, or the room.`;
}

/** THE INSTRUCTION A SCENE'S IMAGE PROMPT CARRIES. The reference picture is the real
 *  mechanism; these words keep the model pointed at it. */
export function castPromptClause(cast: SceneCast | null | undefined, sceneNumber: number, hasReference: boolean): string {
  if (!cast) return '';
  const people = cast.characters
    .map((c, i) => `${i === 0 ? 'The person' : 'The second person'}${c.name ? ` (${c.name})` : ''}: ${c.description}`)
    .join('. ');
  const anchor = sceneNumber === cast.anchorScene;
  return ` — CAST (do not change): ${people}. ROOM: ${cast.room}. ` +
    (anchor
      ? 'This is the scene that DEFINES them: draw this exact person, front-on and clearly lit, in this exact room.'
      : hasReference
        ? 'The reference image is the approved picture of this exact person: keep the same face, hair, build, clothes and the same room, and change only the moment, the action and the camera angle.'
        : 'Keep the same face, hair, build, clothes and the same room as the other scenes; change only the moment, the action and the camera angle.');
}

/** The cast as it is stored on the project, read back safely (a legacy row has none). */
export function parseStoredCast(raw: any): SceneCast | null {
  if (!raw || typeof raw !== 'object') return null;
  const characters = Array.isArray(raw.characters)
    ? raw.characters
        .map((c: any) => ({ ...(str(c?.name) ? { name: str(c.name) } : {}), description: str(c?.description), ...(str(c?.role) ? { role: str(c.role) } : {}) }))
        .filter((c: CastMember) => c.description.length >= MIN_DESCRIPTION_CHARS)
        .slice(0, MAX_CHARACTERS)
    : [];
  const room = str(raw.room);
  const anchorScene = sceneNumberFrom(raw.anchorScene);
  if (!characters.length || room.length < MIN_DESCRIPTION_CHARS || !anchorScene) return null;
  const motionScene = sceneNumberFrom(raw.motionScene);
  return {
    characters,
    room,
    anchorScene,
    ...(motionScene ? { motionScene } : {}),
    ...(str(raw.motionReason) ? { motionReason: str(raw.motionReason) } : {}),
  };
}
