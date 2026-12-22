// One voice at a time across this browser's windows. A press in one window
// takes the voice and the others stop (a BroadcastChannel); a new reply that
// two visible windows would both read is read by one (a Web Lock per reply).
// Only a press takes the voice: a new reply read in one window waits while
// another window's pressed read goes on. Where either is missing each window
// keeps its own rules.

const CHANNEL = "codecast.readAloud";
/** How long a window keeps a reply's lock: well past when another window's watcher could settle on it. */
const LOCK_HOLD_MS = 120_000;
/** A pressed read elsewhere that never said it ended (a closed window) is forgotten after this. */
const HELD_MS = 10 * 60_000;

type Slot = {
  channel: BroadcastChannel | null | undefined;
  id: string;
  onClaim: (() => void) | null;
  /** The window whose pressed read is playing, and since when. */
  held: { by: string; at: number } | null;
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
        slot.held = { by: m.claim, at: Date.now() };
        slot.onClaim?.();
      } else if (typeof m.release === "string" && slot.held?.by === m.release) slot.held = null;
    };
    slot.channel = ch;
  } catch {
    slot.channel = null;
  }
  return slot.channel;
}

/** `onClaim` runs when another window starts a pressed read: stop here. */
export function listenForClaims(onClaim: () => void): void {
  slot.onClaim = onClaim;
  open();
}

/** This window's pressed read starts: the others stop. */
export function claimVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ claim: slot.id });
  } catch {}
}

/** This window's pressed read is over: the others may read new replies again. */
export function releaseVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ release: slot.id });
  } catch {}
}

/** Whether another window is playing a read someone pressed: a new reply waits. */
export function voiceHeldElsewhere(): boolean {
  return !!slot.held && Date.now() - slot.held.at < HELD_MS;
}

/**
 * The right to read one new reply aloud, or null when another window holds it.
 * Without Web Locks every window reads its own.
 */
export function claimReply(messageId: string): Promise<boolean> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    locks
      .request(`codecast.readAloud.reply:${messageId}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return undefined;
        }
        resolve(true);
        return new Promise<void>((release) => setTimeout(release, LOCK_HOLD_MS));
      })
      .catch(() => resolve(true));
  });
}
