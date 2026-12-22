// This window's one Read aloud player. Every button, the reply watcher and the
// things that must silence it (leaving the conversation, dictation, a huddle)
// go through here, so there is never a second voice in the window, and
// crossWindow keeps it to one across windows.
import { createReadAloud, READ_ALOUD_IDLE, type ReadAloud, type ReadAloudRequest, type ReadAloudState } from "@codecast/shared/contracts/readAloudPlayer";
import { walkieCallState } from "../calls/walkie";
import { claimVoiceAcrossWindows, listenForClaims } from "./crossWindow";
import { webReadAloudHost, type ConvexAction } from "./host";

/** The window's player and what it is reading for. A plain holder: each browser window loads its own copy. */
const slot: {
  player: ReadAloud | null;
  convex: ConvexAction | null;
  conversationId: string | null;
  claimed: string | null;
  /** Read aloud buttons on screen, by conversation: a conversation is open while it has one. */
  surfaces: Record<string, number>;
  surfaceListeners: Set<() => void>;
} = {
  player: null,
  convex: null,
  conversationId: null,
  claimed: null,
  surfaces: {},
  surfaceListeners: new Set(),
};

/** The one line shown when a huddle is on: a reply is never spoken over a call. */
export const READ_ALOUD_CALL_BUSY = "Not during a huddle";

/** Whether the person is in a huddle here: connecting or connected, muted or not. */
export function readAloudCallBusy(): boolean {
  const phase = walkieCallState().phase;
  return phase === "connecting" || phase === "connected";
}

function player(): ReadAloud {
  if (slot.player) return slot.player;
  const p = createReadAloud(webReadAloudHost(() => slot.convex));
  slot.player = p;
  p.subscribe((s) => {
    if (s.phase === "idle") slot.claimed = null;
    // A message starting here takes the voice from the other windows.
    else if (s.messageId && s.messageId !== slot.claimed) {
      slot.claimed = s.messageId;
      claimVoiceAcrossWindows();
    }
  });
  listenForClaims(() => slot.player?.stop());
  return p;
}

export function bindReadAloudConvex(convex: ConvexAction | null): void {
  slot.convex = convex;
}

export function readAloudState(): ReadAloudState {
  return slot.player?.state ?? READ_ALOUD_IDLE;
}

export function subscribeReadAloud(fn: () => void): () => void {
  return player().subscribe(fn);
}

/** Read this message now. Returns the line to show when it may not start, else null. */
export function startReadAloud(req: ReadAloudRequest & { conversationId: string }): string | null {
  if (readAloudCallBusy()) return READ_ALOUD_CALL_BUSY;
  slot.conversationId = req.conversationId;
  player().start(req);
  return null;
}

/** A new reply, after what plays now. Silently nothing during a huddle. */
export function enqueueReadAloud(req: ReadAloudRequest & { conversationId: string }): void {
  if (readAloudCallBusy()) return;
  slot.conversationId = req.conversationId;
  player().enqueue(req);
}

export function stopReadAloud(): void {
  slot.player?.stop();
}

/** The person left the conversation the voice is reading for. */
export function stopReadAloudUnlessFor(conversationId: string | null): void {
  if (slot.conversationId !== conversationId) slot.player?.stop();
}

/** Settle time before leaving a conversation stops the voice: a list re-mounting its rows is not leaving. */
const LEAVE_GRACE_MS = 400;

/** A Read aloud button of this conversation is on screen. Returns its release. */
export function openReadAloudSurface(conversationId: string): () => void {
  slot.surfaces[conversationId] = (slot.surfaces[conversationId] ?? 0) + 1;
  for (const fn of [...slot.surfaceListeners]) fn();
  return () => {
    slot.surfaces[conversationId] = (slot.surfaces[conversationId] ?? 1) - 1;
    for (const fn of [...slot.surfaceListeners]) fn();
    // The last row of the conversation went: the view was left. The voice goes too.
    setTimeout(() => {
      if ((slot.surfaces[conversationId] ?? 0) <= 0 && slot.conversationId === conversationId) slot.player?.stop();
    }, LEAVE_GRACE_MS);
  };
}

/** Whether a conversation is open here (one of its Read aloud buttons is drawn). */
export function readAloudSurfaceOpen(conversationId: string | null | undefined): boolean {
  return !!conversationId && (slot.surfaces[conversationId] ?? 0) > 0;
}

export function subscribeReadAloudSurfaces(fn: () => void): () => void {
  slot.surfaceListeners.add(fn);
  return () => slot.surfaceListeners.delete(fn);
}

/** For tests: forget the player, what it remembers about the vendor, and the open surfaces. */
export function _resetReadAloudForTests(): void {
  slot.player?.stop();
  slot.player = null;
  slot.claimed = null;
  slot.conversationId = null;
  slot.surfaces = {};
}
