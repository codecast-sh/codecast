// An issue under a Jira security level, or limited to project roles (issue-sync.md S14). It is visible to only some of the people
// who can see the project, and the team is those people and more, so such an issue is not imported, and one already held stops
// syncing and is taken out of every copy that holds what Jira said. Plain functions over `ctx.db`, no Convex function of their own.

import type { Doc } from "../_generated/dataModel";
import { parseStoredList, storeList } from "@codecast/shared/tasks";
import { digestsOfSeen, labelsSeen, textHash } from "./issueProviders/jiraMapping";
import { internal } from "../_generated/api";

/** What stays on a task whose issue is restricted: its key, and nothing the issue said. */
export const restrictedTitle = (identifier: string): string => `${identifier} (restricted in Jira)`;

/** The fields that hold what the issue said. */
const CONTENT_FIELDS = ["title", "description", "labels"] as const;
type Content = (typeof CONTENT_FIELDS)[number];

const textDigest = (value: unknown): string => textHash(typeof value === "string" ? value : "");
const labelList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((l): l is string => typeof l === "string") : []);

/**
 * The record of what reads of Jira wrote into a task (`external.from_jira`). It exists so that a restriction can take out what came
 * from Jira and leave what a person or an agent wrote here, and it never holds a text: a title and a description by a digest of
 * the value the last read put there (a field that still matches it was never changed since), the labels by the digests of the
 * labels reads added (a label that was already on the task, or that a push put on Jira, is the person's). Only Jira has the record.
 */
export function readWrote(
  provider: string,
  prev: Record<string, string> | undefined,
  values: { title?: string; description?: string; labels?: string[] },
  labelsBefore: readonly string[] = [],
): Record<string, string> | undefined {
  if (provider !== "jira") return prev;
  const out: Record<string, string> = { ...prev };
  if (values.title !== undefined) out.title = textDigest(values.title);
  if (values.description !== undefined) out.description = textDigest(values.description);
  if (values.labels !== undefined) {
    const known = digestsOfSeen(prev?.labels);
    const before = new Set(labelsBefore.map(textHash));
    // What this read added, with what earlier reads added that is still on the task.
    const wrote = values.labels.map(textHash).filter((d) => !before.has(d) || known.has(d));
    const labels = [...new Set(wrote)].sort().join(" ");
    if (labels) out.labels = labels;
    else delete out.labels;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * What a restriction takes out: the title and the description when their value is the one a read of Jira wrote and nobody changed
 * since, and each label a read added. This holds on every task, imported ones too. What a person or an agent wrote here stays (a
 * local edit, a description Jira refused, a task made here, a label put on here), as does a field no read ever wrote. A value a
 * person happens to have typed the same as Jira's goes too, as the two cannot be told apart.
 */
function contentOf(task: Doc<"tasks">) {
  const wrote = task.external?.from_jira ?? {};
  const record = digestsOfSeen(wrote.labels);
  return {
    title: wrote.title !== undefined && wrote.title === textDigest(task.title),
    description: wrote.description !== undefined && wrote.description === textDigest(task.description),
    labels: labelList(task.labels).filter((l) => record.has(textHash(l))),
  };
}

/**
 * The text of a field that a read of Jira is about to replace, as far as a person wrote it. A restriction takes out everything a read
 * wrote, the history rows of the read included, so the person's own text would go with the row that held it: this row is the one
 * that stays (docs S14). Nothing is written for a value that came from Jira, nor for the placeholder.
 */
export async function keepReplaced(ctx: any, task: Doc<"tasks">, diff: { title?: string; description?: string; labels?: string[] }, now: number): Promise<void> {
  const wrote = task.external?.from_jira ?? {};
  const record = digestsOfSeen(wrote.labels);
  const placeholder = restrictedTitle(task.external?.identifier ?? "");
  const kept: Array<[Content, string]> = [];
  if (diff.title !== undefined && task.title && task.title !== placeholder && wrote.title !== textDigest(task.title)) kept.push(["title", task.title]);
  if (diff.description !== undefined && task.description && wrote.description !== textDigest(task.description)) kept.push(["description", task.description]);
  if (diff.labels !== undefined) {
    const mine = labelList(task.labels).filter((l) => !record.has(textHash(l)));
    if (mine.length > 0) kept.push(["labels", storeList(mine)]);
  }
  for (const [field, old_value] of kept) await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: KEPT_ACTION, field, old_value, created_at: now });
}

/** The action of the row `keepReplaced` writes. A restriction leaves these rows alone. */
export const KEPT_ACTION = "text_replaced_by_sync";

