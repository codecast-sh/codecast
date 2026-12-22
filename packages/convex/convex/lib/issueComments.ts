// Landing one provider comment on a task (docs/architecture/issue-sync.md S4.4). Moved out of issueSync.ts as it was.

import type { Id } from "../_generated/dataModel";
import type { NormalizedComment } from "./issueMapping";
import { adapterFor } from "./issueProviders";
import { insertTaskComment } from "../tasks";

/** How long an unlinked local comment with identical text is treated as ours (S4.4). */
const COMMENT_LINK_WINDOW_MS = 5 * 60 * 1000;

/**
 * Land one provider comment on the task (S4.4).
 *
 * Three cases in order: we already have it by provider id (update the text and
 * stop); we wrote the identical text moments ago and the webhook beat our own
 * id patch (link that row instead of duplicating it); otherwise it is new.
 */
export async function upsertComment(ctx: any, taskId: Id<"tasks">, comment: NormalizedComment): Promise<boolean> {
  if (!comment.id) return false;
  const existing = await ctx.db
    .query("task_comments")
    .withIndex("by_external", (q: any) =>
      q.eq("external.provider", comment.provider).eq("external.id", comment.id))
    .first();

  const same = adapterFor(comment.provider).sameComment ?? ((x: string, y: string) => x === y);
  if (existing) {
    if (comment.restricted) { if (!existing.external?.ours) await ctx.db.delete(existing._id); return false; }
    if (comment.deleted) return false;
    if (!same(existing.text, comment.body)) await ctx.db.patch(existing._id, { text: comment.body });
    return false;
  }
  if (comment.deleted || comment.restricted) return false;

  const recent = await ctx.db
    .query("task_comments")
    .withIndex("by_task_created", (q: any) =>
      q.eq("task_id", taskId).gte("created_at", Date.now() - COMMENT_LINK_WINDOW_MS))
    .collect();
  const twin = recent.find((c: any) => !c.external && same(c.text, comment.body));
  const external = {
    provider: comment.provider,
    id: comment.id,
    url: comment.url,
    author: comment.author,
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
