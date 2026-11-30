// The work queue's order on the client (convex/workQueue.ts holds the rules).
// The store's `workQueuePlaces` is the one home of each queued session's
// place; a drag and Start now rewrite it on the draft, and /resources orders
// the rows it draws by it.

/** Conversation ids in queue order (place 1 first). */
export function queueOrder(places: Record<string, number>): string[] {
  return Object.keys(places).sort((a, b) => places[a] - places[b]);
}

/** The order after moving `id` to just before `beforeId` (null, or an id no longer queued: the end). */
export function movedQueueOrder(places: Record<string, number>, id: string, beforeId: string | null): string[] {
  const rest = queueOrder(places).filter((k) => k !== id);
  const at = beforeId === null ? -1 : rest.indexOf(beforeId);
  rest.splice(at < 0 ? rest.length : at, 0, id);
  return rest;
}

/** Write places 1..n in `order`, touching only the ones that changed (each write is a lock until the server echoes it). */
export function renumberQueue(places: Record<string, number>, order: readonly string[]): void {
  order.forEach((k, i) => {
    if (places[k] !== i + 1) places[k] = i + 1;
  });
}
