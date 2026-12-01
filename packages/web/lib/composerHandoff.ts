// Moving a composer's unsent text somewhere else (ct-104129: New session
// carries the open conversation's draft). The text lives in two places while
// a composer is mounted: its own state (the box) and the stored draft, which
// trails it by a debounce. A mounted composer registers a taker that empties
// both; with none mounted, the stored draft is the whole of it.

import { useInboxStore } from "../store/inboxStore";
import { flushDraftWrite } from "./pendingDraftWrites";

const takers = new Map<string, () => string>();

/** A mounted composer offers its text. Returns the unregister. */
export function registerComposerTaker(conversationId: string, take: () => string): () => void {
  takers.set(conversationId, take);
  return () => { if (takers.get(conversationId) === take) takers.delete(conversationId); };
}

/** Empty the stored draft's text, keeping any attached images in place. */
export function clearStoredDraftText(conversationId: string): void {
  const store = useInboxStore.getState();
  const existing = store.getDraft(conversationId);
  if (existing?.draft_image_storage_ids?.length) store.setDraft(conversationId, { ...existing, draft_message: null });
  else store.clearDraftFinal(conversationId);
}

/** Take the unsent text out of a conversation's composer: returned as typed,
 *  and removed from the box and the stored draft. Whitespace alone counts as
 *  no text and is left where it is. */
export function takeComposerText(conversationId: string | null | undefined): string {
  if (!conversationId) return "";
  const live = takers.get(conversationId);
  if (live) return live();
  flushDraftWrite(conversationId);
  const text = useInboxStore.getState().getDraft(conversationId)?.draft_message;
  if (typeof text !== "string" || !text.trim()) return "";
  clearStoredDraftText(conversationId);
  return text;
}

/** The conversation whose composer is on screen now. */
export function openConversationId(): string | null {
  const s = useInboxStore.getState() as any;
  return s.currentConversation?.conversationId ?? s.currentSessionId ?? null;
}
