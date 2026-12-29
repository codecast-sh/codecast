// Pull request comments deleted on GitHub. Its events can come out of order, so a comment's
// first text or an edit may arrive after its deletion, and must not bring it back.

import type { MutationCtx, QueryCtx } from "../_generated/server";

/** Longer than GitHub can send a delivery again (3 days). */
const KEPT_MS = 7 * 24 * 3600_000;

export const wasDeletedOnGithub = async (ctx: Pick<QueryCtx, "db">, github_comment_id: number): Promise<boolean> =>
  !!(await ctx.db.query("github_deleted_comments").withIndex("by_github_comment_id", (q) => q.eq("github_comment_id", github_comment_id)).first());

/** Remember a deletion, and forget a few that are past any use. */
export async function noteDeletedOnGithub(ctx: Pick<MutationCtx, "db">, github_comment_id: number): Promise<void> {
  const old = await ctx.db.query("github_deleted_comments").withIndex("by_creation_time", (q) => q.lt("_creationTime", Date.now() - KEPT_MS)).take(5);
  for (const row of old) await ctx.db.delete(row._id);
  if (!(await wasDeletedOnGithub(ctx, github_comment_id))) await ctx.db.insert("github_deleted_comments", { github_comment_id });
}
