// This window's one Read aloud player. Every button, the reply watcher and the
// things that must silence it (leaving the conversation, dictation, a huddle)
// go through here, so there is never a second voice in the window, and
// crossWindow keeps it to one across windows.
import { createReadAloud, READ_ALOUD_IDLE, type ReadAloud, type ReadAloudRequest, type ReadAloudState } from "@codecast/shared/contracts/readAloudPlayer";
import { dictationRunning } from "@codecast/shared/contracts/dictation";
import { walkieCallState } from "../calls/walkie";
import { claimVoiceAcrossWindows, listenForClaims } from "./crossWindow";
import { webReadAloudHost, type ConvexAction } from "./host";

/** The window's player and what it is reading for. A plain holder: each browser window loads its own copy. */
const slot: {
  player: ReadAloud | null;
  convex: ConvexAction | null;
  conversationId: string | null;
  claimed: string | null;
} = {
  player: null,
  convex: null,
  conversationId: null,
  claimed: null,
};

/** The one line shown when a huddle is on: a reply is never spoken over a call. */
export const READ_ALOUD_CALL_BUSY = "Not during a huddle";

/** The one line shown when dictation has the microphone open: a reply is never read into it. */
export const READ_ALOUD_DICTATING = "Not while dictating";

/** Whether the person is in a huddle here: connecting or connected, muted or not. */
export function readAloudCallBusy(): boolean {
  const phase = walkieCallState().phase;
  return phase === "connecting" || phase === "connected";
}

/** Why a voice may not start now (a huddle, an open dictation), as the line to show, or null. */
export function readAloudBusy(): string | null {
  if (readAloudCallBusy()) return READ_ALOUD_CALL_BUSY;
  if (dictationRunning()) return READ_ALOUD_DICTATING;
  return null;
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
  const busy = readAloudBusy();
  if (busy) return busy;
  slot.conversationId = req.conversationId;
  player().start({ ...req, scope: req.conversationId });
  return null;
}

/** A new reply, after what plays now. Silently nothing during a huddle or an open dictation. */
export function enqueueReadAloud(req: ReadAloudRequest & { conversationId: string }): void {
  if (readAloudBusy()) return;
  slot.conversationId = req.conversationId;
  player().enqueue({ ...req, scope: req.conversationId });
}

export function stopReadAloud(): void {
  slot.player?.stop();
}

/** The conversations on screen changed: a voice reading for one that is not shown stops. */
export function stopReadAloudUnlessFor(shown: readonly string[]): void {
  if (slot.player?.state.phase === "idle" || !slot.player) return;
  if (!slot.conversationId || !shown.includes(slot.conversationId)) slot.player.stop();
}

/** For tests: forget the player and what it remembers about the vendor. */
export function _resetReadAloudForTests(): void {
  slot.player?.stop();
  slot.player = null;
  slot.claimed = null;
  slot.conversationId = null;
}
