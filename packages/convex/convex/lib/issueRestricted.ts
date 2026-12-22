// An issue under a Jira security level (issue-sync.md S14). A level hides the issue from some of the people who can see the
// project, and the team is those people and more, so such an issue is not imported, and one already held stops syncing and
// is taken out of every copy that holds its content. Plain functions over `ctx.db`, no Convex function of their own.

import type { Doc } from "../_generated/dataModel";

/** What stays on a task whose issue is restricted: its key, and nothing the issue said. */
export const restrictedTitle = (identifier: string): string => `${identifier} (restricted in Jira)`;

/** The fields whose history rows hold what the issue said. */
const CONTENT_FIELDS = new Set(["title", "description", "labels"]);

/**
 * Take a held task's synced content out, and mark it so nothing is read into or pushed from it until Jira lifts the level.
 * What stays is the key, the link, the status, our own comments and everything the person made here. The comments Jira
 * brought in go (the ones posted from here stay), as do the history rows of the title, description and labels, the
 * activity rows that quote the title, and a notification of the task's owner or assignee that quotes it.
 * Safe to run again: a task already marked changes nothing.
 */
export async function redactRestricted(ctx: any, task: Doc<"tasks">, now: number): Promise<{ redacted: boolean }> {
  const ext: any = task.external;
  if (!ext || ext.restricted) return { redacted: false };
  const placeholder = restrictedTitle(ext.identifier);
  // What Jira held per field (`seen`) goes with the content: once the level is lifted, a text Jira still holds as it was applies
  // like a first read, where a digest of it would call the placeholder ours and leave it.
  const { assignee_label: _a, state_name: _s, seen: _n, last_error: _e, ...rest } = ext;
  await ctx.db.patch(task._id, {
    title: placeholder,
    description: undefined,
    labels: [],
    external: { ...rest, restricted: true, synced_at: now },
    updated_at: now,
    last_comment_at: now,
  });

  const comments = await ctx.db.query("task_comments").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).collect();
  for (const c of comments) if (c.external && !c.external.ours) await ctx.db.delete(c._id);

  const rows = await ctx.db.query("task_history").withIndex("by_task_id", (q: any) => q.eq("task_id", task._id)).collect();
  for (const h of rows) if (h.field && CONTENT_FIELDS.has(h.field)) await ctx.db.delete(h._id);

  const events = await ctx.db.query("external_events").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).collect();
  for (const e of events) {
    await ctx.db.patch(e._id, { title: placeholder, summary: undefined, ...(e.issue ? { issue: { ...e.issue, title: undefined } } : {}) });
  }

  const assignee = task.assignee ? ctx.db.normalizeId("users", task.assignee) : null;
  for (const recipient of new Set([task.user_id, assignee].filter(Boolean))) {
    const quoted = await ctx.db.query("notifications").withIndex("by_recipient_entity", (q: any) => q.eq("recipient_user_id", recipient).eq("entity_id", String(task._id))).collect();
    for (const n of quoted) if (n.entity_type === "task") await ctx.db.patch(n._id, { message: placeholder });
  }

  await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: "sync_restricted", created_at: now });
  return { redacted: true };
}
