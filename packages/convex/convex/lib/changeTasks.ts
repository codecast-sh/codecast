// A task and the runs and pull requests of its changes (docs/architecture/changes.md CH8, CH11), for readers that knew
// a run or a pull request by its task alone. A leaf over the change records.
import type { Doc, Id } from "../_generated/dataModel";
import { resolveWorkspaceKey } from "./accessKeys";
import { changesOfTask, liveRunOfChange } from "./codeChangeRead";
import { normalizeRepository } from "./gitRefs";
import { LIVE_RUN_STATUSES } from "./parkedWake";
import { liveRunsBy } from "./runLive";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;

/** Every run made for a task or for one of its changes, each once. */
export async function runsOfTask(ctx: Ctx, taskId: Id<"tasks">): Promise<Run[]> {
  const runs: Run[] = await ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", taskId)).collect();
  const seen = new Set(runs.map((r) => String(r._id)));
  for (const change of await changesOfTask(ctx, taskId)) {
    const own: Run[] = await ctx.db.query("workflow_runs").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).collect();
    for (const run of own) if (!seen.has(String(run._id))) { seen.add(String(run._id)); runs.push(run); }
  }
  return runs;
}

/** The runs still going for a task or for one of its changes. */
export async function liveRunsOfTask(ctx: Ctx, taskId: Id<"tasks">): Promise<Run[]> {
  const live = await liveRunsBy(ctx, "by_task_status", { task_id: taskId });
  for (const change of await changesOfTask(ctx, taskId)) {
    const run = await liveRunOfChange(ctx, change);
    if (run && !live.some((r) => r._id === run._id)) live.push(run);
  }
  return live;
}

/**
 * The task a run's words are copied to, or null (rule 17): its own, for a run with no change; for one with a change, the
 * change's task or the carrier made for it, while the task's readers are the run's readers.
 */
export async function taskStillOf(ctx: Ctx, run: Pick<Run, "change_id" | "task_id" | "workspace" | "user_id">): Promise<Doc<"tasks"> | null> {
  const task: Doc<"tasks"> | null = run.task_id ? await ctx.db.get(run.task_id) : null;
  if (!task || !run.change_id) return task;
  const change: Doc<"code_changes"> | null = await ctx.db.get(run.change_id);
  if (String(change?.task_id ?? "") !== String(task._id) && String(task.carrier_of ?? "") !== String(run.change_id)) return null;
  return (await resolveWorkspaceKey(ctx, task)) === (await resolveWorkspaceKey(ctx, run)) ? task : null;
}

/** The tasks a pull request is linked to: the ones its text or branch names, and the one its team's change of it is for. A watched one (lib/shepherdRows) has no team. */
export async function tasksOfPull(ctx: Ctx, pr: Pick<Doc<"pull_requests">, "repository" | "number" | "task_ids"> & { team_id?: Id<"teams"> }): Promise<Id<"tasks">[]> {
  const ids = new Set<Id<"tasks">>(pr.task_ids ?? []);
  const changes: Doc<"code_changes">[] = await ctx.db.query("code_changes").withIndex("by_repository_pr", (q: any) => q.eq("repository", normalizeRepository(pr.repository)).eq("pr_number", pr.number)).collect();
  for (const c of changes) if (c.task_id && pr.team_id && c.workspace === `team:${pr.team_id}`) ids.add(c.task_id);
  return [...ids];
}

/** Whether a session has a change of its own in a run: work it is doing, whether or not a task names it. */
export async function shipsAChange(ctx: Ctx, convId: Id<"conversations">): Promise<boolean> {
  for (const status of LIVE_RUN_STATUSES) {
    const runs: Run[] = await ctx.db.query("workflow_runs").withIndex("by_spawner_status", (q: any) => q.eq("spawner_conversation_id", convId).eq("status", status)).take(20);
    if (runs.some((r) => r.change_id && !r.spawner_stand_in)) return true;
  }
  return false;
}
