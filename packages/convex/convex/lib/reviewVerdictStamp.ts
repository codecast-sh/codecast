// The review verdict a session gives a task (`cast task verdict`), as the task row stores it. It names the session
// (by_conversation_id), and that session is a pointer nothing indexes: the link to the task is skipped when the session is in
// another workspace (a private session on a team task always is), so the write itself makes a temporary session permanent. A leaf.
import type { Id } from "../_generated/dataModel";
import { nameOutside } from "./accessKeys";

export async function reviewVerdictOf(ctx: { db: any }, verdict: string, note: string | undefined, conv: { _id: Id<"conversations"> } | null | undefined, at: number) {
  if (conv) await nameOutside(ctx, undefined, undefined, conv, "task");
  return { verdict: verdict as any, ...(conv ? { by_conversation_id: conv._id } : {}), at, ...(note ? { note } : {}) };
}
