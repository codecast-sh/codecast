// An issue under a Jira security level, or limited to project roles (issue-sync.md S14). It is visible to only some of the people
// who can see the project, and the team is those people and more, so such an issue is not imported, and one already held stops
// syncing and is taken out of every copy that holds what Jira said. Plain functions over `ctx.db`, no Convex function of their own.

import type { Doc } from "../_generated/dataModel";
import { labelsSeen, textHash } from "./issueProviders/jiraMapping";

/** What stays on a task whose issue is restricted: its key, and nothing the issue said. */
export const restrictedTitle = (identifier: string): string => `${identifier} (restricted in Jira)`;

/** The fields that hold what the issue said. */
const CONTENT_FIELDS = ["title", "description", "labels"] as const;
type Content = (typeof CONTENT_FIELDS)[number];

/** A short digest of a content field's value, for the record of what a read wrote (never the text itself). */
const valueDigest = (field: Content, value: unknown): string =>
  textHash(field === "labels" ? labelsSeen(Array.isArray(value) ? value.filter((l): l is string => typeof l === "string") : []) : typeof value === "string" ? value : "");

/**
 * The record of what reads of Jira wrote into a task (`external.from_jira`): per content field, a digest of the value the last
 * read put there. It exists so that a restriction can take out what came from Jira and leave what a person or an agent wrote here:
 * a field whose value still matches the digest was never changed since, and one that does not was. Only Jira has the record.
 */
export function readWrote(provider: string, prev: Record<string, string> | undefined, values: Partial<Record<Content, unknown>>): Record<string, string> | undefined {
  if (provider !== "jira") return prev;
  const out: Record<string, string> = { ...prev };
  for (const field of CONTENT_FIELDS) if (values[field] !== undefined) out[field] = valueDigest(field, values[field]);
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The content fields to take out: those whose value was written by a read of Jira and not changed since, on every task, imported
 * ones too. What a person or an agent wrote here stays (a local edit, a description Jira refused, a task made here), as does a field
 * no read ever wrote. A field that matches the digest of a read is taken out even if a person happens to have typed the same text,
 * since the two cannot be told apart.
 */
function contentOf(task: Doc<"tasks">): Set<Content> {
  const wrote = task.external?.from_jira ?? {};
  const out = new Set<Content>();
  for (const field of CONTENT_FIELDS) if (wrote[field] !== undefined && wrote[field] === valueDigest(field, (task as any)[field])) out.add(field);
  return out;
}

/**
 * Take a held task's synced content out, and mark it so nothing is read into or pushed from it until Jira lifts the level. The
 * mark carries the time of the read that found the level (`restricted_at`): a read of the issue that was fetched before it is
 * older news and is skipped, as is any read at that same time.
 * What stays is the key, the link, the status, our own comments and everything the person made here (see `contentOf`). The comments
 * Jira brought in go (the ones posted from here stay), as do the history rows of the fields that went, the Jira activity rows
 * (a commit or a pull request linked to the task is not Jira's) and a notification of the task's owner or assignee that quoted the title.
 * Safe to run again: a task already marked only moves its time forward.
 */
export async function redactRestricted(ctx: any, task: Doc<"tasks">, at: number, now: number): Promise<{ redacted: boolean }> {
  const ext: any = task.external;
  if (!ext) return { redacted: false };
  if (ext.restricted) {
    if (at > (ext.restricted_at ?? 0)) await ctx.db.patch(task._id, { external: { ...ext, restricted_at: at } });
    return { redacted: false };
  }
  const gone = contentOf(task);
  const placeholder = restrictedTitle(ext.identifier);
  // What Jira held per field goes with the content that went: once the level is lifted, a text Jira still holds as it was applies
  // like a first read, where a digest of it would call the placeholder ours and leave it. A field that stays keeps its record, so
  // a lifted read applies it only when Jira moved off what we last saw.
  const seen = Object.fromEntries(Object.entries(ext.seen ?? {}).filter(([f]) => !gone.has(f as Content)));
  const from_jira = Object.fromEntries(Object.entries(ext.from_jira ?? {}).filter(([f]) => !gone.has(f as Content)));
  const { assignee_label: _a, state_name: _s, seen: _n, from_jira: _j, last_error: _e, ...rest } = ext;
  await ctx.db.patch(task._id, {
    ...(gone.has("title") ? { title: placeholder } : {}),
    ...(gone.has("description") ? { description: undefined } : {}),
    ...(gone.has("labels") ? { labels: [] } : {}),
    external: { ...rest, restricted: true, restricted_at: at, synced_at: now, ...(Object.keys(seen).length ? { seen } : {}), ...(Object.keys(from_jira).length ? { from_jira } : {}) },
    updated_at: now,
    last_comment_at: now,
  });

  const comments = await ctx.db.query("task_comments").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).collect();
  for (const c of comments) if (c.external && !c.external.ours) await ctx.db.delete(c._id);

  // The rows of the content fields: what a read of Jira wrote is Jira's and goes, whichever field it was. A row a person or an agent
  // wrote stays, without the value it replaced when that was Jira's (the row after a read, or the first row of an imported task).
  const rows = await ctx.db.query("task_history").withIndex("by_task_id", (q: any) => q.eq("task_id", task._id)).collect();
  const before = new Map<string, boolean>(task.source === "import" ? CONTENT_FIELDS.map((f) => [f, true] as [string, boolean]) : []);
  for (const h of rows) {
    if (h.action !== "updated" || !CONTENT_FIELDS.includes(h.field as Content)) continue;
    if (h.actor_type === "system") {
      await ctx.db.delete(h._id);
      before.set(h.field, true);
    } else {
      if (before.get(h.field) && h.old_value) await ctx.db.patch(h._id, { old_value: "" });
      before.set(h.field, false);
    }
  }

  // Only what Jira's own activity quoted: a commit or a pull request that names the task says nothing of the issue.
  const events = await ctx.db.query("external_events").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).collect();
  for (const e of events) {
    if (e.source !== "jira") continue;
    await ctx.db.patch(e._id, { title: placeholder, summary: undefined, ...(e.issue ? { issue: { ...e.issue, title: undefined } } : {}) });
  }

  // A notification that quoted a title that came from Jira goes for everyone who could have been sent one: the owner, the assignee
  // and the members of the team the task is routed to (a former assignee keeps what it said). A title written here stays.
  if (gone.has("title")) {
    const source = ext.source_id ? await ctx.db.get(ext.source_id) : null;
    const teamId = task.team_id ?? source?.team_id;
    const members = teamId ? await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect() : [];
    const assignee = task.assignee ? ctx.db.normalizeId("users", task.assignee) : null;
    for (const recipient of new Set([task.user_id, assignee, ...members.map((m: any) => m.user_id)].filter(Boolean))) {
      const quoted = await ctx.db.query("notifications").withIndex("by_recipient_entity", (q: any) => q.eq("recipient_user_id", recipient).eq("entity_id", String(task._id))).collect();
      for (const n of quoted) if (n.entity_type === "task") await ctx.db.patch(n._id, { message: placeholder });
    }
  }

  await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: "sync_restricted", created_at: now });
  return { redacted: true };
}
