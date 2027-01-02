// An issue under a Jira security level, or limited to project roles (issue-sync.md S15). It is visible to only some of the people
// who can see the project, and the team is those people and more, so such an issue is not imported, and one already held stops
// syncing and is taken out of every copy that holds what Jira said. Plain functions over `ctx.db`, no Convex function of their own.

import type { Doc, Id } from "../_generated/dataModel";
import { parseStoredList, storeList } from "@codecast/shared/tasks";
import { overtaken, type NormalizedIssue } from "./issueMapping";
import { canonicalDescription, canonicalLabel, canonicalLabels, canonicalTitle, digestsOfSeen, labelsSeen, textHash } from "./issueProviders/jiraMapping";
import { internal } from "../_generated/api";
import { patchWithDigests, withDigests } from "./issueDigests";

/** What stays on a task whose issue is restricted: its key, and nothing the issue said. */
export const restrictedTitle = (identifier: string): string => `${identifier} (restricted in Jira)`;

/** The fields that hold what the issue said. */
const CONTENT_FIELDS = ["title", "description", "labels"] as const;
type Content = (typeof CONTENT_FIELDS)[number];

/** A list of digests with `add` on its end (one that is there already moves to it), the oldest dropped past `cap`. */
const remember = (list: string | undefined, add: string[], cap: number): string => [...new Set([...(list ? list.split(" ") : []).filter((d) => !add.includes(d)), ...add])].filter(Boolean).slice(-cap).join(" ");
/** How many digests of the texts a field ever had are kept (`EVER_KEPT`). Past it the oldest go and the field is marked (`over`): what is then unknown is taken for Jira's. */
const EVER_KEPT = 200;
/** `list` with `add` on its end, within `EVER_KEPT`, and whether a digest was dropped now or before. */
const rememberTexts = (list: string | undefined, add: string[], dropped: string | undefined): { list: string; over: string | undefined } => {
  const all = [...new Set([...(list ? list.split(" ") : []), ...add])].filter(Boolean);
  return { list: all.slice(-EVER_KEPT).join(" "), over: dropped || all.length > EVER_KEPT ? "1" : undefined };
};
/** How many digests of the texts Codecast wrote are kept a field (`external.wrote_ever`). */
const OWN_KEPT = 50;
/** The digests of the texts Codecast wrote that Jira accepted or may have (`wrote_ever`, and `sent` for an answer that never came), per field. They answer one question, whether a text is ours. */
export const ownOf = (ext: any): Record<Content, Set<string>> => ({
  title: new Set([...digestsOfSeen(ext?.wrote_ever?.title), ...(ext?.sent?.title ?? [])]),
  description: new Set([...digestsOfSeen(ext?.wrote_ever?.description), ...(ext?.sent?.description ?? [])]),
  labels: digestsOfSeen(ext?.wrote_ever?.labels),
});
/** What an issue made from a task holds is what the task said: the first `wrote_ever` of a task born here. */
export const createdOwn = (issue: { title: string; description?: string; labels: readonly string[] }): Record<string, string> | undefined => {
  const own = wroteAfter(undefined, { title: [textHash(issue.title)], description: issue.description ? [textHash(issue.description)] : [], labels: issue.labels.map(textHash) });
  return Object.keys(own).length ? own : undefined;
};
const EVER_OF: Record<Content, string> = { title: "titles_ever", description: "descriptions_ever", labels: "labels_ever" };
/** `wrote_ever` with the digests of what a push wrote added: only a text Jira never said first. What Jira ever said is Jira's, whoever put it back. */
export const wroteAfter = (ext: any, own: Partial<Record<Content, string[]>>): Record<string, string> => {
  const out: Record<string, string> = { ...ext?.wrote_ever };
  for (const [field, digests] of Object.entries(own)) {
    const said = digestsOfSeen(ext?.from_jira?.[EVER_OF[field as Content]]);
    const ours = (digests ?? []).filter((d) => !said.has(d));
    if (ours.length) out[field] = remember(out[field], ours, OWN_KEPT);
  }
  return out;
};
/**
 * The unconfirmed fields (edited here, not yet accepted) that a read of Jira shows with our value now: Jira has them, so they are unconfirmed no more. A field in flight or held is the push's to settle,
 * and a read older than our write of the field, or fetched before a push ended, says nothing about it (`readAfter` judges a read the same way).
 */
