// Emoji reactions in a call, for a web window: the shared store
// (callReactionStore) with what only the web has.
//
// ── Which window holds the room ───────────────────────────────────────────
// On the desktop one window holds every microphone (lib/desktop, the voice
// host) and the others are remotes with an idle call slice. Two small things
// keep reactions whole across that line, with no new shell verb:
// One BroadcastChannel between the windows, as videoFrames has for camera
// frames, carries three things:
//   an ask    a remote with no room posts the emoji its person tapped, and
//             the window holding the room says it to the room.
//   a draw    the window holding the room posts each reaction it draws, and a
//             remote folds those into its own list so the header's faces
//             show them too.
//   the end   the window holding the room says when that room is gone.
//
// ── The number keys ───────────────────────────────────────────────────────
// reactionForKeyEvent: which key presses are reactions and which belong to
// something being typed into. The stage covers the page, so while it is up
// it owns those keys (ReactionControl claims them in the app's first key
// listener): a digit pressed for a reaction never reaches a decision card or
// a shortcut of the page underneath.

import {
  callReactionForKey,
  isCallReactionEmoji,
  newCallReactionId,
  type CallReactionEmoji,
} from "@codecast/shared/contracts/callReactions";
import { voiceHostElsewhere } from "../desktop";
import {
  callReactionHooks,
  drawCallReaction,
  getCallReactions,
  hasCallReactionRoom,
  resetCallReactions,
  sendCallReactionToRoom,
} from "./callReactionStore";

export {
  bindCallReactions,
  getCallReactionBadge,
  getCallReactions,
  getCallReactionsOf,
  resetCallReactions,
  subscribeCallReactions,
  unbindCallReactions,
  useCallReactionBadge,
  useCallReactions,
  useCallReactionsOf,
} from "./callReactionStore";

// ── the other windows ─────────────────────────────────────────────────────

const CHANNEL = "codecast-call-reactions";
let channel: BroadcastChannel | null | undefined;

function relay(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  if (typeof BroadcastChannel === "undefined") return (channel = null);
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (e) => {
      if (e.data === ROOM_GONE) applyRelayedRoomGone();
      else if (e.data && typeof e.data === "object" && "ask" in e.data) applyRelayedAsk(e.data.ask);
      else applyRelayedReaction(e.data);
    };
  } catch {
    channel = null;
  }
  return channel;
}

/** The window holding the room left it. */
const ROOM_GONE = "room-gone";

// A window listens from the moment something of it reads reactions or it
// takes a room, and tells the others what its own room drew and when that
// room went away.
callReactionHooks.subscribed = () => void relay();
callReactionHooks.bound = () => void relay();
callReactionHooks.shown = (r) => relay()?.postMessage(r);
callReactionHooks.unbound = () => relay()?.postMessage(ROOM_GONE);

/** The host left its call: what a remote was drawing of it goes too, so a
 *  person in the next call does not wear a badge from the last. Exported for
 *  tests. */
export function applyRelayedRoomGone(hasRoom = hasCallReactionRoom()): void {
  if (!hasRoom) resetCallReactions();
}

/** A reaction the window holding the room drew. Taken only by a window that
 *  has no room of its own and a host to speak for: a second browser tab is not
 *  in the call and draws nothing of it. Exported for tests. */
export function applyRelayedReaction(raw: any, here: { hasRoom: boolean; remote: boolean } = { hasRoom: hasCallReactionRoom(), remote: voiceHostElsewhere() }): void {
  if (here.hasRoom || !here.remote) return;
  if (!raw || typeof raw !== "object" || !isCallReactionEmoji(raw.emoji)) return;
  if (typeof raw.id !== "string" || typeof raw.identity !== "string" || !raw.id || !raw.identity) return;
  const name = typeof raw.name === "string" ? raw.name : "";
  // This window's clock: the float starts when it gets here. The host's own
  // is this window's person's own: one person, one desktop app.
  drawCallReaction({ id: raw.id, identity: raw.identity, name, emoji: raw.emoji, at: Date.now(), ...(raw.mine === true && { mine: true }) });
}

/** A remote's person tapped an emoji: the window holding the room says it,
 *  under its own pace gate, and every other window lets it pass. Exported for
 *  tests. */
export function applyRelayedAsk(emoji: unknown, hasRoom = hasCallReactionRoom()): boolean {
  return hasRoom && isCallReactionEmoji(emoji) && sendCallReactionToRoom(emoji);
}

/**
 * React, from any window. The one holding the room draws it on my own face
 * and says it to everyone else; a remote hands it to that window, which
 * relays it back. False when it did not go: no call, or my own pace gate.
 */
export function sendCallReaction(emoji: CallReactionEmoji, now = Date.now()): boolean {
  if (!isCallReactionEmoji(emoji)) return false;
  if (hasCallReactionRoom()) return sendCallReactionToRoom(emoji, now);
  if (!voiceHostElsewhere()) return false;
  relay()?.postMessage({ ask: emoji });
  return true;
}

// ── the number keys ───────────────────────────────────────────────────────

/** A key press that belongs to something being typed into, to a region that
 *  owns its plain keys, or to a dialog open over the stage (focus is held
 *  inside one while it is up). */
function typingInto(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  if (el.isContentEditable) return true;
  return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [data-owns-keys], [data-review-region="active"], [aria-modal="true"]');
}

/**
 * The reaction a key press sends, or null: a bare 1 to 8 that nothing else
 * has a claim on. Pure, for tests.
 */
export function reactionForKeyEvent(e: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target: EventTarget | null;
}): CallReactionEmoji | null {
  // The key first: a key that is no reaction (every letter typed into the
  // stage's chat) never looks at the DOM.
  const emoji = callReactionForKey(e.key);
  if (!emoji || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return null;
  return typingInto(e.target) ? null : emoji;
}

// ── the tray ──────────────────────────────────────────────────────────────

/** How far a tray centred on `center` slides to stay `margin` inside a
 *  viewport: 0 when it already fits. A tray wider than the page hugs the left
 *  margin. */
export function trayShift(center: number, width: number, viewport: number, margin = 8): number {
  const min = margin + width / 2;
  const max = Math.max(min, viewport - margin - width / 2);
  return Math.round(Math.min(Math.max(center, min), max) - center);
}

// Dev console seam (like window.__callCursors): put a teammate's reaction on
// screen so the motion can be designed without a second participant.
if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
  (window as any).__callReactions = {
    show: (identity: string, name: string, emoji: CallReactionEmoji) =>
      drawCallReaction({ id: newCallReactionId(), identity, name, emoji, at: Date.now() }),
    send: sendCallReaction,
    reset: resetCallReactions,
    get: getCallReactions,
  };
}
