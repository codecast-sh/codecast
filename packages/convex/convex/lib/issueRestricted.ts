// An issue under a Jira security level, or limited to project roles (issue-sync.md S14). It is visible to only some of the people
// who can see the project, and the team is those people and more, so such an issue is not imported, and one already held stops
// syncing and is taken out of every copy that holds what Jira said. Plain functions over `ctx.db`, no Convex function of their own.

import type { Doc, Id } from "../_generated/dataModel";
import { parseStoredList, storeList } from "@codecast/shared/tasks";
import { canonicalLabel, digestsOfSeen, labelsSeen, textHash } from "./issueProviders/jiraMapping";
import { internal } from "../_generated/api";

/** What stays on a task whose issue is restricted: its key, and nothing the issue said. */
export const restrictedTitle = (identifier: string): string => `${identifier} (restricted in Jira)`;

/** The fields that hold what the issue said. */
const CONTENT_FIELDS = ["title", "description", "labels"] as const;
type Content = (typeof CONTENT_FIELDS)[number];

/** A list of digests with `add` on its end, the oldest dropped past `cap`. */
const remember = (list: string | undefined, add: string[], cap: number): string => [...new Set([...(list ? list.split(" ") : []), ...add])].filter(Boolean).slice(-cap).join(" ");
/** How many digests of the texts a field ever had are kept (`EVER_KEPT`). Past it the oldest go and the field is marked (`over`): what is then unknown is taken for Jira's. */
const EVER_KEPT = 200;
/** `list` with `add` on its end, within `EVER_KEPT`, and whether a digest was dropped now or before. */
const rememberTexts = (list: string | undefined, add: string[], dropped: string | undefined): { list: string; over: string | undefined } => {
  const all = [...new Set([...(list ? list.split(" ") : []), ...add])].filter(Boolean);
  return { list: all.slice(-EVER_KEPT).join(" "), over: dropped || all.length > EVER_KEPT ? "1" : undefined };
};
const textDigest = (value: unknown): string => textHash(typeof value === "string" ? value : "");
const labelList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((l): l is string => typeof l === "string") : []);

/**
 * The record of what reads of Jira wrote into a task (`external.from_jira`). It exists so that a restriction can take out what came
 * from Jira and leave what a person or an agent wrote here, and it never holds a text: a title and a description by a digest of
 * the value the last read put there and of every one a read ever put there (a text a person typed back is still what Jira said,
 * wherever it sits and whoever typed it last), the labels by the digests of the labels reads added (a label that was already on the
 * task, or that a push put on Jira, is the person's). Only Jira has the record. The digests are bounded (`EVER_KEPT` a field), and a
 * field that went past the bound is marked: what the record cannot tell is then taken for Jira's.
 */
