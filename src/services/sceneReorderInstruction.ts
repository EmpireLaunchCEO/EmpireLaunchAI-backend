/**
 * A CHAT INSTRUCTION TO REORDER SCENES IS HONOURED (owner, Dec 21 — live 15s plan).
 *
 * "Switch scene 2 and 3" typed in the chat came back UNSWITCHED, and the sentence
 * itself was treated as one of her lines: it was listed under "lines that won't fit"
 * and took copy room, pushing "You can spend hundreds doing that." out of the video.
 *
 * An instruction to reorder scenes is an INSTRUCTION, never copy: it is never spoken,
 * never listed as one of her lines, and never takes copy room. And it is HONOURED:
 * the planned scenes (words, durations, visuals) are permuted so the script she
 * approves and the video that renders follow the new order. Her own sentence order is
 * kept everywhere else — this applies ONLY when she explicitly asked to reorder.
 *
 * Closed shapes, all deterministic (no LLM, no DB, no paid call):
 *   "switch scene 2 and 3"        "swap scenes 2 and 3"      "swap scene 2 with scene 3"
 *   "put scene 3 before scene 2"  "move scene 3 after scene 1"
 *   "move scene 2 to the end"     "put scene 2 last"         "move scene 2 to the start"
 *   "make scene 3 first"          "move scene 2 to position 3"   "reverse the scenes"
 * Pure.
 */

export type SceneReorderOp =
  | { kind: 'swap'; a: number; b: number }
  | { kind: 'move-before'; from: number; before: number }
  | { kind: 'move-after'; from: number; after: number }
  | { kind: 'move-to'; from: number; to: 'start' | 'end' | number }
  | { kind: 'reverse' };