export const shownAsOurs = (task: any, issue: NormalizedIssue, inFlight: ReadonlySet<string>): string[] => {
  if (issue.provider !== "jira" || !issue.seen) return [];
  const ours: Record<string, string> = { title: textHash(canonicalTitle(task.title ?? "")), description: textHash(canonicalDescription(task.description ?? "")), labels: labelsSeen(canonicalLabels(task.labels)) };
  return (task.external?.unconfirmed ?? []).filter((f: string) => ours[f] !== undefined && !inFlight.has(f) && issue.seen![f] === ours[f] && issue.remote_updated_at >= (task.external.field_ts?.[f] ?? 0) && !overtaken(task.external, issue, f));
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
  own: Partial<Record<Content, Set<string>>> = {},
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
  // A text Codecast wrote and Jira holds (or gave back) is the person's own, whoever's it looks like: it is no record of what Jira said.
  if (values.title !== undefined && !own.title?.has(textDigest(values.title))) {
    out.title = textDigest(values.title);
    // Every title a read wrote, and the title as a session cuts it, to find the copies a later read of another title left behind.
    const ever = rememberTexts(prev?.titles_ever, [textDigest(values.title), textDigest(values.title.slice(0, SESSION_TITLE_CHARS))], prev?.titles_over);
    out.titles_ever = ever.list;
    if (ever.over) out.titles_over = ever.over;
  }
  if (values.description !== undefined && !own.description?.has(textDigest(values.description))) {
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
    const wrote = values.labels.map(textHash).filter((d) => (!before.has(d) || known.has(d)) && !own.labels?.has(d));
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
  const record = labelsOf(task.external);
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
 * that stays (docs S15). Nothing is written for a value that came from Jira, nor for the placeholder.
 */
export async function keepReplaced(ctx: any, task: Doc<"tasks">, diff: { title?: string; description?: string; labels?: string[]; status?: string; assignee?: string | null }, now: number): Promise<void> {
  const record = labelsOf(task.external);
  const placeholder = restrictedTitle(task.external?.identifier ?? "");
  const kept: Array<[string, string]> = [];
  if (diff.title !== undefined && task.title && task.title !== placeholder && !isEver(task.external, "title", task.title)) kept.push(["title", task.title]);
  if (diff.description !== undefined && task.description && !isEver(task.external, "description", task.description)) kept.push(["description", task.description]);
  if (diff.labels !== undefined) {
    // Only a label of a person's that the read takes off: one that stays needs no row.
    const staying = new Set(diff.labels);
    const lost = labelList(task.labels).filter((l) => !record.has(textHash(l)) && !staying.has(l));
    if (lost.length > 0) kept.push(["labels", storeList(lost)]);
  }
  // The edits made here that the lift's read replaces and that are not words: those that waited when the level came, and those a person made since. A label removed
  // here cannot be named (it is Jira's text under a level), so the row says only that it was not sent.
  const dropped = task.external?.dropped;
  if (dropped) {
    const since = await editedSince(ctx, task._id, dropped.at);
    const edited = (field: string) => dropped.fields.includes(field) || since.all || since.fields.has(field);
    for (const field of ["status", "assignee"] as const) {
      const value = (task as any)[field];
      if (diff[field] !== undefined && value && String(value) !== String(diff[field]) && edited(field)) kept.push([field, String(value)]);
      // One that was cleared here has no text to keep: the row says it was not sent.
      else if (diff[field] != null && !value && edited(field)) kept.push([field, `the ${field} cleared here was not sent`]);
    }
    if (diff.description !== undefined && !task.description && dropped.fields.includes("description")) kept.push(["description", "a description cleared here was not sent"]);
    if (diff.labels !== undefined && (since.removed || since.all || dropped.fields.includes("labels"))) kept.push(["labels", "a label change made here was not sent"]);
  }
  for (const [field, old_value] of kept) await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: KEPT_ACTION, field, old_value, created_at: now });
}

/**
 * What a person edited since `at`, as the history says: the fields with a row of theirs, and whether one of those rows took a label off. The rows are read in pages
 * that stop at the step's rows and bytes (`SWEEP_ROWS`, `SWEEP_BYTES`), so a long history cannot take the lift past what a transaction may read. Past them nothing is known,
 * and `all` says to count every field as edited: a row too many costs a line of history, a row too few a person's edit that is nowhere.
 */
