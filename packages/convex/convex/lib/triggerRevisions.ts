// A trigger's history, a page at a time: its edits (agent_task_revisions) and
// the firings its precheck skipped (agent_task_precheck_skips).
//
// Every revision holds a whole prompt, so a trigger edited 500 times carries
// 40 MB of history, and one that fires every 10 seconds gathers thousands of
// skips a day: more than one query may return or one mutation may read.
// Whoever goes through a history takes it in pages.
import { getConvexSize } from "convex/values";
import type { TaskCtx } from "./agentTaskRows";
import type { Doc, Id } from "../_generated/dataModel";

const PAGE_BYTES = 6 * 2 ** 20;
const REVISION_PAGE_ROWS = 200;
const ERASE_PAGE_ROWS = 1000;

/** The rows a query yields until the next one would pass either limit, never fewer than one; `more` when some are left. */
async function takePage<T>(query: AsyncIterable<T>, maxRows: number, maxBytes: number): Promise<{ rows: T[]; bytes: number; more: boolean }> {
  const rows: T[] = [];
  let bytes = 0;
  for await (const row of query) {
    const size = getConvexSize(row as any);
    if (rows.length > 0 && (bytes + size > maxBytes || rows.length >= maxRows)) return { rows, bytes, more: true };
    rows.push(row);
    bytes += size;
  }
  return { rows, bytes, more: false };
}

/** The newest revisions below `before` (of all of them when it is left out), newest first, up to a page; `more` when older ones are left. */
async function revisionPage(ctx: { db: any }, taskId: Id<"agent_tasks">, before?: number): Promise<{ rows: Doc<"agent_task_revisions">[]; more: boolean }> {
  return await takePage<Doc<"agent_task_revisions">>(
    ctx.db
      .query("agent_task_revisions")
      .withIndex("by_task", (q: any) => (before === undefined ? q.eq("task_id", taskId) : q.eq("task_id", taskId).lt("revision", before)))
      .order("desc"),
    REVISION_PAGE_ROWS,
    PAGE_BYTES,
  );
}

// One history row: who changed which fields of the trigger, from where, with
// the editable surface as it stood before. Edits and the verbs (pause,
// resume, run now, cancel) both write it, so a trigger never changes state
// without the history saying who did it.
export async function appendRevision(ctx: TaskCtx, taskId: Id<"agent_tasks">, before: Doc<"agent_task_revisions">["before"], actor: { userId: Id<"users">; source: "cli" | "web" }, changed: string[]): Promise<void> {
  // Only the newest row: each one holds a whole prompt, and reading a history
  // of 500 edits took 40 MB, past which the trigger could not be edited at all.
  const newest = await ctx.db
    .query("agent_task_revisions")
    .withIndex("by_task", (q: any) => q.eq("task_id", taskId))
    .order("desc")
    .first();
  await ctx.db.insert("agent_task_revisions", {
    task_id: taskId,
    revision: (newest?.revision ?? 0) + 1,
    actor_user_id: actor.userId,
    source: actor.source,
    changed_fields: changed,
    before,
    created_at: Date.now(),
  });
}

/** Triggers whose prompt codecast writes anew for each message and each session (prShepherd.ts). */
const WRITTEN_BY_CODECAST: ReadonlySet<string> = new Set(["pr_shepherd"]);

const eventOf = (version: { event_filter?: { event_type: string } } | null | undefined) => version?.event_filter?.event_type ?? "";

/**
 * A page of the history as a reader sees it: the prompts of a trigger codecast wrote are left out, each was made for the
 * session it then belonged to. An edit of its schedule clears the event, so the first version kept says what it was made as.
 */
export async function shownRevisionPage(ctx: { db: any }, task: Doc<"agent_tasks">, before?: number): ReturnType<typeof revisionPage> {
  const { rows, more } = await revisionPage(ctx, task._id, before);
  const first: Doc<"agent_task_revisions"> | null = await ctx.db.query("agent_task_revisions").withIndex("by_task", (q: any) => q.eq("task_id", task._id)).order("asc").first();
  if (![task, first?.before].some((version) => WRITTEN_BY_CODECAST.has(eventOf(version)))) return { rows, more };
  return { rows: rows.map((r) => (r.before ? { ...r, before: { ...r.before, prompt: "(an earlier prompt of this trigger, written for the session it had then, is not shown)" } } : r)), more };
}

/** Delete one page of a deleted trigger's edits and skips, the two sharing its limits. Returns whether any are left. */
export async function eraseHistoryPage(ctx: TaskCtx, taskId: Id<"agent_tasks">): Promise<boolean> {
  let rowsLeft = ERASE_PAGE_ROWS;
  let bytesLeft = PAGE_BYTES;
  for (const table of ["agent_task_revisions", "agent_task_precheck_skips"]) {
    const { rows, bytes, more } = await takePage<{ _id: string }>(ctx.db.query(table).withIndex("by_task", (q: any) => q.eq("task_id", taskId)), rowsLeft, bytesLeft);
    for (const row of rows) await ctx.db.delete(row._id);
    if (more) return true;
    rowsLeft -= rows.length;
    bytesLeft -= bytes;
  }
  return false;
}