export function readWrote(
  provider: string,
  prev: Record<string, string> | undefined,
  values: { title?: string; description?: string; labels?: string[] },
  labelsBefore: readonly string[] = [],
  said: { title?: string; description?: string } = {},
): Record<string, string> | undefined {
  if (provider !== "jira") return prev;
  const out: Record<string, string> = { ...prev };
  // A text this read said that the task did not take (a field edited here that waits to be sent is ours, S5) is on no task, but a person
  // who types it back later has still typed what Jira said: it joins the record of every text, and is not the value the last read put there.
  if (said.title) {
    const ever = rememberTexts(out.titles_ever, [textDigest(said.title), textDigest(said.title.slice(0, SESSION_TITLE_CHARS))], out.titles_over);
    out.titles_ever = ever.list;
    if (ever.over) out.titles_over = ever.over;
  }
  if (said.description) {
    const ever = rememberTexts(out.descriptions_ever, [textDigest(said.description)], out.descriptions_over);
    out.descriptions_ever = ever.list;
    if (ever.over) out.descriptions_over = ever.over;
  }
  if (values.title !== undefined) {
    out.title = textDigest(values.title);
    // Every title a read wrote, and the title as a session cuts it, to find the copies a later read of another title left behind.
    const ever = rememberTexts(prev?.titles_ever, [textDigest(values.title), textDigest(values.title.slice(0, SESSION_TITLE_CHARS))], prev?.titles_over);
    out.titles_ever = ever.list;
    if (ever.over) out.titles_over = ever.over;
  }
  if (values.description !== undefined) {
    out.description = textDigest(values.description);
    // Every description a read wrote: one a person put back later is still what Jira said.
    if (values.description) {
      const ever = rememberTexts(prev?.descriptions_ever, [textDigest(values.description)], prev?.descriptions_over);
      out.descriptions_ever = ever.list;
      if (ever.over) out.descriptions_over = ever.over;
    }
  }
  if (values.labels !== undefined) {
    const known = digestsOfSeen(prev?.labels);
    // Jira spells a label its own way (a space becomes a dash): the person's label and Jira's spelling of it are one.
    const before = new Set(labelsBefore.map((l) => textHash(canonicalLabel(l))));
    // What this read added, with what earlier reads added that is still on the task.
    const wrote = values.labels.map(textHash).filter((d) => !before.has(d) || known.has(d));
    const labels = [...new Set(wrote)].sort().join(" ");
    if (labels) out.labels = labels;
    else delete out.labels;
    // Every label a read added, kept when it leaves the task (a row a person wrote may name it).
    const ever = remember(prev?.labels_ever, wrote, 200);
    if (ever) out.labels_ever = ever;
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
    // Any title or description Jira ever had: a person who put an earlier one back wrote nothing that Jira did not.
    title: isEver(task.external, "title", task.title),
    description: isEver(task.external, "description", task.description),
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
  if (diff.title !== undefined && task.title && task.title !== placeholder && !isEver(task.external, "title", task.title)) kept.push(["title", task.title]);
  if (diff.description !== undefined && task.description && !isEver(task.external, "description", task.description)) kept.push(["description", task.description]);
  if (diff.labels !== undefined) {
    // Only a label of a person's that the read takes off: one that stays needs no row.
    const staying = new Set(diff.labels);
    const lost = labelList(task.labels).filter((l) => !record.has(textHash(l)) && !staying.has(l));
    if (lost.length > 0) kept.push(["labels", storeList(lost)]);
  }
  for (const [field, old_value] of kept) await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: KEPT_ACTION, field, old_value, created_at: now });
}

/** The comments one task holds for the lift: more than a person writes under one level. */
const COMMENTS_WAITING_MAX = 200;

/**
 * Mark a comment a person asked to push, for the lift to send. Only a task that is restricted and filed in its source's workspace marks one: a comment
 * written while the task is elsewhere stays there (S5), whatever happens to the level or to the task after. Returns whether the comment is marked.
 */
export async function markCommentWaiting(ctx: any, task: Doc<"tasks">, commentId: Id<"task_comments">, may?: boolean): Promise<boolean> {
  const ext: any = task.external;
  if (!ext?.restricted) return false;
  const waiting: Id<"task_comments">[] = ext.comments_waiting ?? [];
  if (waiting.includes(commentId)) return true;
  // The writer of the comment has not the access helpers at hand: it compares the task's workspace with its source's, which is all a Jira task has.
  const source = may === undefined && ext.source_id ? await ctx.db.get(ext.source_id) : null;
  if (!(may ?? (!!source && task.workspace === source.workspace))) return false;
  await ctx.db.patch(task._id, { external: { ...ext, comments_waiting: [...waiting, commentId].slice(-COMMENTS_WAITING_MAX) } });
  return true;
}

/** The action of the row `keepReplaced` writes. A restriction leaves these rows alone. */
export const KEPT_ACTION = "text_replaced_by_sync";

/**
 * Where a task's `external` stands on the restriction after a read of its issue: restricted still when the read is the deletion of
 * a restricted issue (nothing it held comes back with the deletion), and else lifted at the time of the read that lifted it, which
 * a restricted read of the same time or before cannot take back.
 */
