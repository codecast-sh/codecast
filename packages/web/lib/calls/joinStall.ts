import { useInboxStore } from "../../store/inboxStore";

/** Longer than an ordinary join by a wide margin. */
export const JOIN_STALLED_MS = 5_000;
let stall: { roomKey: string | null; timer: ReturnType<typeof setTimeout> } | null = null;

// A request made while the connection is down waits for it without a word, so
// a join on bad WiFi read "Joining" for as long as the person would watch it.
// Every way into a call passes through these phases, so callManager runs this
// on each write to the call slice.
export function watchStall(): void {
  const { call, setCallState } = useInboxStore.getState();
  const waiting = call.phase === "connecting" || call.phase === "ringing_out";
  if (waiting && stall?.roomKey === call.roomKey) return;
  if (stall) clearTimeout(stall.timer);
  stall = waiting ? { roomKey: call.roomKey, timer: setTimeout(() => setCallState({ stalled: true }), JOIN_STALLED_MS) } : null;
  if (call.stalled) setCallState({ stalled: false });
}
