// What the server says about a run, and where it goes (docs/architecture/changes.md CH11): on the change the run
// carries, with a copy of what its followers need on the task, or on the task when the run has no change. Apart from
// lib/changeNotes, which every list of changes loads: a task's comment brings the task module with it.
import type { ChangeNoteKind } from "@codecast/shared/contracts/codeChange";
import type { Doc, Id } from "../_generated/dataModel";
import { insertTaskComment } from "../tasks";
import { addChangeNote } from "./changeNotes";
import { taskStillOf } from "./changeTasks";

type Ctx = { db: any; scheduler?: any; runMutation?: any };
type Run = Pick<Doc<"workflow_runs">, "user_id" | "workspace" | "change_id" | "task_id" | "primary_conversation_id"> & { _id?: Id<"workflow_runs"> };

/** What a linked task hears of its change's runs: what stops the work, and what a reviewer said. */
const COPIED: ReadonlySet<ChangeNoteKind> = new Set(["blocker", "review"]);
/** The newest entries read to see whether the same words are already there. */
const RECENT = 30;

/** What is said: by a run, or on a change by someone else, whose `_id` is then left out. */
export type RunNote = {
  kind: ChangeNoteKind;
  text: string;
  /** Who a task's copy is signed by. */
  author: string;
  /** Said once: nothing is written when the newest entries hold these very words. */
  once?: boolean;
  /** Put on the task as well, whatever its kind. */
  copy?: boolean;
  /** Who a task's comment notifies (insertTaskComment). */
  notify?: Parameters<typeof insertTaskComment>[4];
  /** The session that says it, when it is not the run's own log. */
  from?: Id<"conversations">;
  /** Whose words they are, when they are not the run's owner's. */
  by?: Id<"users">;
};

/** Say something about a run's work. Null when it is written nowhere: a run with neither a change nor a task has no place for it. `note_id` is its entry on the change, `comment_id` its copy on the task. */
export async function noteOnRun(ctx: Ctx, run: Run, note: RunNote): Promise<{ note_id?: Id<"change_notes">; comment_id?: Id<"task_comments"> } | null> {
  const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const says = note.from ?? run.primary_conversation_id;
  const from = says ? { conversation_id: says } : {};
  let note_id: Id<"change_notes"> | undefined;
  if (change) {
    const recent: Doc<"change_notes">[] = note.once ? await ctx.db.query("change_notes").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).order("desc").take(RECENT) : [];
    note_id = recent.find((n) => n.text === note.text)?._id ?? await addChangeNote(ctx, change, { user_id: note.by ?? run.user_id, kind: note.kind, text: note.text, ...(run._id ? { run_id: run._id } : {}), ...from });
    if (!note.copy && !COPIED.has(note.kind)) return { note_id };
  }
  const task = await taskStillOf(ctx, run);
  // A carrier's page is its change's: a second copy there reaches nobody new.
  if (!task || (change && task.carrier_of)) return change ? { note_id } : null;
  const recent: Doc<"task_comments">[] = note.once ? await ctx.db.query("task_comments").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).order("desc").take(RECENT) : [];
  const comment_id: Id<"task_comments"> | undefined = recent.some((c) => c.text === note.text) ? undefined : await insertTaskComment(ctx, task._id, { author: note.author, comment_type: note.kind, text: note.text, ...from }, undefined, note.notify);
  return { ...(note_id ? { note_id } : {}), ...(comment_id ? { comment_id } : {}) };
}

/** What a command names a run by (`cast workflow resume <ref>`): its change, since the change's task may have another change's run, else its task, else itself. */
export async function runRefOf(ctx: { db: any }, run: { _id: Id<"workflow_runs">; change_id?: Id<"code_changes">; task_id?: Id<"tasks"> }): Promise<string> {
  const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const task: Doc<"tasks"> | null = run.task_id ? await ctx.db.get(run.task_id) : null;
  return change?.short_id || task?.short_id || String(run._id);
}
