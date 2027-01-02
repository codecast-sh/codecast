// A leaf so the sessions' hot paths (users, conversations, cleanup) can
// schedule the release without loading agentOwnerWaits, which reaches
// agentTasks and pendingMessages. The same three paths delete a conversation without a tombstone, so the
// one helper they share for that (keepIdOffTemporaryList) lives here too: a leaf they all load already.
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

/** A conversation deleted by a path that writes no tombstone (a folder removed with its sessions, a project, a delete by session id): its id is
 *  recorded for its people (left_session_ids) and a temporary tombstone for the id stops being temporary, so the id stays off the list a daemon
 *  erases files by. Nothing else changes: the transcript may still sync as before. Idempotent. */
export async function keepIdOffTemporaryList(ctx: { db: any }, conv: { _id: unknown; user_id: unknown; author_user_id?: unknown; session_id?: string }): Promise<void> {
  if (!conv.session_id) return;
  const known = await ctx.db.query("deleted_sessions").withIndex("by_user_session", (q: any) => q.eq("user_id", conv.user_id).eq("session_id", conv.session_id)).take(20);
  for (const t of known) if (t.temporary) await ctx.db.patch(t._id, { temporary: undefined });
  const own = String(conv._id);
  const mine = await ctx.db.query("left_session_ids").withIndex("by_conversation", (q: any) => q.eq("conversation_id", own)).take(200);
  const people = [conv.user_id, ...(conv.author_user_id && String(conv.author_user_id) !== String(conv.user_id) ? [conv.author_user_id] : [])];
  for (const user of people) {
    if (mine.some((r: any) => r.session_id === conv.session_id && String(r.user_id) === String(user))) continue;
    await ctx.db.insert("left_session_ids", { user_id: user, session_id: conv.session_id, conversation_id: own, left_at: Date.now() });
  }
}
