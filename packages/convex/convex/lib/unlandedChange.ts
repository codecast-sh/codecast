// Whether a task carries a change its default branch does not hold yet. A review's approve closes a task with no code,
// but for one with a branch it says the change may land, not that it did: ct-104341 read Done for three weeks with its
// pull request open, and ct-114790 twice in a day after its landing had failed.
import type { Doc } from "../_generated/dataModel";
import { flowRunAttr, sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import { handedUnmerged } from "@codecast/shared/contracts/mergeOff";
import { runWorkflowOf } from "./runGraph";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;

const EVENTS_READ = 100;
const RUNS_READ = 5;
/** The events that put new code on a branch or a pull request. */
const CHANGE_EVENTS: ReadonlySet<string> = new Set(["commit", "pr_opened", "pr_reopened", "pr_synchronize"]);

const sourceOf = async (ctx: Ctx, run: Run): Promise<string | undefined> => ((await runWorkflowOf(ctx, run)) as { source?: string } | null)?.source;

/**
 * Where the task's code stands: "unlanded" while the newest pushed for it is newer than its newest landing, "landed"
 * once it is not, null when it has none. With no push on record (no GitHub app there, or a branch that does not name
 * the task), a run given the task's branch since that landing says it has code.
 */
export async function changeStands(ctx: Ctx, task: Doc<"tasks">): Promise<"landed" | "unlanded" | null> {
  const runs: Run[] = await ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", task._id)).order("desc").take(RUNS_READ);
  const events: Doc<"external_events">[] = await ctx.db.query("external_events").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).order("desc").take(EVENTS_READ);
  const landed = Math.max(0, task.landed?.at ?? 0, ...runs.map((r) => r.merge?.at ?? 0));
  // A push to the default branch is a landing (lib/taskLanded), not a change waiting for one.
  const pushed = events.find((e) => CHANGE_EVENTS.has(e.kind) && (!e.branch || e.branch !== task.landed?.branch));
  if (pushed) return pushed.created_at > landed ? "unlanded" : "landed";
  for (const run of runs) {
    if (run.created_at <= landed) break;
    const source = await sourceOf(ctx, run);
    if (!/\bbranch\b/.test(flowRunAttr(source, "takes") ?? "")) continue;
    // The newest run given the branch: one that lands changes and completed did land it, unless it handed the merge on.
    return run.status === "completed" && sourceTakesSessionChange(source) && !handedUnmerged(run) ? "landed" : "unlanded";
  }
  return landed ? "landed" : null;
}

export const unlandedChange = async (ctx: Ctx, task: Doc<"tasks">): Promise<boolean> => (await changeStands(ctx, task)) === "unlanded";

/** Whether a completed run only judged the task's change: it merged nothing, its flow lands nothing, and the change is not on the default branch. */
export async function judgedOnly(ctx: Ctx, task: Doc<"tasks">, run: Run): Promise<boolean> {
  return !run.merge && !sourceTakesSessionChange(await sourceOf(ctx, run)) && (await unlandedChange(ctx, task));
}
