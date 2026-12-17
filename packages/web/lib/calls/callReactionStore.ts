// Emoji reactions in a call: the list this app is drawing, and the room that
// feeds it.
//
// The set, the wire shape and the folds are @codecast/shared/contracts
// callReactions. This is the store over them, in the shape of callCursors
// beside it: one module level list, fed by the room's data channel, read
// through useSyncExternalStore. The web app and the phone both run it, so it
// imports nothing of either (the phone's bundle reaches this file; relative
// imports only). What only the web has, the desktop's other windows and the
// number keys, is callReactions.ts on top of it.
//
// A reaction is drawn on whoever sent it, so the list is keyed by LiveKit
// identity and every surface that draws a person (a stage tile, a face in the
// header row, the float, a tile on the phone) asks for that person's own.

import { useSyncExternalStore } from "react";
import type { Room, RemoteParticipant } from "livekit-client";
import { ConnectionState, RoomEvent } from "livekit-client";
import {
  CALL_REACTION_TOPIC,
  NO_CALL_REACTIONS,
  applyCallReaction,
  callReactionBadge,
  decodeCallReaction,
  encodeCallReaction,
  expireCallReactions,
  isCallReactionEmoji,
  newCallReactionId,
  nextCallReactionExpiryAt,
  paceCallReaction,
  type CallReaction,
  type CallReactionBadge,
  type CallReactionEmoji,
  type CallReactionState,
} from "@codecast/shared/contracts/callReactions";
import { callSpeakerName } from "@codecast/shared/contracts";

type Listener = () => void;

let state: CallReactionState = NO_CALL_REACTIONS;
const listeners = new Set<Listener>();
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

function setState(next: CallReactionState) {
  if (next === state) return;
  state = next;
  for (const l of listeners) l();
  armExpiry();
}

function armExpiry() {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  const at = nextCallReactionExpiryAt(state);
  if (at === null) return;
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    setState(expireCallReactions(state, Date.now()));
  }, Math.max(0, at - Date.now()) + 16);
}

/** What the app on top wants to hear of: a surface started reading, a
 *  reaction was drawn here, and this app's room went away (the web tells its
 *  other windows both). */
export const callReactionHooks: {
  subscribed: (() => void) | null;
  shown: ((r: CallReaction) => void) | null;
  bound: (() => void) | null;
  unbound: (() => void) | null;
} = {
  subscribed: null,
  shown: null,
  bound: null,
  unbound: null,
};

/** One more on the list. What has already run its time goes first: a timer
 *  held back in a background tab must not let a clap from a minute ago count
 *  in the run that starts now. */
function fold(r: CallReaction): CallReactionState {
  return applyCallReaction(expireCallReactions(state, r.at), r);
}

export function subscribeCallReactions(fn: Listener): () => void {
  callReactionHooks.subscribed?.();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getCallReactions(): CallReactionState {
  return state;
}

export function resetCallReactions() {
  setState(NO_CALL_REACTIONS);
}

/** Draw one that did not come from this app's own room (a relay, a test). */
export function drawCallReaction(r: CallReaction): void {
  setState(fold(r));
}

/** Draw one from this app's room, and say so to whoever is listening. */
function show(r: CallReaction) {
  const next = fold(r);
  // Folding can drop the expired and still refuse this one (a repeat).
  const drawn = next.includes(r);
  setState(next);
  if (drawn) callReactionHooks.shown?.(r);
}

// ── the room ──────────────────────────────────────────────────────────────

let boundRoom: Room | null = null;
/** What each sender has been let through lately (paceCallReaction). */
const heard = new Map<string, number[]>();
let sent: number[] = [];

/** The bound room has been up, so "disconnected" now means it ended rather
 *  than that it has not connected yet. */
let boundWasUp = false;

/**
 * The room reactions go to, if it is still one. A leave strips a room's
 * listeners before it disconnects (callManager.teardownMedia), so the store
 * never hears Disconnected for it and nobody is asked to remember to tell it:
 * a room that was up and is disconnected is let go of here, the next time
 * anything asks.
 */
function liveRoom(): Room | null {
  if (boundRoom && boundWasUp && boundRoom.state === ConnectionState.Disconnected) unbindCallReactions(boundRoom);
  return boundRoom;
}

/** Whether this app holds the room reactions go to. */
export function hasCallReactionRoom(): boolean {
  return !!liveRoom();
}

/** Receive the room's reactions. Called once per Room, where it is made; the
 *  handlers die with the room. */
export function bindCallReactions(room: Room): void {
  // One room at a time: the last one's reactions do not follow into this one.
  if (boundRoom && boundRoom !== room) unbindCallReactions(boundRoom);
  boundRoom = room;
  boundWasUp = false;
  callReactionHooks.bound?.();
  room.on(RoomEvent.ConnectionStateChanged, () => {
    if (boundRoom === room) boundWasUp = true;
  });
  room.on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (topic !== CALL_REACTION_TOPIC || !participant) return;
    const msg = decodeCallReaction(payload);
    if (!msg) return;
    // A repeat of one already drawn is nothing, and costs its sender nothing.
    if (state.some((x) => x.id === msg.id && x.identity === participant.identity)) return;
    const now = Date.now();
    // One participant cannot bury the stage, whatever their client sends.
    const pace = paceCallReaction(heard.get(participant.identity) ?? [], now);
    heard.set(participant.identity, pace.recent);
    if (!pace.ok) return;
    show({
      id: msg.id,
      identity: participant.identity,
      // The name the room knows them by, a guest marked as one (callSpeakerName).
      name: callSpeakerName(participant.identity, participant.name),
      emoji: msg.e,
      at: now,
    });
  });
  room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
    heard.delete(p.identity);
  });
  room.on(RoomEvent.Disconnected, () => unbindCallReactions(room));
}

