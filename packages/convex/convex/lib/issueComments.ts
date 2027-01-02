// A tracker's comments on the task that mirrors its issue (docs/architecture/issue-sync.md S4.4).

import type { Id } from "../_generated/dataModel";
import type { NormalizedComment } from "./issueMapping";
import { adapterFor } from "./issueProviders";
import { insertTaskComment } from "../tasks";

/** How long a comment we pushed may wait for its provider id: an inbound with the same text in this window is ours. */
const COMMENT_LINK_WINDOW_MS = 5 * 60 * 1000;

/**
 * The row that holds a provider's comment: on this task, or on another task of
 * the same workspace. A comment id says nothing about another workspace's rows,
 * for the reason an issue id does not (lib/issueTasks.ts).
 */
async function heldComment(ctx: any, taskId: Id<"tasks">, comment: NormalizedComment): Promise<any> {
  const rows: any[] = await ctx.db
    .query("task_comments")
    .withIndex("by_external", (q: any) =>
      q.eq("external.provider", comment.provider).eq("external.id", comment.id))
    .collect();
  const here = rows.find((c) => String(c.task_id) === String(taskId));
  if (here || rows.length === 0) return here;
  const workspace = (await ctx.db.get(taskId))?.workspace;
  for (const row of rows) {
    if (workspace && (await ctx.db.get(row.task_id))?.workspace === workspace) return row;
  }
  return undefined;
}

/**
 * Land one provider comment on the task. True when it is new.
 *
 * Three cases in order: we already have it by provider id (update the text,
 * unless this one is older, and stop); we wrote the identical text moments ago
 * and the webhook beat our own id patch (link that row instead of duplicating
 * it); otherwise it is new. `first` is a comment as it was first written.
 */
export async function upsertComment(ctx: any, taskId: Id<"tasks">, comment: NormalizedComment, first = false): Promise<boolean> {
  if (!comment.id) return false;
  const existing = await heldComment(ctx, taskId, comment);

  const same = adapterFor(comment.provider).sameComment ?? ((x: string, y: string) => x === y);
  if (existing) {
    if (comment.restricted) {
      if (existing.external?.ours) return false;
      await ctx.db.delete(existing._id);
      // As every deletion of a comment: a replica refetches the thread when the task says it moved.
      const now = Date.now();
      await ctx.db.patch(taskId, { updated_at: now, last_comment_at: now });
      return false;
    }
    // The stored text is the first one or an edit of it.
    if (comment.deleted || first) return false;
    const { updated_at: had } = existing.external;
    if (had && comment.updated_at && comment.updated_at < had) return false;
    const newer = !!had && !!comment.updated_at && comment.updated_at > had;
    const changed = !same(existing.text, comment.body);
    // A comment of ours that was edited there holds the provider's text now, and is the provider's: a restriction takes it out.
    const { ours: _ours, ...theirs } = existing.external;
    if (changed || newer) {
      await ctx.db.patch(existing._id, { ...(changed ? { text: comment.body } : {}), external: { ...(changed ? theirs : existing.external), updated_at: comment.updated_at ?? had } });
    }
    return false;
  }
  if (comment.deleted || comment.restricted) return false;

  const recent = await ctx.db
    .query("task_comments")
    .withIndex("by_task_created", (q: any) =>
      q.eq("task_id", taskId).gte("created_at", Date.now() - COMMENT_LINK_WINDOW_MS))
    .collect();
  // An unmarked comment of ours with these words is looked for first (its own post is still to be stamped). A comment marked "not sent" counts only when its answer was really lost (`answer_lost`: the post may
  // have landed), and then by the time the provider says the comment was made, within the window of ours, so that a delivery that comes at the next reconcile finds it too and a refused one never does.
  const twin = recent.find((c: any) => !c.external && same(c.text, comment.body))
    ?? (await ctx.db.query("task_comments").withIndex("by_task_created", (q: any) => q.eq("task_id", taskId).gte("created_at", comment.created_at - COMMENT_LINK_WINDOW_MS).lte("created_at", comment.created_at + COMMENT_LINK_WINDOW_MS)).collect())
      .find((c: any) => c.external?.not_sent && c.external.answer_lost && c.external.provider === comment.provider && same(c.text, comment.body));
  const external = {
    provider: comment.provider,
    id: comment.id,
    url: comment.url,
    author: comment.author,
    updated_at: comment.updated_at,
  };
  if (twin) {
    // The twin is a comment of ours that the provider shows back: it stays ours, so that a read of it as restricted cannot take it away. The new external has no `not_sent`.
    await ctx.db.patch(twin._id, { external: { ...external, ours: true } });
    return false;
  }

  const id = await insertTaskComment(ctx, taskId, {
    author: comment.author || comment.author_login || comment.provider,
    text: comment.body,
    comment_type: "note",
  });
  await ctx.db.patch(id, { external });
  return true;
}
