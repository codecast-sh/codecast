// What a stopped run was shipping, as the owed changes and the stop messages read it (docs/architecture/changes.md
// CH11): the run's change, else its task as before changes had records.
import type { Doc, Id } from "../_generated/dataModel";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import { canAccessTask } from "./access";
import { carrierFor } from "./changeCarrier";
import { changeEntity, changeWords } from "./changeNotice";
import { canReadChange, changeOpen, type CodeChange } from "./codeChangeRead";
import { normalizeRepository } from "./gitRefs";
import { runWorkflowOf } from "./runGraph";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;
type Task = Doc<"tasks">;

/** `task` is the one that says what the change waits for: the one a change is for now, never the carrier its run rides on. */
export type OwedWork = { change: CodeChange; task: Task | null } | { change: null; task: Task };

/** Null for a run that names neither, and for one whose change or task is gone. */
export async function owedWorkOf(ctx: Ctx, run: Pick<Run, "change_id" | "task_id">): Promise<OwedWork | null> {
  if (run.change_id) {
    const change: CodeChange | null = await ctx.db.get(run.change_id);
    return change && { change, task: change.task_id ? await ctx.db.get(change.task_id) : null };
  }
  const task: Task | null = run.task_id ? await ctx.db.get(run.task_id) : null;
  return task && { change: null, task };
}

/** Whether nobody waits for it any more. A task closed as done says nothing of a second change it has; one dropped gives up its changes too. */
export const workOver = (work: OwedWork): boolean =>
  work.change ? !changeOpen(work.change) || work.task?.status === "dropped" : isTerminalTaskStatus(work.task.status);

/** The name commands take, how people read it, and where a notice about it goes. */
export const workRef = (work: OwedWork): string => (work.change ?? work.task).short_id;
export const workWords = (work: OwedWork): string => (work.change ? changeWords(work.change) : work.task.title);
export const workEntity = (work: OwedWork) => (work.change ? changeEntity(work.change) : { entity_type: "task" as const, entity_id: String(work.task._id) });
/** How `cast flow run` is told to ship it. */
export const shipFlag = (work: OwedWork): string => (work.change ? ` --change ${work.change.short_id}` : ` --task ${work.task.short_id}`);

export const canReadWork = (ctx: Ctx, userId: Id<"users">, work: OwedWork): Promise<boolean> =>
  work.change ? canReadChange(ctx, userId, work.change) : canAccessTask(ctx, userId, work.task);

/** What the session of an owed change can do besides shipping it again (owedChanges.ts). */
export function owedWords(work: OwedWork): string {
  const ref = workRef(work);
  const wait = work.task && !isTerminalTaskStatus(work.task.status)
    ? `record what for: \`cast task dep ${work.task.short_id} --blocked-by <ref>\``
    : `give it a task that says what for: \`cast task create "<title>" --blocked-by <ref>\`, then \`cast change link ${ref} --task <that task>\``;
  const settled = work.change ? `drop it and say which: \`cast change drop ${ref} --note "<which>"\`. For any other reason only a person drops it.` : "close the task. Only a person drops it.";
  return `The change stays owed until it is live. If it has to wait, ${wait}. If the default branch has it already, or another change replaced it, ${settled}`;
}

/** Runs read to find the ones that ship: reviews and evals are runs too, and replace nothing. */
const RUNS_READ = 30;

/**
 * Every run of what this one ships, newest first: its change's, and no other change's on the same task. A run with no
 * change cannot say which of its task's changes it carried, so all of the task's runs are its work, as before changes.
 */
export async function runsOfWork(ctx: Ctx, run: Pick<Run, "change_id" | "task_id">): Promise<Run[]> {
  const read = (index: string, field: string, id: string) => ctx.db.query("workflow_runs").withIndex(index, (q: any) => q.eq(field, id)).order("desc").take(RUNS_READ);
  return run.change_id ? read("by_change", "change_id", run.change_id) : run.task_id ? read("by_task", "task_id", run.task_id) : [];
}

/** Whether a run's flow ships the change it is given. */
export const shipsIt = async (ctx: Ctx, run: Run): Promise<boolean> => sourceTakesSessionChange((await runWorkflowOf(ctx, run) as { source?: string } | null)?.source);

/** The ones of these runs that ship. */
export async function changeRunsIn(ctx: Ctx, runs: Run[]): Promise<Run[]> {
  const ships = await Promise.all(runs.map((r) => shipsIt(ctx, r)));
  return runs.filter((_, i) => ships[i]);
}

/** The runs with no change that kept a record on this run's task: the change's own from before it had a number, which its first run with one goes on from. */
export async function recordsBefore(ctx: Ctx, run: Run): Promise<Run[]> {
  if (!run.change_id || !run.task_id) return [];
  return (await runsOfWork(ctx, { task_id: run.task_id })).filter((r) => r.owed && !r.change_id && r.created_at < run.created_at);
}

type Place = { created_from_conversation?: Id<"conversations">; project_path?: string; git_remote_url?: string };
/**
 * Where a session of this person's works on the change: where its writer did, when that was their own session in its
 * repository, else the checkout of it on the machine of theirs seen last. Without either the session would open in
 * whatever folder its team has first, which can be another repository.
 */
async function placeFor(ctx: Ctx, userId: Id<"users">, change: CodeChange): Promise<Place> {
  const holds = (remote: string | null | undefined): boolean => {
    const key = repositoryKeyOfRemote(remote);
    return !!key && normalizeRepository(key) === change.repository;
  };
  const writer: Doc<"conversations"> | null = change.writer_conversation_id ? await ctx.db.get(change.writer_conversation_id) : null;
  if (writer?.project_path && writer.user_id === userId && (!change.repository || holds(writer.git_remote_url))) return { created_from_conversation: writer._id, project_path: writer.project_path };
  if (!change.repository) return {};
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const [at] = devices.sort((a, b) => b.last_seen - a.last_seen).flatMap((d) => (d.git_plane ?? []).filter((g) => holds(g.origin)));
  return at ? { project_path: at.root, git_remote_url: at.origin } : {};
}

/**
 * The task a session that takes the work over is started on, or null when this person may not work on it. A change with
 * no open task they may work on rides on a carrier, which opens in a checkout of the change's repository.
 */
export async function takeoverTask(ctx: Ctx, userId: Id<"users">, work: OwedWork, mayLaunch: (task: Task) => Promise<boolean>, now: number): Promise<(() => Promise<Task>) | null> {
  const { change, task } = work;
  if (task && !isTerminalTaskStatus(task.status) && (await canAccessTask(ctx, userId, task)) && (await mayLaunch(task))) return async () => task;
  if (!change || !(await canReadChange(ctx, userId, change))) return null;
  return async () => {
    const carrier = await carrierFor(ctx, change, now);
    return { ...carrier, title: change.title, ...(await placeFor(ctx, userId, change)) };
  };
}
