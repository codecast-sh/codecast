// A tracker's comments on the task that mirrors its issue (docs/architecture/issue-sync.md S4.4).

import type { Id } from "../_generated/dataModel";
import type { NormalizedComment } from "./issueMapping";
import { insertTaskComment } from "../tasks";
import { shepherdKeepsUnnamed, shepherdNote } from "./taskShepherdNote";
import type { TrackerWho } from "./taskWakeAuthor";

/** How long a comment we pushed may wait for its provider id: an inbound with the same text in this window is ours. */
const COMMENT_LINK_WINDOW_MS = 5 * 60 * 1000;

/** What the tracker said about who wrote a comment, for the shepherd (lib/taskWakeAuthor). */
const whoWrote = (comment: NormalizedComment): TrackerWho => ({
  provider: comment.provider,
  name: comment.author,
  id: comment.author_id,
  login: comment.author_login,
  email: comment.author_email,
  bot: comment.author_bot,
  role: comment.author_role,
});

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

  if (existing) {
    // A comment codecast pushed, seen from the tracker, is told by its id and wakes nothing (no account is learned from
    // it: codecast cannot tell whose connection pushed it). An edit of what the tracker holds wakes nothing either. A
    // comment first seen without enough to name its author is kept as `unnamed`; seen again with an email (the Linear
    // pull) it may now be judged, so the shepherd is told of it only then: nothing else the second sighting says changes a verdict.
    if (!comment.deleted && (existing.author_user_id || existing.conversation_id)) {
      if (comment.author_id && existing.external?.author_id !== comment.author_id) {
        await ctx.db.patch(existing._id, { external: { ...existing.external, author_id: comment.author_id } });
      }
    } else if (!comment.deleted && comment.author_email && !first && (await shepherdKeepsUnnamed(ctx, taskId, existing._id))) {
      await shepherdNote(ctx, taskId, { comment_id: existing._id, author: whoWrote(comment) });
    }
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
    author_id: comment.author_id,
    author_bot: comment.author_bot,
    author_role: comment.author_role,
    updated_at: comment.updated_at,
  };
  if (twin) {
    // Ours, written before its own id was recorded: it wakes nothing.
    await ctx.db.patch(twin._id, { external });
    return false;
  }

  const id = await insertTaskComment(ctx, taskId, {
    author: comment.author || comment.author_login || comment.provider,
    text: comment.body,
    comment_type: "note",
  });
  await ctx.db.patch(id, { external });
  await shepherdNote(ctx, taskId, { comment_id: id, author: whoWrote(comment) });
  return true;
}
