import { useSyncExternalStore } from "react";

// A question card that sent its answer reads "Sent" until the call has a result. When the daemon refuses the answer
// (it came too late, or another dialog covered the question: a subagent's permission), the call stays open and no
// result ever arrives, so the card read "Sent" until a reload. The refusal's own row names the call
// (LateAnswerNotice.call); a card that sent before it is open again.

const sentAt = new Map<string, number>();
const refusedAt = new Map<string, number>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** The card of `call` sent its answer now. */
export function noteCallSent(call: string, at: number = Date.now()): void {
  sentAt.set(call, at);
  emit();
}

/** The daemon said at `at` that the answer for `call` was not pressed. */
export function noteCallRefused(call: string, at: number): void {
  if ((refusedAt.get(call) ?? -1) >= at) return;
  refusedAt.set(call, at);
  emit();
}

/** Whether the answer sent for `call` was refused after it was sent, so its card is open again. */
export function useRefusedAfterSend(call: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => { const refused = refusedAt.get(call); return refused !== undefined && refused >= (sentAt.get(call) ?? 0); },
    () => false,
  );
}

export function resetLateRefusalsForTest(): void {
  sentAt.clear();
  refusedAt.clear();
  emit();
}