/** The room is gone: nothing of it stays on screen and nothing more is sent
 *  to it. A drop arrives through Disconnected, a deliberate leave through
 *  liveRoom or the next bind; a teardown that knows may also say so itself. */
export function unbindCallReactions(room: Room | null): void {
  if (!room || boundRoom !== room) return;
  boundRoom = null;
  heard.clear();
  sent = [];
  resetCallReactions();
  callReactionHooks.unbound?.();
}

/**
 * React. Drawn on my own face at once (the room does not echo my data back)
 * and said to everyone else. False when it did not go: no call, or my own
 * pace gate.
 */
export function sendCallReactionToRoom(emoji: CallReactionEmoji, now = Date.now()): boolean {
  if (!isCallReactionEmoji(emoji)) return false;
  const room = liveRoom();
  if (!room) return false;
  const pace = paceCallReaction(sent, now);
  sent = pace.recent;
  if (!pace.ok) return false;
  const me = room.localParticipant;
  const id = newCallReactionId();
  show({ id, identity: me.identity, name: callSpeakerName(me.identity, me.name), emoji, at: now, mine: true });
  void me
    .publishData(encodeCallReaction({ t: "reaction", e: emoji, id }), { reliable: true, topic: CALL_REACTION_TOPIC })
    .catch(() => {
      // A room mid teardown drops it; a reaction is not worth a retry.
    });
  return true;
}

// ── reading ───────────────────────────────────────────────────────────────

/** Every reaction on screen, oldest first. For the surface that floats them. */
export function useCallReactions(): CallReactionState {
  return useSyncExternalStore(subscribeCallReactions, getCallReactions, () => NO_CALL_REACTIONS);
}

// One badge object per person per list, so a face that asks for its own
// re-renders only when its own changes.
let badgeFor: CallReactionState = NO_CALL_REACTIONS;
const badges = new Map<string, CallReactionBadge | null>();

export function getCallReactionBadge(identity: string): CallReactionBadge | null {
  if (badgeFor !== state) {
    const prev = new Map(badges);
    badges.clear();
    badgeFor = state;
    // A person whose badge did not move keeps the same object.
    for (const [id, was] of prev) {
      const now = callReactionBadge(state, id);
      if (was && now && was.id === now.id && was.count === now.count && was.at === now.at && was.emoji === now.emoji) badges.set(id, was);
    }
  }
  if (!badges.has(identity)) badges.set(identity, callReactionBadge(state, identity));
  return badges.get(identity) ?? null;
}

/** What is pinned to one person: their latest reaction and its run count. */
export function useCallReactionBadge(identity: string | null | undefined): CallReactionBadge | null {
  return useSyncExternalStore(
    subscribeCallReactions,
    () => (identity ? getCallReactionBadge(identity) : null),
    () => null,
  );
}

// One list per person per state, and the same array while their own did not
// change, so a tile re-renders for its own person's reactions and no other's.
let ownFor: CallReactionState = NO_CALL_REACTIONS;
const own = new Map<string, CallReactionState>();

export function getCallReactionsOf(identity: string): CallReactionState {
  if (ownFor !== state) {
    const prev = new Map(own);
    own.clear();
    ownFor = state;
    for (const [id, was] of prev) {
      const now = state.filter((r) => r.identity === id);
      if (!now.length) continue;
      own.set(id, now.length === was.length && now.every((r, i) => r === was[i]) ? was : now);
    }
  }
  let mine = own.get(identity);
  if (!mine) {
    const now = state.filter((r) => r.identity === identity);
    mine = now.length ? now : NO_CALL_REACTIONS;
    own.set(identity, mine);
  }
  return mine;
}

/** One person's reactions still on screen, oldest first. */
export function useCallReactionsOf(identity: string | null | undefined): CallReactionState {
  return useSyncExternalStore(
    subscribeCallReactions,
    () => (identity ? getCallReactionsOf(identity) : NO_CALL_REACTIONS),
    () => NO_CALL_REACTIONS,
  );
}
