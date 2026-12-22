// This window's one Read aloud player. Every button, the reply watcher and the
// things that must silence it (leaving the conversation, dictation, a huddle)
// go through here, so there is never a second voice in the window, and
// crossWindow keeps it to one across windows.
import { createReadAloud, READ_ALOUD_IDLE, type ReadAloud, type ReadAloudRequest, type ReadAloudState } from "@codecast/shared/contracts/readAloudPlayer";
import { dictationRunning } from "@codecast/shared/contracts/dictation";
import { getWalkieStatus, walkieCallState } from "../calls/walkie";
import { microphoneBusyElsewhere, microphoneBusyHere, onMicrophoneClaimed } from "../dictation/crossWindow";
import { claimVoiceAcrossWindows, listenForClaims, releaseVoiceAcrossWindows, voiceHeldElsewhere } from "./crossWindow";
import { webReadAloudHost, type ConvexAction } from "./host";
import { placeShown } from "./place";

/** Where a read was asked for: its conversation, and the element it was pressed in (none for a new reply). */
type Place = { conversationId: string; owner: Element | null };

/** The window's player and what it is reading for. A plain holder: each browser window loads its own copy. */
const slot: {
  player: ReadAloud | null;
  convex: ConvexAction | null;
  /** The place of each message read or waiting to be, by message id: one request, one place. */
  places: Map<string, Place>;
  /** The message whose press took the voice from the other windows. */
  pressed: string | null;
} = {
  player: null,
  convex: null,
  places: new Map(),
  pressed: null,
};

/** The one line shown when a huddle is on: a reply is never spoken over a call. */
export const READ_ALOUD_CALL_BUSY = "Not during a huddle";

/** The one line shown when dictation has the microphone open: a reply is never read into it. */
export const READ_ALOUD_DICTATING = "Not while dictating";

/** The one line shown when anything else has the microphone open (a recording, a voice message, another window). */
export const READ_ALOUD_MIC_BUSY = "Not while the microphone is in use";

/** Whether the person is in a huddle here: connecting or connected, muted or not. */
export function readAloudCallBusy(): boolean {
  const phase = walkieCallState().phase;
  return phase === "connecting" || phase === "connected";
}

/** Why a voice may not start now (a huddle, an open microphone), as the line to show, or null. */
export function readAloudBusy(): string | null {
  if (readAloudCallBusy()) return READ_ALOUD_CALL_BUSY;
  if (dictationRunning()) return READ_ALOUD_DICTATING;
  if (microphoneBusyHere() || getWalkieStatus().sending) return READ_ALOUD_MIC_BUSY;
  return null;
}

/** The same, and the other windows asked: before a message starts, and before each chunk of it here. */
async function readAloudBusyAnywhere(first: boolean): Promise<string | null> {
  return readAloudBusy() ?? (first && (await microphoneBusyElsewhere()) ? READ_ALOUD_MIC_BUSY : null);
}

function player(): ReadAloud {
  if (slot.player) return slot.player;
  const p = createReadAloud(webReadAloudHost(() => slot.convex, readAloudBusyAnywhere));
  slot.player = p;
  p.subscribe((s) => {
    if (s.phase !== "idle") return;
    slot.places.clear();
    // The pressed read is over: the other windows may read new replies again.
    if (slot.pressed) releaseVoiceAcrossWindows();
    slot.pressed = null;
  });
  listenForClaims(() => slot.player?.stop());
  // Any window opening a microphone (dictation, a recording, a call, a voice message) ends the read.
  onMicrophoneClaimed(() => slot.player?.stop());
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

type Asked = ReadAloudRequest & { conversationId: string; owner?: Element | null };

/** Read this message now. Returns the line to show when it may not start, else null. */
export function startReadAloud(req: Asked): string | null {
  const busy = readAloudBusy();
  if (busy) return busy;
  const { conversationId, owner, ...rest } = req;
  const p = player();
  slot.places.clear();
  slot.places.set(req.messageId, { conversationId, owner: owner ?? null });
  slot.pressed = req.messageId;
  p.start({ ...rest, scope: conversationId });
  // A press takes the voice from the other windows. (Only a press does.)
  claimVoiceAcrossWindows();
  return null;
}

/** A new reply, after what plays now. Silently nothing during a huddle, an open microphone, or another window's pressed read. */
export function enqueueReadAloud(req: Asked): void {
  if (readAloudBusy() || voiceHeldElsewhere()) return;
  const { conversationId, owner, ...rest } = req;
  const p = player();
  if (!slot.places.has(req.messageId)) slot.places.set(req.messageId, { conversationId, owner: owner ?? null });
  p.enqueue({ ...rest, scope: conversationId });
}

export function stopReadAloud(): void {
  slot.player?.stop();
}

/**
 * What is on screen changed. The voice goes on while the message it reads is
 * in a conversation that is shown (a pane, the open conversation) or in the
 * place it was pressed in (still attached and not hidden). Else it stops.
 */
export function stopReadAloudUnlessFor(shown: readonly string[]): void {
  const p = slot.player;
  if (!p || p.state.phase === "idle") return;
  const place = p.state.messageId ? slot.places.get(p.state.messageId) : undefined;
  if (place && (shown.includes(place.conversationId) || (place.owner && placeShown(place.owner)))) return;
  p.stop();
}

/** For tests: forget the player and what it remembers about the vendor. */
export function _resetReadAloudForTests(): void {
  slot.player?.stop();
  slot.player = null;
  slot.places.clear();
  slot.pressed = null;
}
