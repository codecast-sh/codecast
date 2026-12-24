// A tracker's comments on the task that mirrors its issue (docs/architecture/issue-sync.md S4.4).

import type { Id } from "../_generated/dataModel";
import type { NormalizedComment } from "./issueMapping";
import { insertTaskComment } from "../tasks";

/** How long a comment we pushed may wait for its provider id: an inbound with the same text in this window is ours. */
const COMMENT_LINK_WINDOW_MS = 5 * 60 * 1000;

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
  const existing = await ctx.db
    .query("task_comments")
    .withIndex("by_external", (q: any) =>
      q.eq("external.provider", comment.provider).eq("external.id", comment.id))
    .first();

  if (existing) {
    // The stored text is the first one or an edit of it.
    if (comment.deleted || first) return false;
    const { updated_at: had } = existing.external;
    if (had && comment.updated_at && comment.updated_at < had) return false;
    const newer = !!had && !!comment.updated_at && comment.updated_at > had;
    if (existing.text !== comment.body || newer) {
      await ctx.db.patch(existing._id, { text: comment.body, external: { ...existing.external, updated_at: comment.updated_at ?? had } });
    }
    return false;
  }
  if (comment.deleted) return false;

  const recent = await ctx.db
    .query("task_comments")
    .withIndex("by_task_created", (q: any) =>
      q.eq("task_id", taskId).gte("created_at", Date.now() - COMMENT_LINK_WINDOW_MS))
    .collect();
  const twin = recent.find((c: any) => !c.external && c.text === comment.body);
  const external = {
    provider: comment.provider,
    id: comment.id,
    url: comment.url,
    author: comment.author,
    updated_at: comment.updated_at,
  };
  if (twin) {
    await ctx.db.patch(twin._id, { external });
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
