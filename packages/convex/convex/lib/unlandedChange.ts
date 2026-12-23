// Whether a task carries a change its default branch does not hold yet. A review's approve closes a task with no code,
// but for one with a branch it says the change may land, not that it did: ct-104341 read Done for three weeks with its
// pull request open, and ct-114790 twice in a day after its landing had failed.
import type { Doc } from "../_generated/dataModel";
import { flowRunAttr, sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import { handedUnmerged } from "@codecast/shared/contracts/mergeOff";
import { extractTaskShortIds } from "./gitRefs";
import { runWorkflowOf } from "./runGraph";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;

const EVENTS_READ = 100;
const RUNS_READ = 5;
/** The events that put new code on a branch or a pull request. */
const CHANGE_EVENTS: ReadonlySet<string> = new Set(["commit", "pr_opened", "pr_reopened", "pr_synchronize"]);

const sourceOf = async (ctx: Ctx, run: Run): Promise<string | undefined> => ((await runWorkflowOf(ctx, run)) as { source?: string } | null)?.source;

export const recentRunsOf = (ctx: Ctx, task: Doc<"tasks">): Promise<Run[]> =>
  ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", task._id)).order("desc").take(RUNS_READ);

/** A commit or pull request, by what git says of it: the branch it was made on, and its title. */
export type GitWork = { branch?: string | null; title?: string | null; sha?: string | null; pr_number?: number | null };

/**
 * Whether this is the task's own change and not one that mentions it ("Follows ct-9"): its branch is named for the
 * task, its title ends with the task's tag ("Fix the race (ct-9)", "… (ct-9) (#12)"), or the task's own run opened or
 * pushed it.
 */
export function ownChange(task: Doc<"tasks">, runs: Run[], work: GitWork): boolean {
  const id = task.short_id?.toLowerCase();
  if (!id) return false;
  const tag = /\((ct-\d+)\)(?:\s*\(#\d+\))?\s*$/i.exec(work.title ?? "")?.[1]?.toLowerCase();
  return tag === id || extractTaskShortIds(work.branch).includes(id)
    || runs.some((r) => (work.pr_number != null && r.pr?.number === work.pr_number) || (!!work.sha && r.landing?.sha === work.sha));
}

/** When the task's own change last landed, as tasks.landed holds it. A row stamped before `own_at` was kept answers with its commit. */
export const ownLandedAt = (task: Doc<"tasks">): number => (task.landed ? task.landed.own_at ?? task.landed.at : 0);

/**
 * Where the task's code stands: "unlanded" while the newest of its own pushes is newer than its own newest landing, or
 * a run was given its branch since (a push may not be on record: no GitHub app there, a branch that does not name the
 * task, or one not pushed yet), "landed" once neither is so, null when it has no code.
 */
export async function changeStands(ctx: Ctx, task: Doc<"tasks">): Promise<"landed" | "unlanded" | null> {
  const runs = await recentRunsOf(ctx, task);
  const events: Doc<"external_events">[] = await ctx.db.query("external_events").withIndex("by_task_created", (q: any) => q.eq("task_id", task._id)).order("desc").take(EVENTS_READ);
  const landed = Math.max(ownLandedAt(task), ...runs.map((r) => r.merge?.at ?? 0));
  // A push to the default branch is a landing (lib/taskLanded), not a change waiting for one.
  const pushed = events.find((e) => CHANGE_EVENTS.has(e.kind) && (!e.branch || e.branch !== task.landed?.branch) && ownChange(task, runs, e));
  if (pushed && pushed.created_at > landed) return "unlanded";
  for (const run of runs) {
    if (run.created_at <= landed) break;
    const source = await sourceOf(ctx, run);
    if (!/\bbranch\b/.test(flowRunAttr(source, "takes") ?? "")) continue;
    // The newest run given the branch: one that lands changes and completed did land it, unless it handed the merge on;
    // one that waits for the deploy completes only on a change already landed.
    const lands = sourceTakesSessionChange(source) || /\bawait-deploy\b/.test(source ?? "");
    return run.status === "completed" && lands && !handedUnmerged(run) ? "landed" : "unlanded";
  }
  return landed ? "landed" : null;
}

export const unlandedChange = async (ctx: Ctx, task: Doc<"tasks">): Promise<boolean> => (await changeStands(ctx, task)) === "unlanded";

/** Whether a completed run only judged the task's change: it merged nothing, its flow lands nothing, and the change is not on the default branch. */
export async function judgedOnly(ctx: Ctx, task: Doc<"tasks">, run: Run): Promise<boolean> {
  return !run.merge && !sourceTakesSessionChange(await sourceOf(ctx, run)) && (await unlandedChange(ctx, task));
}