export function restrictionAfter(issue: { provider?: string; deleted?: boolean; remote_updated_at: number }, prev: any): Record<string, unknown> {
  if (issue.deleted && prev?.restricted) return { restricted: true, restricted_at: prev.restricted_at };
  // The newest read that found no level: only a read of the issue says a level that is older is gone, never a time our own push stamped.
  const clear = issue.provider === "jira" ? { clear_at: Math.max(issue.remote_updated_at, prev?.clear_at ?? 0) } : {};
  if (prev?.restricted) return { lifted_at: issue.remote_updated_at, ...clear };
  return { ...(prev?.lifted_at !== undefined ? { lifted_at: prev.lifted_at } : {}), ...clear };
}

/**
 * Is a restricted read of this time news to a task that is not held? It is when it is newer than the lift that last freed the task, and not older than the
 * newest read that found no level (equal times take the task out: a level is not taken for old news on a tie).
 */
export const levelIsNews = (ext: any, at: number): boolean => at > (ext?.lifted_at ?? 0) && at >= (ext?.clear_at ?? 0);

/** The titles a session is named after the task's: `spawnSessionForTask` cuts the title at this many characters. */
const SESSION_TITLE_CHARS = 80;
/** Rows one step of the cleaning reads, so that a task with a long history is cleaned in several short transactions (docs S14). */
export const SWEEP_ROWS = 2000;
/**
 * UTF-8 bytes of rows one step reads as well, counted as stored (a Japanese description is three bytes a character, a history row holds
 * two). Convex stops a transaction at 16 MiB read, and a row may be 1 MiB: a page is `SWEEP_PAGE` rows, so a step ends before it
 * has read more than this and one page (8 MiB at the very worst, about 2 MiB of the longest descriptions Jira allows).
 */
export const SWEEP_BYTES = 2 * 1024 * 1024;
/** Rows one read takes, so that the bytes are counted between reads. */
const SWEEP_PAGE = 8;
/** The people whose notifications one step of the cleaning goes through. */
const SWEEP_RECIPIENTS = 10;

/** Digests of the titles and of the labels a read ever wrote into the task, kept past the restriction to clean copies with. */
const titlesOf = (ext: any): Set<string> => new Set([...(ext?.from_jira?.title !== undefined ? [ext.from_jira.title] : []), ...digestsOfSeen(ext?.from_jira?.titles_ever)]);
const descriptionsOf = (ext: any): Set<string> => new Set([...(ext?.from_jira?.description !== undefined ? [ext.from_jira.description] : []), ...digestsOfSeen(ext?.from_jira?.descriptions_ever)]);
/** Whether `text` is a title or a description that a read ever put on the task (or the field went past the bound, and nothing can be told from Jira's). */
const isEver = (ext: any, field: "title" | "description", text: unknown): boolean => {
  if (typeof text !== "string" || !text) return false;
  if (ext?.from_jira?.[field === "title" ? "titles_over" : "descriptions_over"]) return true;
  return (field === "title" ? titlesOf(ext) : descriptionsOf(ext)).has(textDigest(text));
};
const labelsOf = (ext: any): Set<string> => new Set([...digestsOfSeen(ext?.from_jira?.labels), ...digestsOfSeen(ext?.from_jira?.labels_ever)]);

/**
 * Take a held task's synced content out, and mark it so nothing is read into or pushed from it until Jira lifts the level. The
 * mark carries the time of the read that found the level (`restricted_at`): a read of the issue that was fetched before it is
 * older news and is skipped, as is any read at that same time.
 *
 * Two rules decide what goes. The task's own fields (title, description, labels) keep what a person or an agent wrote here (see
 * `contentOf`). A copy of them goes whenever it may hold what Jira said, without asking whose text it is, because a person's own text is
 * safe in the task field or in the row `keepReplaced` writes: the comments Jira brought in (the ones posted from here stay), the history
 * rows of the fields that went, the Jira activity rows (a commit or a pull request linked to the task is not Jira's), the title of a
 * session started from the task and its short title, and every notification about the task once a read wrote its title.
 * What was waiting to be pushed is held for the lift and sent then. Safe to run again: a task already marked only moves its time forward.
 *
 * What is bounded stays in this transaction (the task, its sessions). The rest is read in pages (`sweepRestricted`): the first runs here, and a
 * task with more rows than `SWEEP_ROWS` goes on in scheduled steps that stop when the level is lifted.
 */