async function editedSince(ctx: any, taskId: Id<"tasks">, at: number): Promise<{ fields: Set<string>; removed: boolean; all: boolean }> {
  const out = { fields: new Set<string>(), removed: false, all: false };
  let [rows, bytes, cursor] = [0, 0, undefined as number | undefined];
  while (rows < SWEEP_ROWS && bytes < SWEEP_BYTES) {
    const page: any[] = await ctx.db.query("task_history").withIndex("by_task_id", (q: any) => (cursor === undefined ? q.eq("task_id", taskId).gte("_creationTime", at) : q.eq("task_id", taskId).gt("_creationTime", cursor))).take(SWEEP_PAGE);
    for (const h of page) {
      bytes += new TextEncoder().encode(JSON.stringify(h)).length;
      if (h.actor_type === "system" || h.action !== "updated") continue;
      out.fields.add(h.field);
      if (h.field === "labels" && parseStoredList(h.old_value ?? "").some((l: string) => !parseStoredList(h.new_value ?? "").includes(l))) out.removed = true;
    }
    if (page.length < SWEEP_PAGE) return out;
    [rows, cursor] = [rows + page.length + 1, page[page.length - 1]._creationTime];
  }
  return { ...out, all: true };
}

/**
 * May a comment a person asked for now be pushed? A Jira comment is decided where it is written and never later: not while the task is restricted,
 * and not unless the task is filed in the workspace of the source it syncs with (a note written elsewhere stays there). Other providers are asked at the push.
 */
export async function commentMayGo(ctx: any, task: Doc<"tasks">): Promise<boolean> {
  const ext: any = task.external;
  if (ext?.provider !== "jira") return true;
  if (ext.restricted) return false;
  const source = ext.source_id ? await ctx.db.get(ext.source_id) : null;
  return !!source && task.workspace === source.workspace;
}

/**
 * Why a Jira comment is not sent, the one place that chooses: the issue is under a level (`levelMoved` when the level changed since the push was asked for,
 * and it may be lifted by now), the task's source is gone (it no longer syncs), or it is filed in another workspace than its source's. Only called for a
 * comment `commentMayGo` refused or whose level moved.
 */
export async function whyNotSent(ctx: any, task: Doc<"tasks">, levelMoved = false): Promise<"restricted" | "unsynced" | "elsewhere"> {
  const ext: any = task.external;
  if (ext?.restricted || levelMoved) return "restricted";
  return ext?.source_id && (await ctx.db.get(ext.source_id)) ? "elsewhere" : "unsynced";
}

/** Send a comment to its issue, or mark it as one that stays here. Every comment written on a linked task goes through this. */
export async function schedulePushComment(ctx: any, task: any, commentId: Id<"task_comments">, marked = true) {
  // A Jira comment is decided where it is written: under a level, or in a workspace that is not the issue's, it is never sent (issue-sync.md S15).
  if (!task?.external) return;
  // It stays here for good, and the comment says so on itself (a note Codecast writes for itself does not: a person did not write it).
  if (!(await commentMayGo(ctx, task))) return void (marked && task.external.provider === "jira" && (await ctx.db.patch(commentId, { external: { provider: "jira", ours: true, not_sent: true, not_sent_why: await whyNotSent(ctx, task) } })));
  await ctx.scheduler.runAfter(0, internal.issueSync.pushComment, { comment_id: commentId, level_n: task.external.level_n ?? 0 });
}

/** The action of the row `keepReplaced` writes. A restriction leaves these rows alone. */
export const KEPT_ACTION = "text_replaced_by_sync";

/**
 * Where a task's `external` stands on the restriction after a read of its issue: restricted still when the read is the deletion of
 * a restricted issue (nothing it held comes back with the deletion), and else lifted at the time of the read that lifted it, which
 * a restricted read of the same time or before cannot take back.
 */
