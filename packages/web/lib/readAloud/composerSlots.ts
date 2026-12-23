// Which conversations have a message box that draws the Reading aloud pill
// above itself. The pill sits in the flow of that box, so it can never cover
// Send whatever the box holds (a tall draft, attachments, the queue row) or
// the soft keyboard does. A conversation with no such box (a shared page, a
// peek, a task's thread) gets the window's own pill instead.
const mounted = new Map<string, number>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

/** A message box for this conversation is drawn. Returns what takes it back. */
export function mountComposerSlot(conversationId: string): () => void {
  mounted.set(conversationId, (mounted.get(conversationId) ?? 0) + 1);
  emit();
  return () => {
    const n = (mounted.get(conversationId) ?? 1) - 1;
    if (n > 0) mounted.set(conversationId, n);
    else mounted.delete(conversationId);
    emit();
  };
}

export function hasComposerSlot(conversationId: string | null): boolean {
  return !!conversationId && mounted.has(conversationId);
}

export function subscribeComposerSlots(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
