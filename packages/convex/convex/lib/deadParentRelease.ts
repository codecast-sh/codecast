// A leaf so the sessions' hot paths (users, conversations, cleanup) can
// schedule the release without loading agentOwnerWaits, which reaches
// agentTasks and pendingMessages.
import { internal } from "../_generated/api";
import { ownersModelOnMemo } from "./inboxOwners";

// A dead parent's children are released once its kill cascade has run (it
// takes most of them down, and the job skips a killed child), and the waits
// it was answering reach a person (notifications.releaseDeadParentChildren).
// Under the owners model only.
const DEAD_PARENT_RELEASE_MS = 60_000;
export async function releaseDeadParentChildrenLater(
  ctx: { db: any; scheduler?: any },
  parent: { _id: any; team_id?: any; user_id?: any; inbox_killed_at?: number },
  opts: { onlyWithChildren?: boolean } = {},
): Promise<void> {
  if (!ctx.scheduler || !(await ownersModelOnMemo(ctx, parent))) return;
  if (opts.onlyWithChildren) {
    const sub = await ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", parent._id)).first();
    if (!sub) return;
  }
  await ctx.scheduler.runAfter(DEAD_PARENT_RELEASE_MS, internal.notifications.releaseDeadParentChildren, { parent_id: String(parent._id), released_at: parent.inbox_killed_at ?? Date.now() });
}