function fold(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^[\s"'\-]+/, '')
    .replace(/[\s.!?;,"'\-]+$/, '');
}

/** Polite lead-ins before the verb ("please switch scene 2 and 3", "can you swap…"). */
const LEAD =
  '(?:(?:please|pls|hey|ok|okay|now|so|and|also|can\\s+you|could\\s+you|would\\s+you|' +
  'will\\s+you|i\\s+want\\s+you\\s+to|i\\s+want\\s+to|i\\s+want|i\'d\\s+like\\s+you\\s+to|' +
  'i\'d\\s+like|let\'?s|lets)\\s+)*';
const MOVE_VERB = '(?:put|place|move|send|bring|shift)';
const FROM_REF = `(?:the\\s+)?(?:scene\\s*)?#?(\\d+)`;

/** What may legitimately follow the matched instruction — nothing else is accepted,
 *  so "move scene 2 to the end of your day" is copy, not an instruction. */
const TAIL_OK_RE =
  /^(?:(?:please|pls|now|thanks|thank\s+you|around|for\s+me|instead|video|script|ad|scene|scenes|of\s+the\s+(?:video|script|ad)|in\s+the\s+(?:video|script|ad))\s*)*$/;

interface ReorderRule {
  re: RegExp;
  op: (m: RegExpExecArray) => SceneReorderOp | null;
}

const num = (v: string | undefined): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const RULES: ReorderRule[] = [
  // "switch scene 2 and 3" / "swap scenes 2 and 3" / "swap scene 2 with scene 3" /
  // "switch the order of scene 2 and 3"
  {
    re: new RegExp(
      `${LEAD}(?:switch|swap|swop|exchange|flip)\\s+(?:around\\s+|up\\s+)?(?:the\\s+)?(?:order\\s+of\\s+)?` +
        `(?:the\\s+)?(?:scenes?\\s*)?#?(\\d+)\\s*(?:and|with|&)\\s*(?:the\\s+)?(?:scenes?\\s*)?#?(\\d+)\\b`,
    ),
    op: (m) => {
      const a = num(m[1]);
      const b = num(m[2]);
      return a !== null && b !== null ? { kind: 'swap', a, b } : null;
    },
  },
  // "put scene 3 before scene 2" / "move scene 3 ahead of scene 2"
  {
    re: new RegExp(
      `${LEAD}${MOVE_VERB}\\s+${FROM_REF}\\s+(?:before|ahead\\s+of|in\\s+front\\s+of|prior\\s+to)\\s+(?:the\\s+)?(?:scene\\s*)?#?(\\d+)\\b`,
    ),
    op: (m) => {
      const from = num(m[1]);
      const before = num(m[2]);
      return from !== null && before !== null ? { kind: 'move-before', from, before } : null;
    },
  },
  // "move scene 3 after scene 1"
  {
    re: new RegExp(
      `${LEAD}${MOVE_VERB}\\s+${FROM_REF}\\s+(?:after|behind)\\s+(?:the\\s+)?(?:scene\\s*)?#?(\\d+)\\b`,
    ),
    op: (m) => {
      const from = num(m[1]);
      const after = num(m[2]);
      return from !== null && after !== null ? { kind: 'move-after', from, after } : null;
    },
  },
  // "move scene 2 to the end" / "put scene 2 last" / "move scene 2 to the back"
  {
    re: new RegExp(
      `${LEAD}${MOVE_VERB}\\s+${FROM_REF}\\s+(?:(?:to|at|in)\\s+)?(?:the\\s+)?(?:end|last|back|bottom)\\b`,
    ),
    op: (m) => {
      const from = num(m[1]);
      return from !== null ? { kind: 'move-to', from, to: 'end' } : null;
    },
  },
  // "move scene 3 to the start" / "put scene 3 first" / "bring scene 3 to the front"
  {
    re: new RegExp(
      `${LEAD}${MOVE_VERB}\\s+${FROM_REF}\\s+(?:(?:to|at|in)\\s+)?(?:the\\s+)?(?:start|beginning|front|top|first)\\b`,
    ),
    op: (m) => {
      const from = num(m[1]);
      return from !== null ? { kind: 'move-to', from, to: 'start' } : null;
    },
  },
  // "move scene 2 to position 3" / "put scene 2 in slot 3"
  {
    re: new RegExp(
      `${LEAD}${MOVE_VERB}\\s+${FROM_REF}\\s+(?:to|at|in)\\s+(?:the\\s+)?(?:position|slot|spot|place|number)\\s*#?(\\d+)\\b`,
    ),
    op: (m) => {
      const from = num(m[1]);
      const to = num(m[2]);
      return from !== null && to !== null ? { kind: 'move-to', from, to } : null;
    },
  },
  // "make scene 2 last" / "make scene 3 the first scene"
  {
    re: new RegExp(`${LEAD}make\\s+${FROM_REF}\\s+(?:the\\s+)?(first|last)(?:\\s+scene)?\\b`),
    op: (m) => {
      const from = num(m[1]);
      if (from === null) return null;
      return { kind: 'move-to', from, to: m[2] === 'last' ? 'end' : 'start' };
    },
  },
  // "reverse the scenes" / "reverse the order of the scenes"
  {
    re: new RegExp(`${LEAD}reverse\\s+(?:the\\s+)?(?:order\\s+of\\s+)?(?:the\\s+)?(?:scenes?|video|script)\\b`),
    op: () => ({ kind: 'reverse' }),
  },
];

/** The reorder operation this text states, or null when it is not one. A reorder
 *  instruction may sit at the END of a longer sentence (a chat answer welded onto her
 *  brief's last line), but it must run to the end of the sentence — copy that merely
 *  mentions moving a scene is not an instruction. Pure. */
export function parseSceneReorderOp(raw: unknown): SceneReorderOp | null {
  const text = fold(raw);
  if (!text) return null;
  for (const rule of RULES) {
    const m = rule.re.exec(text);
    if (!m) continue;
    const tail = text.slice(m.index + m[0].length).trim();
    if (tail && !TAIL_OK_RE.test(tail)) continue;
    const op = rule.op(m);
    if (op) return op;
  }
  return null;
}

/** TRUE when this text is a chat instruction to reorder the video's scenes. Such a
 *  text is an instruction about the video, never a line of her copy. Pure. */
export function isSceneReorderInstruction(raw: unknown): boolean {
  return parseSceneReorderOp(raw) !== null;
}

/** A canonical key for a parsed op. The SAME instruction can arrive twice — once split
 *  out of her brief and once from her chat turn (live probe: instructions=2 for one
 *  "Switch scene 2 and 3") — and applying a swap twice puts the order back where it
 *  started. Deduping by the op (not by the text) means it applies ONCE; "switch scene 2
 *  and 3" and "switch scene 3 and 2" are the same swap. Pure. */
export function sceneReorderOpKey(op: SceneReorderOp): string {
  if (op.kind === 'swap') return `swap:${Math.min(op.a, op.b)}:${Math.max(op.a, op.b)}`;
  if (op.kind === 'move-before') return `move-before:${op.from}:${op.before}`;
  if (op.kind === 'move-after') return `move-after:${op.from}:${op.after}`;
  if (op.kind === 'move-to') return `move-to:${op.from}:${op.to}`;
  return 'reverse';
}

/** Every reorder instruction she typed, in the order she typed it: the user turns of
 *  her chat, and her brief's own sentences (a reorder typed into the brief). One entry
 *  per distinct operation — a repeat of the same op is dropped. Pure. */
export function collectSceneReorderInstructions(input: {
  brief?: string | null;
  conversation?: Array<{ role?: string; content?: unknown }> | null;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addText = (text: string): void => {
    const op = parseSceneReorderOp(text);
    if (!op) return;
    const key = sceneReorderOpKey(op);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  const add = (raw: string): void => {
    const text = String(raw ?? '').trim();
    if (!text) return;
    // A brief sentence may carry the instruction after a full stop ("…EmpireLaunchAI.com
    // Switch scene 2 and 3"): try each sentence of the text on its own FIRST, so the
    // recorded instruction is the sentence she typed and not her whole brief.
    let found = false;
    for (const part of text.split(/\r?\n|(?<=[.!?])\s+/)) {
      const p = part.trim();
      if (p && parseSceneReorderOp(p)) {
        addText(p);
        found = true;
      }
    }
    if (!found && parseSceneReorderOp(text)) addText(text);
  };
  add(String(input.brief ?? ''));
  for (const turn of input.conversation ?? []) {
    if (turn?.role !== 'user' || typeof turn?.content !== 'string') continue;
    add(turn.content);
  }
  return out;
}

function inRange(v: number, n: number): boolean {
  return Number.isInteger(v) && v >= 1 && v <= n;
}

function applyOp(order: number[], op: SceneReorderOp, n: number): number[] | null {
  if (op.kind === 'reverse') {
    return n >= 2 ? order.slice().reverse() : null;
  }
  if (op.kind === 'swap') {
    if (!inRange(op.a, n) || !inRange(op.b, n) || op.a === op.b) return null;
    const arr = order.slice();
    const tmp = arr[op.a - 1] as number;
    arr[op.a - 1] = arr[op.b - 1] as number;
    arr[op.b - 1] = tmp;
    return arr;
  }
  if (op.kind === 'move-before' || op.kind === 'move-after') {
    const anchorNumber = op.kind === 'move-before' ? op.before : op.after;
    if (!inRange(op.from, n) || !inRange(anchorNumber, n) || op.from === anchorNumber) return null;
    const arr = order.slice();
    const item = arr.splice(op.from - 1, 1)[0] as number;
    const anchorId = order[anchorNumber - 1] as number;
    const at = arr.indexOf(anchorId);
    arr.splice(op.kind === 'move-before' ? at : at + 1, 0, item);
    return arr;
  }
  // move-to
  if (!inRange(op.from, n)) return null;
  const arr = order.slice();
  const item = arr.splice(op.from - 1, 1)[0] as number;
  if (op.to === 'start') arr.unshift(item);
  else if (op.to === 'end') arr.push(item);
  else arr.splice(Math.min(Math.max(1, op.to), n) - 1, 0, item);
  return arr;
}

export interface SceneReorderOutcome<T> {
  /** The scenes in their new order, renumbered 1..N (the same objects when nothing applied). */
  scenes: T[];
  /** perm[newIndex] = oldIndex (0-based); null when no instruction changed the order. */
  perm: number[] | null;
  applied: string[];
  /** An instruction the plan could not honour (names a scene the plan does not have). */
  skipped: Array<{ instruction: string; reason: string }>;
}

/** HONOUR HER REORDER INSTRUCTIONS ON THE PLANNED SCENES. Each instruction names
 *  scenes by their CURRENT position ("switch scene 2 and 3" swaps positions 2 and 3);
 *  the scene objects themselves — words, duration, visuals — move as one unit, and
 *  scene numbers are rewritten 1..N so the preview, the stored scene rows and the
 *  render all follow the new order. An instruction naming a scene the plan does not
 *  have is skipped (never applied half-way). Pure. */
export function applySceneReorderInstructions<T extends { sceneNumber?: number | null }>(
  scenes: T[],
  instructions: Array<string | null | undefined>,
): SceneReorderOutcome<T> {
  const list = Array.isArray(scenes) ? scenes : [];
  const n = list.length;
  let order = Array.from({ length: n }, (_, i) => i);
  const applied: string[] = [];
  const skipped: Array<{ instruction: string; reason: string }> = [];
  const seenOps = new Set<string>();
  for (const raw of instructions ?? []) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const op = parseSceneReorderOp(text);
    if (!op) continue;
    // The same op handed in twice (her brief AND her chat turn) applies ONCE — a swap
    // applied twice is a no-op and the scenes came back unswitched.
    const key = sceneReorderOpKey(op);
    if (seenOps.has(key)) continue;
    seenOps.add(key);
    if (n < 2) {
      skipped.push({ instruction: text, reason: 'the plan has fewer than two scenes to reorder' });
      continue;
    }
    const next = applyOp(order, op, n);
    if (!next) {
      skipped.push({ instruction: text, reason: `the plan has ${n} scenes and that instruction names a scene it does not have` });
      continue;
    }
    order = next;
    applied.push(text);
  }
  const changed = order.some((v, i) => v !== i);
  if (!changed) return { scenes: list, perm: null, applied, skipped };
  const reordered = order.map((oldIndex, newIndex) => ({
    ...list[oldIndex],
    sceneNumber: newIndex + 1,
  })) as T[];
  return { scenes: reordered, perm: order, applied, skipped };
}

/** old scene number → new scene number for a permutation returned above. */
export function sceneNumberRemap(perm: number[]): (sceneNumber: number) => number {
  const map = new Map<number, number>();
  perm.forEach((oldIndex, newIndex) => map.set(oldIndex + 1, newIndex + 1));
  return (sceneNumber: number) => map.get(Number(sceneNumber)) ?? Number(sceneNumber);
}