export async function redactRestricted(ctx: any, task: Doc<"tasks">, at: number, now: number): Promise<{ redacted: boolean }> {
  const ext: any = task.external;
  if (!ext) return { redacted: false };
  if (ext.restricted) {
    // A newer read of a task already held also starts its cleaning again: a step that failed ends the chain, and this is what restarts it.
    if (at > (ext.restricted_at ?? 0)) {
      await ctx.db.patch(task._id, { external: { ...ext, restricted_at: at } });
      await startSweep(ctx, task, titlesOf(ext).size > 0);
    }
    return { redacted: false };
  }
  const gone = contentOf(task);
  const goneFields = new Set<string>([...(gone.title ? ["title"] : []), ...(gone.description ? ["description"] : []), ...(gone.labels.length ? ["labels"] : [])]);
  const placeholder = restrictedTitle(ext.identifier);
  // What Jira held per field goes with the content that went, and so does the time of our last push of it: once the level is lifted,
  // a text Jira still holds applies like a first read (a digest of it would call the placeholder ours and leave it), and a push of the
  // field is not judged against a value that is no longer here. A field that stays keeps its record, so a lifted read applies it only
  // when Jira moved off what we last saw. The labels that stay keep their digests of what Jira held, so that a label Jira drops
  // meanwhile is told from one that was only ever put on here.
  const without = (rec: Record<string, any> | undefined) => Object.fromEntries(Object.entries(rec ?? {}).filter(([f]) => !goneFields.has(f)));
  const seen: Record<string, string> = without(ext.seen);
  // A Jira label a person took off here whose removal waits to be sent (a task filed elsewhere, a push in flight) is remembered as a digest: the
  // record of what Jira held keeps it, so the push after the lift takes it off in Jira and the read does not bring it back. Never the text.
  const pending = new Set<string>([...(ext.push_fields ?? []), ...(ext.push_queued ?? []), ...(ext.held_fields ?? [])]);
  const onTask = new Set(labelList(task.labels).flatMap((l) => [textHash(l), textHash(canonicalLabel(l))]));
  const removed = pending.has("labels") ? [...digestsOfSeen(ext.seen?.labels)].filter((d) => !onTask.has(d)) : [];
  if (gone.labels.length) {
    const held = digestsOfSeen(ext.seen?.labels);
    const stays = labelList(task.labels).filter((l) => !gone.labels.includes(l) && held.has(textHash(l)));
    const digests = [...new Set([...stays.map(textHash), ...removed])].sort().join(" ");
    if (digests) seen.labels = digests;
  }
  // The titles and labels that ever came from Jira stay on record: a copy made earlier may hold one that a later read replaced.
  const labelsEver = [...labelsOf(ext)].join(" ");
  const titlesEver = [...titlesOf(ext)].join(" ");
  const descriptionsEver = [...descriptionsOf(ext)].join(" ");
  const from_jira: Record<string, string> = {
    ...without(ext.from_jira),
    ...(labelsEver ? { labels_ever: labelsEver } : {}),
    ...(titlesEver ? { titles_ever: titlesEver } : {}),
    ...(descriptionsEver ? { descriptions_ever: descriptionsEver } : {}),
  };
  const field_ts = without(ext.field_ts);
  // What waited to be pushed is sent after the lift: not a field that went, whose value is no longer here to send.
  const waiting = [...new Set<string>([...(ext.push_fields ?? []), ...(ext.push_queued ?? []), ...(ext.held_fields ?? [])])].filter((f) => !goneFields.has(f) || (f === "labels" && removed.length > 0));
  // What was said of our own writes that went unanswered stays for the fields that stay: a newer edit made under the level is judged against it.
  const sent = without(ext.sent);
  const { assignee_label: _a, state_name: _s, seen: _n, from_jira: _j, last_error: _e, field_ts: _t, pushed_over: _o, push_lease: _l, push_fields: _f, push_queued: _q, held_fields: _h, lifted_at: _u, sent: _sent, ...rest } = ext;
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
      ...(Object.keys(sent).length ? { sent } : {}),
      ...(waiting.length ? { held_fields: waiting } : {}),
    },
    updated_at: now,
    last_comment_at: now,
  });

  // A session started from the task is named after it, and its short title is made from that name. Whatever session holds a title
  // that ever came from Jira (the title cut where a session cuts it, one a later read replaced, one the person has retitled the task
  // from since) takes the placeholder, and every session of the task loses a short title made from them.
  const titles = titlesOf(ext);
  if (titles.size > 0) {
    const same = (t: unknown) => isEver(ext, "title", t);
    const byTask = await ctx.db.query("conversations").withIndex("by_active_task", (q: any) => q.eq("active_task_id", task._id)).take(200);
    const ids = new Set<string>([...(task.conversation_ids ?? []), ...(task.first_linked_conversation ? [task.first_linked_conversation] : []), ...byTask.map((c: any) => c._id)].map(String));
    for (const id of ids) {
      const conversation = await ctx.db.get(id as Id<"conversations">);
      if (!conversation) continue;
      const earlier: string[] = conversation.earlier_titles ?? [];
      await ctx.db.patch(conversation._id, {
        ...(same(conversation.title) ? { title: placeholder } : {}),
        ...(earlier.some(same) ? { earlier_titles: earlier.filter((t) => !same(t)) } : {}),
        ...(conversation.short_title ? { short_title: undefined } : {}),
      });
    }
  }

  await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: "sync_restricted", created_at: now });
  // The copies (comments, history, events, notifications) are cleaned in scheduled steps that count rows and bytes: this transaction marks and redacts the task alone.
  await startSweep(ctx, task, titles.size > 0);
  return { redacted: true };
}

