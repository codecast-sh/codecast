import { useSyncExternalStore } from "react";
import { useWatchEffect } from "../hooks/useWatchEffect";

// Which conversations have a decision docked above their composer, and how to
// open it whole. The docked card (SessionDecisionCard) registers itself while
// it is mounted; a neighbour that names the same ask (the pinned state's `You`
// line, which says "answer the card…") opens it through here instead of
// leaving the person to find the card. Ephemeral UI wiring, never stored.

const openers = new Map<string, () => void>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

/** Registers the card's opener for a conversation; returns the unregister. */
export function registerDecisionOpener(conversationId: string, open: () => void): () => void {
  openers.set(conversationId, open);
  emit();
  return () => {
    if (openers.get(conversationId) !== open) return;
    openers.delete(conversationId);
    emit();
  };
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** The opener of the conversation's docked decision, or null when none is docked. */
export function useDecisionOpener(conversationId: string | undefined): (() => void) | null {
  return useSyncExternalStore(subscribe, () => (conversationId ? openers.get(conversationId) ?? null : null), () => null);
}

// A person who asked for the conversation itself ("Talk to the session", a
// session's name on a decision card) gets the thread, not the decision: the
// card opens folded, or folds if it is already open. The request is the
// person's click, so it does not wait on the ask's message being found.
const threadRequests = new Map<string, number>();
const THREAD_REQUEST_MS = 10_000;

/** Asks the conversation's decision card to stand aside for the thread. */
export function requestThreadView(conversationId: string): void {
  threadRequests.set(conversationId, Date.now());
  emit();
}

/** When the thread was last asked for, while that request is fresh. */
export function threadViewRequestedAt(conversationId: string): number | undefined {
  const at = threadRequests.get(conversationId);
  return at !== undefined && Date.now() - at < THREAD_REQUEST_MS ? at : undefined;
}

/** Folds a mounted card when its conversation's thread is asked for. */
export function useFoldOnThreadRequest(conversationId: string, fold: (() => void) | null): void {
  const at = useSyncExternalStore(subscribe, () => threadRequests.get(conversationId), () => undefined);
  useWatchEffect(() => {
    if (fold && at !== undefined && threadViewRequestedAt(conversationId) !== undefined) fold();
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps
}
