// Reactions in a call: an emoji somebody taps while another person is
// talking, so the room can answer without anyone unmuting.
//
// A reaction is said to the room on the LiveKit data channel (reliable,
// nothing stored: it is a gesture, not a message) and every participant draws
// it ON THE PERSON WHO SENT IT: it rises from their tile or face and the
// latest one stays pinned to them for a few seconds, so a glance a moment
// late still says who reacted and with what. Nobody has to read a name off a
// lane at the edge of the screen.
//
// This module is the rules: the set, the wire shape, and the pure folds over
// the list of reactions still on screen. The store over them, which the web
// and the phone both run, is packages/web/lib/calls/callReactionStore.
//
// Imported by its own path (@codecast/shared/contracts/callReactions), not
// through the contracts index: the CLI loads that index at boot and has no
// calls, and its boot graph is held to a ceiling (cli bootGraph.guard).

export const CALL_REACTION_TOPIC = "reaction";

/** The set, in the order the tray shows it. The position is also the number
 *  key that sends it (1 to 8), so append, never reorder. */
export const CALL_REACTIONS = ["👍", "❤️", "😂", "🎉", "👏", "🔥", "😮", "🤔"] as const;
export type CallReactionEmoji = (typeof CALL_REACTIONS)[number];

/** What each one is called where a glyph cannot speak for itself: a tooltip,
 *  a screen reader. */
export const CALL_REACTION_LABELS: Record<CallReactionEmoji, string> = {
  "👍": "Thumbs up",
  "❤️": "Love",
  "😂": "Laugh",
  "🎉": "Celebrate",
  "👏": "Clap",
  "🔥": "Fire",
  "😮": "Wow",
  "🤔": "Thinking",
};

/** How long one emoji takes to rise and fade. */
export const CALL_REACTION_FLOAT_MS = 2600;
/** How long the latest reaction stays pinned to the person who sent it. Also
 *  how long a reaction lives in the list at all. */
export const CALL_REACTION_BADGE_MS = 4000;
/** Reactions one person may have on screen at once; older ones give way. */
export const CALL_REACTION_MAX_LIVE_PER_PERSON = 8;
/** A sender's own pace, and the pace a receiver accepts from any one person:
 *  this many inside the window, the rest dropped. Fast enough to applaud,
 *  slow enough that one participant cannot bury the stage. */
export const CALL_REACTION_RATE_MAX = 8;
export const CALL_REACTION_RATE_WINDOW_MS = 3000;

const SET: ReadonlySet<string> = new Set(CALL_REACTIONS);

export function isCallReactionEmoji(v: unknown): v is CallReactionEmoji {
  return typeof v === "string" && SET.has(v);
}

/** The reaction a number key sends ("1" to "8"), or null. */
export function callReactionForKey(key: string): CallReactionEmoji | null {
  if (key.length !== 1 || key < "1" || key > "9") return null;
  return CALL_REACTIONS[Number(key) - 1] ?? null;
}

/** One reaction on the wire. `id` is the sender's own, unique per tap, so a
 *  reaction that arrives twice (a relay, a resend) is drawn once. */
export type CallReactionMessage = { t: "reaction"; e: CallReactionEmoji; id: string };

const ID_MAX = 48;

export function newCallReactionId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function encodeCallReaction(msg: CallReactionMessage): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(msg));
  // A fresh ArrayBuffer, never a shared one: the LiveKit publish signature asks for it.
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

/** One message as the wire delivered it, or null. Only an emoji from the set
 *  passes: the sender may be a guest, and whatever they send is drawn large
 *  over everyone's call. */
export function decodeCallReaction(payload: Uint8Array): CallReactionMessage | null {
  let raw: any;
  try {
    raw = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return null;
  }
  return parseCallReaction(raw);
}

/** The same check for a message that arrived as plain data (another window). */
export function parseCallReaction(raw: any): CallReactionMessage | null {
  if (!raw || raw.t !== "reaction" || !isCallReactionEmoji(raw.e)) return null;
  if (typeof raw.id !== "string" || !raw.id || raw.id.length > ID_MAX) return null;
  return { t: "reaction", e: raw.e, id: raw.id };
}

/** A reaction on screen. `at` is this device's clock when it arrived: the
 *  animation and the expiry never depend on the sender's clock. */
export type CallReaction = {
  id: string;
  /** The LiveKit identity of whoever reacted (a user id, or a guest's). */
  identity: string;
  name: string;
  emoji: CallReactionEmoji;
  at: number;
  /** I sent it, from this app. Never on the wire: whoever draws their own
   *  reaction sets it, and nothing read from another person can. */
  mine?: boolean;
};

/** Oldest first. */
export type CallReactionState = readonly CallReaction[];

export const NO_CALL_REACTIONS: CallReactionState = Object.freeze([]) as CallReactionState;

