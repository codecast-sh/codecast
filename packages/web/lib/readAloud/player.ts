// This window's one Read aloud player. Every button and the things that must
// silence it (leaving the conversation, dictation, a huddle) go through here,
// so there is never a second voice in the window, and crossWindow keeps it to
// one across windows.
import { createReadAloud, READ_ALOUD_IDLE, type ReadAloud, type ReadAloudRequest, type ReadAloudState } from "@codecast/shared/contracts/readAloudPlayer";
import { dictationRunning } from "@codecast/shared/contracts/dictation";
import { getWalkieStatus, walkieCallState } from "../calls/walkie";
import { DICTATION_RECORDING_BUSY, holdsMicrophoneAgainstSpeechWhile, microphoneBusyElsewhere, microphoneBusyForSpeech, onMicrophoneClaimed } from "../dictation/crossWindow";
import { claimVoiceAcrossWindows, holdVoiceAcrossWindows, listenForClaims, releaseVoiceAcrossWindows, voiceHeldElsewhere } from "./crossWindow";
import { webReadAloudHost, type ConvexAction } from "./host";
import { placeShowsConversation, placeShown } from "./place";

/** Where a read was asked for: its conversation, and the element it was pressed in. */
type Place = { conversationId: string; owner: Element | null };
/** The same as it is kept: the id is asked for each time, because a session made here (a fork) gets its real one while it is read. */
type HeldPlace = { idNow: () => string; owner: Element | null };

/** The window's player and what it is reading for. A plain holder: each browser window loads its own copy. */
const slot: {
  player: ReadAloud | null;
  convex: ConvexAction | null;
  /** Where the message being read was asked for. */
  place: HeldPlace | null;
  /** This window told the others that it reads: they are told when it is over. */
  announced: boolean;
  /** The read now playing is a new reply read by itself. */
  auto: boolean;
  /** The read now playing has been heard: a clip or the device's voice was started for it. */
  heard: boolean;
} = {
  player: null,
  convex: null,
  place: null,
  announced: false,
  auto: false,
  heard: false,
};

/** The one line shown when a huddle is on: a reply is never spoken over a call. */
export const READ_ALOUD_CALL_BUSY = "Not during a huddle";

/** The one line shown when dictation has the microphone open: a reply is never read into it. */
export const READ_ALOUD_DICTATING = "Not while dictating";

/** The one line shown when anything else has the microphone open (a recording, a voice message, another window). */
export const READ_ALOUD_MIC_BUSY = "Not while the microphone is in use";

// A hold-to-talk message being sent here has the microphone: a read pressed in another window is refused.
holdsMicrophoneAgainstSpeechWhile(() => (getWalkieStatus().sending ? DICTATION_RECORDING_BUSY : null));

/** Whether the person is in a huddle here: connecting or connected, muted or not. */
function readAloudCallBusy(): boolean {
  const phase = walkieCallState().phase;
  return phase === "connecting" || phase === "connected";
}

/** Why a voice may not start now (a huddle, an open microphone), as the line to show, or null. */
export function readAloudBusy(): string | null {
  if (readAloudCallBusy()) return READ_ALOUD_CALL_BUSY;
  if (dictationRunning()) return READ_ALOUD_DICTATING;
  if (microphoneBusyForSpeech()) return READ_ALOUD_MIC_BUSY;
  return null;
}

/** The same, and the other windows asked: before a message starts, and before each chunk of it here. */
async function readAloudBusyAnywhere(first: boolean): Promise<string | null> {
  return readAloudBusy() ?? (first && (await microphoneBusyElsewhere(true)) ? READ_ALOUD_MIC_BUSY : null);
}

function player(): ReadAloud {
  if (slot.player) return slot.player;
  const p = createReadAloud(webReadAloudHost(() => slot.convex, readAloudBusyAnywhere, () => (slot.heard = true)));
  slot.player = p;
  p.subscribe((s) => {
    if (s.phase === "idle") {
      slot.place = null;
      slot.auto = false;
      slot.heard = false;
      if (slot.announced) {
        slot.announced = false;
        releaseVoiceAcrossWindows();
      }
    }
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

/** `idNow`: the id the conversation has by now, for one pressed under a temporary id. */
type Asked = ReadAloudRequest & { conversationId: string; idNow?: () => string; owner?: Element | null };

/** Read this message now. Returns the line to show when it may not start, else null. */
export function startReadAloud(req: Asked): string | null {
  const busy = readAloudBusy();
  if (busy) return busy;
  const { conversationId, idNow, owner, ...rest } = req;
  const p = player();
  slot.place = { idNow: idNow ?? (() => conversationId), owner: owner ?? null };
  p.start({ ...rest, scope: conversationId });
  slot.auto = false;
  slot.heard = false;
  slot.announced = true;
  claimVoiceAcrossWindows();
  return null;
}

/**
 * A new reply, read by itself. It never cuts a read that plays here, and it
 * waits while another window's read plays or this window's microphone is open:
 * false when it did not start (the caller lets go of the reply). Nothing of it
 * is shown when it fails.
 */
export function startAutoReadAloud(req: Asked): boolean {
  if (readAloudBusy() || voiceHeldElsewhere()) return false;
  // A read pressed while this one asked for its right keeps its own place.
  if (player().state.phase !== "idle") return false;
  const { conversationId, idNow, owner, ...rest } = req;
  slot.place = { idNow: idNow ?? (() => conversationId), owner: owner ?? null };
  if (!player().startAuto({ ...rest, scope: conversationId })) {
    slot.place = null;
    return false;
  }
  slot.auto = true;
  slot.announced = true;
  holdVoiceAcrossWindows();
  return true;
}

/** Whether the read now playing is a new reply read by itself (turning that off ends it). */
export function readAloudIsAuto(): boolean {
  return slot.auto && (slot.player?.state.phase ?? "idle") !== "idle";
}

/** The window was hidden: a new reply that is still loading must not begin to speak there. One that is being heard goes on, and so does a read someone pressed. */
export function stopUnheardAutoRead(): void {
  if (readAloudIsAuto() && !slot.heard) slot.player?.stop();
}

/** Where the message being read was asked for, or null when nothing plays. */
export function readAloudPlace(): Readonly<Place> | null {
  return slot.place && { conversationId: slot.place.idNow(), owner: slot.place.owner };
}

export function stopReadAloud(): void {
  slot.player?.stop();
}

/**
 * What is on screen changed. The voice goes on while the message it reads is
 * in a conversation that is shown (a pane, the open conversation) or in the
 * place it was pressed in (still attached, not hidden, and still drawing that
 * conversation: the inbox reuses the element for the next session). Else it
 * stops, and nothing it had asked for is played.
 */
export function stopReadAloudUnlessFor(shown: readonly string[]): void {
  const p = slot.player;
  if (!p || p.state.phase === "idle") return;
  const place = readAloudPlace();
  if (place && (shown.includes(place.conversationId) || (place.owner && placeShown(place.owner) && placeShowsConversation(place.owner, place.conversationId)))) return;
  p.stop();
}

/** For tests: forget the player and what it remembers about the vendor. */
export function _resetReadAloudForTests(): void {
  slot.player?.stop();
  slot.player = null;
  slot.place = null;
  slot.announced = false;
  slot.auto = false;
  slot.heard = false;
}