/**
 * Where a task's `external` stands on the restriction after a read of its issue: restricted still when the read is the deletion of
 * a restricted issue (nothing it held comes back with the deletion), and else lifted at the time of the read that lifted it, which
 * a restricted read of the same time or before cannot take back.
 */
export function restrictionAfter(issue: { deleted?: boolean; remote_updated_at: number }, prev: any): Record<string, unknown> {
  if (issue.deleted && prev?.restricted) return { restricted: true, restricted_at: prev.restricted_at };
  if (prev?.restricted) return { lifted_at: issue.remote_updated_at };
  return prev?.lifted_at !== undefined ? { lifted_at: prev.lifted_at } : {};
}

/**
 * Take a held task's synced content out, and mark it so nothing is read into or pushed from it until Jira lifts the level. The
 * mark carries the time of the read that found the level (`restricted_at`): a read of the issue that was fetched before it is
 * older news and is skipped, as is any read at that same time.
 * What stays is the key, the link, the status, our own comments and everything the person made here (see `contentOf`). The comments
 * Jira brought in go (the ones posted from here stay), as do the history rows of the fields that went (the rows that kept a text a
 * person wrote stay), the Jira activity rows (a commit or a pull request linked to the task is not Jira's), the names derived from
 * the title, the title of a session started from the task, and a notification that quoted the title.
 * What was waiting to be pushed is held for the lift and sent then. Safe to run again: a task already marked only moves its time forward.
 */