export function restrictionAfter(issue: { provider?: string; deleted?: boolean; remote_updated_at: number }, prev: any): Record<string, unknown> {
  if (issue.deleted && prev?.restricted) return { restricted: true, restricted_at: prev.restricted_at, ...(prev.dropped ? { dropped: prev.dropped } : {}), ...(prev.lifted_at !== undefined ? { lifted_at: prev.lifted_at } : {}), ...(prev.clear_at !== undefined ? { clear_at: prev.clear_at } : {}) };
  // The newest read that found no level: only a read of the issue says a level that is older is gone, never a time our own push stamped nor a deletion
  // or an issue marked gone (their time is our own clock, not Jira's).
  const clear = issue.provider !== "jira" ? {} : !issue.deleted ? { clear_at: Math.max(issue.remote_updated_at, prev?.clear_at ?? 0) } : prev?.clear_at !== undefined ? { clear_at: prev.clear_at } : {};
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
/** Rows one step of the cleaning reads, so that a task with a long history is cleaned in several short transactions (docs S15). */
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
/** Whether `text` is a description Jira ever said (a read put it on the task, or it was on the task when a level came). */
export const saidDescription = (ext: any, text: string | undefined): boolean => descriptionsOf(ext).has(textHash(text ?? ""));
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
 * What was waiting to be pushed is dropped, and what is written while the task is restricted is never sent. Safe to run again: a task already marked only moves its time forward.
 *
 * What is bounded stays in this transaction (the task, its sessions). The rest is read in pages (`sweepRestricted`): the first runs here, and a
 * task with more rows than `SWEEP_ROWS` goes on in scheduled steps that stop when the level is lifted.
 */
export async function redactRestricted(ctx: any, held: Doc<"tasks">, at: number, now: number): Promise<{ redacted: boolean }> {
  const task = await withDigests(ctx, held);
  const ext: any = task.external;
  if (!ext) return { redacted: false };
  if (ext.restricted) {
    // A newer read of a task already held also starts its cleaning again: a step that failed ends the chain, and this is what restarts it.
    if (at > (ext.restricted_at ?? 0)) {
      await patchWithDigests(ctx, task._id, { external: { ...ext, restricted_at: at } });
      await startSweep(ctx, task, titlesOf(ext).size > 0);
    }
    return { redacted: false };
  }
  const gone = contentOf(task);
  const goneFields = new Set<string>([...(gone.title ? ["title"] : []), ...(gone.description ? ["description"] : []), ...(gone.labels.length ? ["labels"] : [])]);
  const placeholder = restrictedTitle(ext.identifier);
  const without = (rec: Record<string, any> | undefined) => Object.fromEntries(Object.entries(rec ?? {}).filter(([f]) => !goneFields.has(f)));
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
  // Nothing that waited to be sent is kept, and nothing of the record of what Jira held: the read that lifts the level is an ordinary first read, which
  // brings Jira's value of every field (the text a person replaced stays in the history, `keepReplaced`). Only what the cleaning needs stays, and the digests
  // of our own writes that never got an answer (`sent`), which only answer "is this ours", never what to send.
  const { assignee_label: _a, state_name: _s, seen: _n, last_error: _e, field_ts: _t, pushed_over: _o, read_n: _r, push_lease: _l, push_fields: _f, push_queued: _q, unconfirmed: _y, held_fields: _h, lifted_at: _u, from_jira: _j, ...rest } = ext;
  // What waited, by name only: the lift's read says in the history which of a person's edits it replaced.
  await patchWithDigests(ctx, task._id, {
    ...(gone.title ? { title: placeholder } : {}),
    ...(gone.description ? { description: undefined } : {}),
    ...(gone.labels.length ? { labels: labelList(task.labels).filter((l) => !gone.labels.includes(l)) } : {}),
    // The names the title and the description gave rise to say what they said.
    ...(gone.title || gone.description ? { short_title: undefined } : {}),
    external: {
      ...rest,
      restricted: true,
      restricted_at: at,
      level_n: (ext.level_n ?? 0) + 1,
      synced_at: now,
      dropped: { at: now, fields: ext.unconfirmed ?? [] },
      ...(Object.keys(from_jira).length ? { from_jira } : {}),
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
 * One step of the cleaning of the copies a restricted task has (docs S15), reading at most `maxRows` (`SWEEP_ROWS`) rows, and the state to go on
 * from, or null when it is done. Every action is safe to repeat. It does nothing for a task that is no longer restricted: a level
 * lifted meanwhile has had its comments and fields read in again, and those are not for this step to take out.
 */
export async function sweepRestricted(ctx: any, held: Doc<"tasks">, sweep: Sweep, maxRows = SWEEP_ROWS): Promise<Sweep | null> {
  const task = await withDigests(ctx, held);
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
