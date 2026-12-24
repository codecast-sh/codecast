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

/** Who made a change, as the writer knows them: a codecast user and the session they wrote from. */
export type ChangeBy = { user_id?: Id<"users">; conversation_id?: Id<"conversations"> };

export type NoteChange = { reason: "reopened" | "assigned" | "edited" | "unblocked"; detail?: string };

/** A change the tracker made, with what the tracker says of who made it (lib/taskWakeAuthor trackerActorMayWake). */
export type TrackerActor = { name?: string; bot?: boolean; role?: string; provider: string };

export type Note = {
  /** A comment landed (a person's in codecast, or the tracker's). */
  comment_id?: Id<"task_comments">;
  /** The tracker's word on who wrote that comment, when it came from a tracker. */
  author?: TrackerWho;
  /** A comment codecast pushed came back: this tracker account is codecast's own voice there. */
  echo_of?: string;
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
