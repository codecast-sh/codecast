// Whether a conversation is a priority's own session (priorities.session_id,
// design doc pl-1202): the one long-running session that owns the priority.
// Leaf, no function definitions, so the focus gate, the stash and kill guard,
// sessionDelete and the pin path import it freely.

import type { Doc } from "../_generated/dataModel";

/** The priority this conversation is the own session of, or null. A session filed under a priority it does not own is not one. */
export async function priorityOfOwnSession(
  ctx: { db: any },
  conv: Pick<Doc<"conversations">, "_id"> & Partial<Pick<Doc<"conversations">, "priority_id">> | null | undefined,
): Promise<Doc<"priorities"> | null> {
  if (!conv?.priority_id) return null;
  const p: Doc<"priorities"> | null = await ctx.db.get(conv.priority_id);
  return p && String(p.session_id ?? "") === String(conv._id) ? p : null;
}
