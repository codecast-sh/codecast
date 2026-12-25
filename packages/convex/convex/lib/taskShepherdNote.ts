// What a write on a task tells its shepherd (docs/architecture/task-shepherd.md).
//
// The writers that matter call this after their own write: one indexed read of the task's shepherd row, and only a
// task somebody shepherds goes on to a scheduled mutation (taskShepherd.note) that judges who wrote it and records
// what waits. Kept small and import-light, because lib/taskWrite.ts and tasks.ts reach almost the whole backend.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import type { TrackerWho } from "./taskWakeAuthor";

type Ctx = { db: any; scheduler?: { runAfter: (ms: number, fn: any, args: any) => Promise<unknown> } };

/**
 * Who made a change, as the writer knows them: a codecast user and the session they wrote from. `agent` says an
 * agent made it (a session's call, a role, an automatic handoff): an agent's change never wakes a shepherd, whoever's
 * agent it is. A person's own press in the app names a user and no session and no agent.
 */
export type ChangeBy = { user_id?: Id<"users">; conversation_id?: Id<"conversations">; agent?: boolean };

export type NoteChange = { reason: "reopened" | "assigned" | "edited" | "unblocked"; detail?: string };

/** A change the tracker made, with what the tracker says of who made it (lib/taskWakeAuthor trackerCommentVerdict). */
export type TrackerActor = TrackerWho;

export type Note = {
  /** A comment landed (a person's in codecast, or the tracker's). */
  comment_id?: Id<"task_comments">;
  /** The tracker's word on who wrote that comment, when it came from a tracker. */
  author?: TrackerWho;
  changes?: NoteChange[];
  /** The task moved to this status category (a done or dropped one releases the shepherd). */
  closed?: "done" | "dropped";
  by?: ChangeBy;
  /** Set for a change that came from a tracker. A change from codecast with no `by` wakes nothing: nobody is named. */
  tracker?: TrackerActor;
};

/** The shepherd row of a task that has one on. */
async function shepherdOf(ctx: Ctx, taskId: Id<"tasks">) {
  const [row] = await ctx.db.query("task_shepherds").withIndex("by_task", (q: any) => q.eq("task_id", taskId)).take(1);
  return row ?? null;
}

/** Does the task's shepherd hold this comment as kept for want of a name? Then a sighting that says more may change its verdict. */
export async function shepherdKeepsUnnamed(ctx: Ctx, taskId: Id<"tasks">, commentId: Id<"task_comments">): Promise<boolean> {
  const row = await shepherdOf(ctx, taskId);
  return !!row?.enabled && (row.kept ?? []).some((k: any) => String(k.comment_id ?? "") === String(commentId) && k.why === "unnamed");
}

/** Tell the task's shepherd, if it has one: judged and recorded a moment later, in a mutation of its own. */
export async function shepherdNote(ctx: Ctx, taskId: Id<"tasks">, note: Note): Promise<void> {
  const row = await shepherdOf(ctx, taskId);
  // A row that is off may come back (a reopen), so only a row that does not exist is passed over.
  if (!row) return;
  await ctx.scheduler?.runAfter(0, (internal as any).taskShepherd.note, { task_id: taskId, ...note });
}

/**
 * What a patch on a task changes that a shepherd cares about: a new title or description, someone else on it, a
 * reopen, a close. `task` is the row before the write.
 */
export function shepherdChanges(task: any, updates: Record<string, any>): Pick<Note, "changes" | "closed"> {
  const changes: NoteChange[] = [];
  const edited = (["title", "description"] as const).filter((f) => f in updates && (updates[f] ?? "") !== (task[f] ?? ""));
  if (edited.length) changes.push({ reason: "edited", detail: edited.join(" and ") });
  if (updates.assignee && updates.assignee !== task.assignee) changes.push({ reason: "assigned", detail: String(updates.assignee) });
  let closed: Note["closed"];
  if (updates.status !== undefined && updates.status !== task.status) {
    if (isTerminalTaskStatus(task.status) && !isTerminalTaskStatus(updates.status)) changes.push({ reason: "reopened" });
    else if (!isTerminalTaskStatus(task.status) && isTerminalTaskStatus(updates.status)) closed = updates.status === "dropped" ? "dropped" : "done";
  }
  return { changes, closed };
}

/** A write by codecast (a person or a session, named by `by`) or by a tracker (`tracker`). */
export async function shepherdNoteWrite(ctx: Ctx, task: any, updates: Record<string, any>, who: { by?: ChangeBy; tracker?: TrackerActor }): Promise<void> {
  const { changes, closed } = shepherdChanges(task, updates);
  if (!changes?.length && !closed) return;
  await shepherdNote(ctx, task._id, { ...(changes?.length ? { changes } : {}), ...(closed ? { closed } : {}), ...who });
}

/** A task goes (support delete): its comments, history and shepherd rows go with it, and a session that shepherded nothing else stands its trigger down. */
export async function deleteTaskAndShepherds(ctx: Ctx, taskId: Id<"tasks">): Promise<void> {
  for (const table of ["task_comments", "task_history"] as const) {
    const rows = await ctx.db.query(table).withIndex("by_task_id", (q: any) => q.eq("task_id", taskId)).collect();
    for (const row of rows) await ctx.db.delete(row._id);
  }
  for (const row of await ctx.db.query("task_shepherds").withIndex("by_task", (q: any) => q.eq("task_id", taskId)).collect()) {
    await ctx.db.delete(row._id);
    await ctx.scheduler?.runAfter(0, (internal as any).taskShepherd.rowsGone, { conversation_id: row.conversation_id });
  }
  await ctx.db.delete(taskId);
}
