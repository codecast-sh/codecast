// One voice at a time across this browser's windows: a press in one window
// takes the voice and the others stop (a BroadcastChannel). Where there is no
// channel each window keeps its own player.

import { CLOCK_SKEW_MS, REPLY_FRESH_MS } from "@codecast/shared/contracts/readAloudReply";

const CHANNEL = "codecast.readAloud";
/** How long a window keeps a reply's lock: as long as another window could still take the reply for new, or a long read would be read again there. */
export const REPLY_LOCK_MS = REPLY_FRESH_MS + CLOCK_SKEW_MS;
/** A read elsewhere that never said it ended (a closed window) is forgotten after this. */
const HELD_MS = 10 * 60_000;
/** A tab from before new replies were read says when its read starts and never when it ends: it is waited for this long. */
const CLAIMED_MS = 60_000;

type Slot = {
  channel: BroadcastChannel | null | undefined;
  id: string;
  onClaim: (() => void) | null;
  /** The window whose read is playing, and until when that is believed. */
  held: { by: string; until: number } | null;
};
const slot: Slot = { channel: undefined, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`, onClaim: null, held: null };

function open(): BroadcastChannel | null {
  if (slot.channel !== undefined) return slot.channel;
  try {
    const ch = new BroadcastChannel(CHANNEL);
    ch.onmessage = (e) => {
      const m = e.data;
      if (!m || typeof m !== "object") return;
      if (typeof m.claim === "string" && m.claim !== slot.id) {
        slot.held = { by: m.claim, until: Date.now() + CLAIMED_MS };
        slot.onClaim?.();
      } else if (typeof m.hold === "string" && m.hold !== slot.id) slot.held = { by: m.hold, until: Date.now() + HELD_MS };
      else if (typeof m.release === "string" && slot.held?.by === m.release) slot.held = null;
    };
    slot.channel = ch;
    // A window closed in the middle of a read never says it ended: say it for the window.
    if (typeof window !== "undefined") window.addEventListener("pagehide", releaseVoiceAcrossWindows);
  } catch {
    slot.channel = null;
  }
  return slot.channel;
}

/** `onClaim` runs when another window starts a read: stop here. */
export function listenForClaims(onClaim: () => void): void {
  slot.onClaim = onClaim;
  open();
}

/** This window's read starts: the others stop, and wait until it says it is over. */
export function claimVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ claim: slot.id });
  } catch {}
  holdVoiceAcrossWindows();
}

/** This window reads a new reply: the other windows' new replies wait, and nothing of theirs stops. */
export function holdVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ hold: slot.id });
  } catch {}
}

/** This window's read is over: the others may read new replies again. */
export function releaseVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ release: slot.id });
  } catch {}
}

/** Whether another window is playing a read: a new reply waits. */
export function voiceHeldElsewhere(): boolean {
  return !!slot.held && Date.now() < slot.held.until;
}

/**
 * The right to read one new reply aloud: a function that gives it back, or
 * null when another window holds it. It is kept for a while so that no other
 * window reads the reply too; give it back when this window did not read it.
 * Without Web Locks every window reads its own.
 */
export function claimReply(messageId: string): Promise<(() => void) | null> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    locks
      .request(`codecast.readAloud.reply:${messageId}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => {
          const timer = setTimeout(release, REPLY_LOCK_MS);
          resolve(() => {
            clearTimeout(timer);
            release();
          });
        });
      })
      .catch(() => resolve(() => {}));
  });
}