/** Add one. The same state when it is already held; a person past their cap
 *  loses their oldest. */
export function applyCallReaction(state: CallReactionState, r: CallReaction): CallReactionState {
  if (state.some((x) => x.id === r.id && x.identity === r.identity)) return state;
  const next = [...state, r];
  let mine = 0;
  for (const x of next) if (x.identity === r.identity) mine++;
  if (mine <= CALL_REACTION_MAX_LIVE_PER_PERSON) return next;
  const drop = next.findIndex((x) => x.identity === r.identity);
  next.splice(drop, 1);
  return next;
}

/**
 * When each reaction leaves, by index. A reaction lives `ttl` from its
 * arrival, and a run (one person repeating one emoji) leaves together when
 * its last one does: applause reads ×5 until it ends, never counting back
 * down to ×1 as the claps age out one by one.
 */
function leaveTimes(state: CallReactionState, ttl: number): number[] {
  const out = new Array<number>(state.length);
  // The reaction after this one by the same person, as the walk back meets it.
  const later = new Map<string, { emoji: CallReactionEmoji; leaves: number }>();
  for (let i = state.length - 1; i >= 0; i--) {
    const r = state[i]!;
    const next = later.get(r.identity);
    const leaves = next && next.emoji === r.emoji ? next.leaves : r.at + ttl;
    out[i] = leaves;
    later.set(r.identity, { emoji: r.emoji, leaves });
  }
  return out;
}

/** Drop what has been on screen its whole life. The same state when none has. */
export function expireCallReactions(state: CallReactionState, now: number, ttl = CALL_REACTION_BADGE_MS): CallReactionState {
  const leaves = leaveTimes(state, ttl);
  if (!leaves.some((t) => now >= t)) return state;
  return state.filter((_, i) => now < leaves[i]!);
}

/** When the next reaction leaves, or null for an empty list. */
export function nextCallReactionExpiryAt(state: CallReactionState, ttl = CALL_REACTION_BADGE_MS): number | null {
  let at: number | null = null;
  for (const t of leaveTimes(state, ttl)) if (at === null || t < at) at = t;
  return at;
}

/** What is pinned to one person: their latest reaction, and how many times in
 *  a row they sent that same one (applause reads as 👏 ×5, not as one clap). */
export type CallReactionBadge = { identity: string; name: string; emoji: CallReactionEmoji; count: number; at: number; id: string };

export function callReactionBadge(state: CallReactionState, identity: string): CallReactionBadge | null {
  let last: CallReaction | null = null;
  let count = 0;
  for (const r of state) {
    if (r.identity !== identity) continue;
    count = last !== null && last.emoji === r.emoji ? count + 1 : 1;
    last = r;
  }
  if (last === null) return null;
  return { identity, name: last.name, emoji: last.emoji, count, at: last.at, id: last.id };
}

/** Every person with something pinned, by identity. */
export function callReactionBadges(state: CallReactionState): Map<string, CallReactionBadge> {
  const out = new Map<string, CallReactionBadge>();
  for (const r of state) if (!out.has(r.identity)) out.set(r.identity, callReactionBadge(state, r.identity)!);
  return out;
}

/**
 * The pace gate, for a sender's own taps and for what a receiver takes from
 * one person. `recent` is the times already let through; the answer carries
 * the list to keep. Pure, so both sides and their tests share it.
 */
export function paceCallReaction(recent: readonly number[], now: number): { ok: boolean; recent: number[] } {
  const live = recent.filter((t) => now - t < CALL_REACTION_RATE_WINDOW_MS);
  if (live.length >= CALL_REACTION_RATE_MAX) return { ok: false, recent: live };
  live.push(now);
  return { ok: true, recent: live };
}

// ── drawing ───────────────────────────────────────────────────────────────

/** A stable number in [0, 1) from a reaction's id and a salt: where it
 *  drifts as it rises, so a re-render never moves an emoji already in flight
 *  and the web and the phone scatter the same way. */
export function callReactionScatter(id: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

/** Which side of a tile it climbs, and how far out, in [-1, 1] and never
 *  near 0: the middle of a tile is the person's face. */
export function callReactionLane(id: string): number {
  const x = callReactionScatter(id, 1) * 2 - 1;
  return (x < 0 ? -1 : 1) * (0.45 + 0.55 * Math.abs(x));
}

/** The reaction a screen reader is told of: the newest somebody else sent.
 *  Never my own, on any app: I pressed it, and the button said what it was. */
export function callReactionToSay(state: CallReactionState): CallReaction | null {
  for (let i = state.length - 1; i >= 0; i--) if (!state[i]!.mine) return state[i]!;
  return null;
}

/** What a screen reader is told of one. */
export function callReactionAnnouncement(r: Pick<CallReaction, "name" | "emoji">): string {
  return `${r.name || "Someone"} reacted: ${CALL_REACTION_LABELS[r.emoji]}`;
}