/** Begins the cleaning of the copies of a task (scheduled steps, `sweepRestricted`); safe to begin again over a cleaning that ran or died half way. */
const startSweep = async (ctx: any, task: Doc<"tasks">, title: boolean) =>
  await ctx.scheduler.runAfter(0, internal.issuePush.sweepCopies, { task_id: task._id, sweep: { stage: "comments", title, before: task.source === "import" ? { title: true, description: true, labels: true } : {} } });

/** Where the cleaning of the copies of a restricted task stands: the table it is in, the page it reached, and what it carries between pages. */
export type Sweep = { stage: "comments" | "history" | "events" | "notifications"; cursor?: number; strict?: boolean; before?: Record<string, boolean>; after?: string; title?: boolean; page?: number };
const STAGES: Sweep["stage"][] = ["comments", "history", "events", "notifications"];

/**
 * One step of the cleaning of the copies a restricted task has (docs S14), reading at most `maxRows` (`SWEEP_ROWS`) rows, and the state to go on
 * from, or null when it is done. Every action is safe to repeat. It does nothing for a task that is no longer restricted: a level
 * lifted meanwhile has had its comments and fields read in again, and those are not for this step to take out.
 */
export async function sweepRestricted(ctx: any, task: Doc<"tasks">, sweep: Sweep, maxRows = SWEEP_ROWS): Promise<Sweep | null> {
  const ext: any = task.external;
  if (!ext?.restricted) return null;
  const placeholder = restrictedTitle(ext.identifier);
  const record = labelsOf(ext);
  // A value of a title or a description row that is a text Jira ever had, whoever typed it last (a person who put it back is not its author).
  const fromJiraText = (field: string, value: unknown): boolean => (field === "title" || field === "description") && isEver(ext, field, value);
  const fromJira = (list: string | undefined) => {
    const all = parseStoredList(list);
    const mine = all.filter((l) => !record.has(textHash(l)));
    return mine.length === all.length ? undefined : storeList(mine);
  };
  let budget = maxRows;
  let bytes = 0;
  let state: Sweep = sweep;
  while (budget > 0 && bytes < SWEEP_BYTES) {
    const { stage } = state;
    const advance = (): Sweep | null => {
      const { cursor: _c, strict: _s, page: _p, ...keep } = state;
      return STAGES.indexOf(stage) + 1 < STAGES.length ? { ...keep, stage: STAGES[STAGES.indexOf(stage) + 1] } : null;
    };
    if (stage === "notifications") {
      // A notification that quoted a title that ever came from Jira goes for everyone who could have been sent one: the owner, the
      // assignee, whoever follows the task and the members of the team it is routed to. Each is replaced, whatever it says.
      if (!state.title) return null;
      const source = ext.source_id ? await ctx.db.get(ext.source_id) : null;
      const teamId = task.team_id ?? source?.team_id;
      const members = teamId ? await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect() : [];
      const followers = await ctx.db.query("entity_subscriptions").withIndex("by_entity", (q: any) => q.eq("entity_type", "task").eq("entity_id", String(task._id))).collect();
      const assignee = task.assignee ? ctx.db.normalizeId("users", task.assignee) : null;
      const people = [...new Set([task.user_id, assignee, ...members.map((m: any) => m.user_id), ...followers.map((f: any) => f.user_id)].filter(Boolean).map(String))].sort();
      // Where it stopped is the last person done, not a place in the list: the list is made again at every step, and a member who left
      // meanwhile (or joined) would move every place after them. A person who left before their step is not in the list, and their notifications stay.
      const todo = people.filter((p) => state.after === undefined || p > state.after);
      const batch = todo.slice(0, SWEEP_RECIPIENTS);
      for (const recipient of batch) {
        const quoted = await ctx.db.query("notifications").withIndex("by_recipient_entity", (q: any) => q.eq("recipient_user_id", recipient).eq("entity_id", String(task._id))).collect();
        for (const n of quoted) if (n.entity_type === "task" && n.message !== placeholder) await ctx.db.patch(n._id, { message: placeholder });
      }
      return todo.length > batch.length ? { ...state, after: batch[batch.length - 1] } : null;
    }
    const table = stage === "comments" ? "task_comments" : stage === "history" ? "task_history" : "external_events";
    const index = stage === "history" ? "by_task_id" : "by_task_created";
    // Convex allows one paginated query to a function, so a page is a `take` from where the last one ended: by the time a row was
    // created (`_creationTime` for the history, which is unique), and from the same time again when a page ended inside rows of one time.
    const { cursor, strict } = state;
    const want = Math.min(budget, state.page ?? SWEEP_PAGE);
    const rows: any[] = await ctx.db.query(table).withIndex(index, (q: any) => {
      const own = q.eq("task_id", task._id);
      if (cursor === undefined) return own;
      return stage === "history" ? own.gt("_creationTime", cursor) : strict ? own.gt("created_at", cursor) : own.gte("created_at", cursor);
    }).take(want);
    budget -= rows.length + 1;
    const pageBytes = rows.reduce((sum, row) => sum + new TextEncoder().encode(JSON.stringify(row)).length, 0);
    bytes += pageBytes;
    const stamp = (row: any): number => (stage === "history" ? row._creationTime : row.created_at);
    const done = rows.length < want;
    const end = rows.length ? stamp(rows[rows.length - 1]) : cursor;
    const before: Record<string, boolean> = { ...(state.before ?? {}) };
    let deleted = 0;
    for (const row of rows) {
      if (stage === "comments") {
        // The comments Jira brought in go. Those posted from here stay.
        if (row.external && !row.external.ours) { await ctx.db.delete(row._id); deleted++; }
      } else if (stage === "events") {
        // Only what Jira's own activity quoted: a commit or a pull request that names the task says nothing of the issue.
        if (row.source === "jira") await ctx.db.patch(row._id, { title: placeholder, summary: undefined, ...(row.issue ? { issue: { ...row.issue, title: undefined } } : {}) });
      } else if (row.action === "updated" && CONTENT_FIELDS.includes(row.field as Content)) {
        // The rows of the content fields. What a read of Jira wrote goes, whichever field it was: the row of a read, and the labels of a
        // row a person wrote that a read added. A row a person or an agent wrote stays, without the value it replaced when that was
        // Jira's (the row after a read, or the first row of an imported task). The row that kept a text a read replaced is not touched.
        if (row.actor_type === "system") {
          await ctx.db.delete(row._id);
          deleted++;
          before[row.field] = true;
          continue;
        }
        if (row.field === "labels") {
          const [old_value, new_value] = [fromJira(row.old_value), fromJira(row.new_value)];
          if (old_value !== undefined || new_value !== undefined) await ctx.db.patch(row._id, { old_value: old_value ?? row.old_value, new_value: new_value ?? row.new_value });
        } else {
          // Both values of the row are checked against everything Jira ever said of the field, and the value a read replaced goes too.
          const old_value = (before[row.field] || fromJiraText(row.field, row.old_value)) && row.old_value ? "" : undefined;
          const new_value = fromJiraText(row.field, row.new_value) && row.new_value ? "" : undefined;
          if (old_value !== undefined || new_value !== undefined) await ctx.db.patch(row._id, { ...(old_value !== undefined ? { old_value } : {}), ...(new_value !== undefined ? { new_value } : {}) });
        }
        before[row.field] = false;
      }
    }
    if (!done) {
      // A page that ended inside rows of one time and read nothing newer: the next one is twice as long (up to the step's rows, and while it
      // stays inside the step's bytes), and only a time held by more rows than that is gone past. A page that deleted rows made room for the
      // rest of the time, which the same read finds next: stepping past it would leave them.
      const stuck = stage !== "history" && end === cursor;
      state = { ...state, before, cursor: end, strict: stuck && deleted === 0 && (want >= maxRows || pageBytes * 2 > SWEEP_BYTES), page: stuck ? Math.min((state.page ?? SWEEP_PAGE) * 2, maxRows) : undefined };
      continue;
    }
    const next = advance();
    if (!next) return null;
    state = next;
  }
  return state;
}

