// Linking a commit a session's message names to that session. A leaf, so
// messages.ts (every synced message) does not load gitActivity and the GitHub
// modules behind it.
import type { Id } from "../_generated/dataModel";
import { canAccessCommit } from "./access";
import { isHarnessScratch } from "./gitRefs";

/**
 * A transcript just printed a commit hash: the commit row and event that
 * arrived from the reflog before this line synced now learn their session.
 * Called from messages.materializeFileChanges with the short hash git printed.
 */
export async function linkLocalCommitToConversation(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  shortSha: string,
): Promise<void> {
  const prefix = shortSha.toLowerCase();
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return;
  const candidates = await ctx.db
    .query("commits")
    .withIndex("by_sha", (q: any) => q.gte("sha", prefix).lt("sha", prefix + "\uffff"))
    .take(5);
  for (const row of candidates) {
    if (!row.sha.startsWith(prefix) || row.conversation_id || isHarnessScratch({ branch: row.branch })) continue;
    // The session's own team is the row's team when both are known; a same
    // prefix in another team's repository is someone else's commit.
    if (conversation.team_id && row.team_id && conversation.team_id !== row.team_id) continue;
    // Linking lets the session's readers read the commit, and a transcript can
    // print any sha: only a commit the session's owner already reads is theirs.
    if (!(await canAccessCommit(ctx, conversation.user_id, row))) continue;
    await ctx.db.patch(row._id, { conversation_id: conversationId });
    const evt = await ctx.db
      .query("external_events")
      .withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", `commit:${row.sha}`))
      .first();
    if (evt && !evt.conversation_id) await ctx.db.patch(evt._id, { conversation_id: conversationId });
  }
}