export async function redactRestricted(ctx: any, task: Doc<"tasks">, at: number, now: number): Promise<{ redacted: boolean }> {
  const ext: any = task.external;
  if (!ext) return { redacted: false };
  if (ext.restricted) {
    if (at > (ext.restricted_at ?? 0)) await ctx.db.patch(task._id, { external: { ...ext, restricted_at: at } });
    return { redacted: false };
  }
  const gone = contentOf(task);
  const goneFields = new Set<string>([...(gone.title ? ["title"] : []), ...(gone.description ? ["description"] : []), ...(gone.labels.length ? ["labels"] : [])]);
  const placeholder = restrictedTitle(ext.identifier);
  // What Jira held per field goes with the content that went, and so does the time of our last push of it: once the level is lifted,
  // a text Jira still holds applies like a first read (a digest of it would call the placeholder ours and leave it), and a push of the
  // field is not judged against a value that is no longer here. A field that stays keeps its record, so a lifted read applies it only
  // when Jira moved off what we last saw.
  const without = (rec: Record<string, any> | undefined) => Object.fromEntries(Object.entries(rec ?? {}).filter(([f]) => !goneFields.has(f)));
  const seen = without(ext.seen);
  const from_jira = without(ext.from_jira);
  const field_ts = without(ext.field_ts);
  // What waited to be pushed is sent after the lift: not a field that went, whose value is no longer here to send.
  const waiting = [...new Set<string>([...(ext.push_fields ?? []), ...(ext.push_queued ?? []), ...(ext.push_after_lift ?? [])])].filter((f) => !goneFields.has(f));
  const { assignee_label: _a, state_name: _s, seen: _n, from_jira: _j, last_error: _e, field_ts: _t, push_lease: _l, push_fields: _f, push_queued: _q, push_after_lift: _w, lifted_at: _u, ...rest } = ext;
  await ctx.db.patch(task._id, {
    ...(gone.title ? { title: placeholder } : {}),
    ...(gone.description ? { description: undefined } : {}),
    ...(gone.labels.length ? { labels: labelList(task.labels).filter((l) => !gone.labels.includes(l)) } : {}),
    // The names the title and the description gave rise to say what they said.
    ...(gone.title || gone.description ? { short_title: undefined } : {}),
    external: {
      ...rest,
      restricted: true,
      restricted_at: at,
      synced_at: now,
      ...(Object.keys(seen).length ? { seen } : {}),
      ...(Object.keys(from_jira).length ? { from_jira } : {}),
      ...(Object.keys(field_ts).length ? { field_ts } : {}),
      ...(waiting.length ? { push_after_lift: waiting } : {}),
    },
    updated_at: now,
    last_comment_at: now,
  });

  const comments = await ctx.db.query("task_comments").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).collect();
  for (const c of comments) if (c.external && !c.external.ours) await ctx.db.delete(c._id);

  // The rows of the content fields. What a read of Jira wrote goes, whichever field it was: the row of a read, and the labels of a
  // row a person wrote that a read added. A row a person or an agent wrote stays, without the value it replaced when that was
  // Jira's (the row after a read, or the first row of an imported task). The row that kept a text a read replaced is not touched.
  const rows = await ctx.db.query("task_history").withIndex("by_task_id", (q: any) => q.eq("task_id", task._id)).collect();
  const record = digestsOfSeen(ext.from_jira?.labels);
  const fromJira = (list: string | undefined) => {
    const all = parseStoredList(list);
    const mine = all.filter((l) => !record.has(textHash(l)));
    return mine.length === all.length ? undefined : storeList(mine);
  };
  const before = new Map<string, boolean>(task.source === "import" ? CONTENT_FIELDS.map((f) => [f, true] as [string, boolean]) : []);
  for (const h of rows) {
    if (h.action !== "updated" || !CONTENT_FIELDS.includes(h.field as Content)) continue;
    if (h.actor_type === "system") {
      await ctx.db.delete(h._id);
      before.set(h.field, true);
      continue;
    }
    if (h.field === "labels") {
      const [old_value, new_value] = [fromJira(h.old_value), fromJira(h.new_value)];
      if (old_value !== undefined || new_value !== undefined) await ctx.db.patch(h._id, { old_value: old_value ?? h.old_value, new_value: new_value ?? h.new_value });
    } else if (before.get(h.field) && h.old_value) await ctx.db.patch(h._id, { old_value: "" });
    before.set(h.field, false);
  }

  // Only what Jira's own activity quoted: a commit or a pull request that names the task says nothing of the issue.
  const events = await ctx.db.query("external_events").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).collect();
  for (const e of events) {
    if (e.source !== "jira") continue;
    await ctx.db.patch(e._id, { title: placeholder, summary: undefined, ...(e.issue ? { issue: { ...e.issue, title: undefined } } : {}) });
  }

  // A session started from the task is named after it: one still holding the title that went takes the placeholder.
  if (gone.title) {
    for (const id of new Set([...(task.conversation_ids ?? []), ...(task.first_linked_conversation ? [task.first_linked_conversation] : [])])) {
      const conversation = await ctx.db.get(id);
      if (conversation && conversation.title === task.title) await ctx.db.patch(id, { title: placeholder, earlier_titles: (conversation.earlier_titles ?? []).filter((t: string) => t !== task.title) });
    }
  }

  // A notification that quoted a title that came from Jira goes for everyone who could have been sent one: the owner, the assignee
  // and the members of the team the task is routed to (a former assignee keeps what it said). It is cleaned whenever a read ever wrote
  // the title, whatever the title is now: one that names the title the person typed here stays, any other is what Jira's title was.
  if (ext.from_jira?.title !== undefined) {
    const source = ext.source_id ? await ctx.db.get(ext.source_id) : null;
    const teamId = task.team_id ?? source?.team_id;
    const members = teamId ? await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect() : [];
    const assignee = task.assignee ? ctx.db.normalizeId("users", task.assignee) : null;
    for (const recipient of new Set([task.user_id, assignee, ...members.map((m: any) => m.user_id)].filter(Boolean))) {
      const quoted = await ctx.db.query("notifications").withIndex("by_recipient_entity", (q: any) => q.eq("recipient_user_id", recipient).eq("entity_id", String(task._id))).collect();
      for (const n of quoted) {
        if (n.entity_type !== "task") continue;
        if (!gone.title && task.title && String(n.message ?? "").includes(task.title)) continue;
        await ctx.db.patch(n._id, { message: placeholder });
      }
    }
  }

  await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: "sync_restricted", created_at: now });
  return { redacted: true };
}

/**
 * The read that lifted the level has landed: push what was waiting for it (the fields the read did not take Jira's value for), and
 * the labels a person kept on the task that Jira does not hold (the read keeps them next to Jira's, see the adapter's `diff`).
 */
export async function afterLift(ctx: any, before: Doc<"tasks">, after: Doc<"tasks"> | null, applied: object): Promise<void> {
  const ext: any = after?.external;
  if (!after || !ext || ext.restricted) return;
  // What the read applied is Jira's value now (a text typed meanwhile is kept in the history row of the replacement): not sent back.
  const fields = new Set<string>((before.external?.push_after_lift ?? []).filter((f: string) => !(f in applied)));
  if (ext.seen?.labels !== undefined && labelsSeen(labelList(after.labels)) !== ext.seen.labels) fields.add("labels");
  if (before.external?.push_after_lift) {
    const { push_after_lift: _w, ...rest } = ext;
    await ctx.db.patch(after._id, { external: rest });
  }
  if (fields.size > 0) await ctx.scheduler.runAfter(0, internal.issueSync.pushTask, { task_id: after._id, fields: [...fields] });
}