/**
 * The read that lifted the level has landed: push what was waiting for it (the fields the read did not take Jira's value for), and
 * the labels a person kept on the task that Jira does not hold (the read keeps them next to Jira's, see the adapter's `diff`).
 */
export async function afterLift(ctx: any, before: Doc<"tasks">, after: Doc<"tasks"> | null): Promise<void> {
  const ext: any = after?.external;
  if (!after || !ext || ext.restricted) return;
  // A held field is ours until it is sent (S5): the read took none of them (`updateTaskFromIssue` leaves them out of what it applies), and each goes
  // once, with the value the task holds now. The list is cleared by the push that lands (`heldAfter`), not here, so a push that fails keeps it.
  const fields = new Set<string>(before.external?.held_fields ?? []);
  if (ext.seen?.labels !== undefined && labelsSeen(labelList(after.labels)) !== ext.seen.labels) fields.add("labels");
  if (fields.size > 0) await ctx.scheduler.runAfter(0, internal.issueSync.pushTask, { task_id: after._id, fields: [...fields] });
  // The comments a person asked to push while the task was restricted (`pushComment` marked them) go now, the oldest first, one a second.
  // Each mark goes when its comment is sent, so one that failed, or that meets a new level first, stays for the next lift.
  const marked = (before.external?.comments_waiting ?? []) as Id<"task_comments">[];
  const live: Id<"task_comments">[] = [];
  for (const id of marked) if (await ctx.db.get(id)) live.push(id);
  for (const [i, id] of live.entries()) await ctx.scheduler.runAfter(i * 1000, internal.issueSync.pushComment, { comment_id: id });
  // A comment deleted meanwhile has nothing to send and no later step to clear its mark.
  if (live.length !== marked.length) {
    const { comments_waiting: _c, ...kept } = (await ctx.db.get(after._id)).external;
    await ctx.db.patch(after._id, { external: live.length ? { ...kept, comments_waiting: live } : kept });
  }
}

/**
 * An event of Jira's activity that was scheduled before the level and runs after it: it carries the issue's title, and a task that is
 * restricted when it runs takes the placeholder in its place, as the rows written before it did.
 */
export async function withheldEvent<A extends { source: string; title: string; summary?: string; task_ids?: Id<"tasks">[]; issue?: { provider: string; key: string; url?: string; title?: string } }>(ctx: any, args: A): Promise<A> {
  if (args.source !== "jira") return args;
  for (const id of args.task_ids ?? []) {
    const task = await ctx.db.get(id);
    if (task?.external?.restricted) return { ...args, title: restrictedTitle(task.external.identifier), summary: undefined, ...(args.issue ? { issue: { ...args.issue, title: undefined } } : {}) };
  }
  return args;
}
