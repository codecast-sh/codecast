// One voice at a time across this browser's windows: a press in one window
// takes the voice and the others stop (a BroadcastChannel). Where there is no
// channel each window keeps its own player.

const CHANNEL = "codecast.readAloud";

type Slot = {
  channel: BroadcastChannel | null | undefined;
  id: string;
  onClaim: (() => void) | null;
};
const slot: Slot = { channel: undefined, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`, onClaim: null };

function open(): BroadcastChannel | null {
  if (slot.channel !== undefined) return slot.channel;
  try {
    const ch = new BroadcastChannel(CHANNEL);
    ch.onmessage = (e) => {
      const m = e.data;
      if (m && typeof m === "object" && typeof m.claim === "string" && m.claim !== slot.id) slot.onClaim?.();
    };
    slot.channel = ch;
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

/** This window's read starts: the others stop. */
export function claimVoiceAcrossWindows(): void {
  try {
    open()?.postMessage({ claim: slot.id });
  } catch {}
}
