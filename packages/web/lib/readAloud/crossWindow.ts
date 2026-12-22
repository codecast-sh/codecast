// One voice at a time across this browser's windows. A press in one window
// takes the voice and the others stop (a BroadcastChannel); a new reply that
// two visible windows would both read is read by one (a Web Lock per reply).
// Where either is missing each window keeps its own rules.

const CHANNEL = "codecast.readAloud";
/** How long a window keeps a reply's lock: well past when another window's watcher could settle on it. */
const LOCK_HOLD_MS = 120_000;

type Slot = { channel: BroadcastChannel | null | undefined; id: string; onClaim: (() => void) | null };
const slot: Slot = { channel: undefined, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`, onClaim: null };

function open(): BroadcastChannel | null {
  if (slot.channel !== undefined) return slot.channel;
  try {
    const ch = new BroadcastChannel(CHANNEL);
    ch.onmessage = (e) => {
      if (e.data && typeof e.data === "object" && e.data.claim && e.data.claim !== slot.id) slot.onClaim?.();
    };
    slot.channel = ch;
  } catch {
    slot.channel = null;
  }
  return slot.channel;
}

/** `onClaim` runs when another window starts reading: stop here. */
export function listenForClaims(onClaim: () => void): void {
  slot.onClaim = onClaim;
  open();
}

/** This window starts reading: the others stop. */
export function claimVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ claim: slot.id });
  } catch {}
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
