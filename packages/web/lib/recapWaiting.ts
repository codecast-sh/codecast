import type { QueueItem } from "./decisionQueue";

/** What the "Since you looked" tile lists as waiting on the person: the
 *  session's own open decisions and questions (usePendingDecisionItems, built
 *  from the store's pending rows), and nothing else. A model never adds to
 *  this list. A row a role holds under a grant is the lead's to clear, so it
 *  is left out here as it is from the badge. */
export function waitingOnYou(items: readonly QueueItem[]): QueueItem[] {
  return items.filter((item) => !item.heldByRole);
}
