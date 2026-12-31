// Who may start or resume a run now (docs/architecture/changes.md CH7, CH10). Read inside the mutation that writes the
// run, so Convex retries the second of two starts and it finds the first one's run.
import { segmentTopOf } from "@codecast/shared/contracts/flowPool";
import { shipStageOfNode } from "@codecast/shared/contracts/shipRun";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import type { Doc } from "../_generated/dataModel";
import { goingOntoMain, isCurrent, mayLand } from "./changeGate";
import { shipsChange } from "./runGraph";
import { liveRunsBy, runLive } from "./runLive";
import { getSystemConfig } from "./systemConfigRead";

type Ctx = { db: any };
type Run = Doc<"workflow_runs">;

/** Whether Land refuses a head no review covers (CH10). */
export const changeEnforced = async (ctx: Ctx): Promise<boolean> => (await getSystemConfig(ctx, "change_enforce")) === "on";

const standingAt = (run: Run) => {
  const at = (run.node_statuses ?? []).find((n) => n.status === "running")?.node_id;
  return `${run._id}, ${run.status}${at ? ` at ${at}` : ""}`;
};

// LE1.4: why a task may not get a new run now, or null when it may. The
// task's bound run is the one that speaks for it; a second attempt waits for
// it to end, unless the caller forces it (`cast workflow run --force`).
export async function liveRunRefusal(ctx: Ctx, task: any, force?: boolean): Promise<string | null> {
  if (force || !task?.workflow_run_id) return null;
  const run: Run | null = await ctx.db.get(task.workflow_run_id);
  return run && runLive(run) ? `${task.short_id ?? "this task"} already has a live run (${standingAt(run)}); one problem holds one run at a time. Wait for it to end, cancel it from its run page, or pass --force to start a second.` : null;
}

/** Why a change may not get another run: `--force` does not get round it, since both runs would write one branch. One stopped during its push holds it a while too. */
export async function currentRunRefusal(ctx: Ctx, change: Pick<Doc<"code_changes">, "short_id" | "current_run">): Promise<string | null> {
  const run: Run | null = change.current_run ? await ctx.db.get(change.current_run) : null;
  return run && runLive(run) ? `${change.short_id} already has a live run (${standingAt(run)}); a change has one at a time. Wait for it to end, or cancel it from its run page.` : goingOntoMain(ctx, change);
}

/** Why no run may start on a branch: a run that ships is on it, in any workspace. Nobody is told whose. */
export async function branchRunRefusal(ctx: Ctx, repository: string, branch: string): Promise<string | null> {
  for (const run of await liveRunsBy(ctx, "by_repository_branch_status", { repository, branch })) {
    if (await shipsChange(ctx, run)) return `The branch ${branch} is already being shipped. Wait for it to land or stop, or ship from another branch.`;
  }
  return null;
}

/** Whether a station comes once the code is on the default branch: the first after Land, and what follows it. */
const pastLand = (node: string | null | undefined): boolean => ["deploy", "live"].includes(shipStageOfNode(segmentTopOf(node ?? "")) ?? "");

/**
 * Why a run may not go on at the station `at`, or null when it may. A run with a change asks mayLand, and once its change
 * has landed goes on only from the first station after Land. One without asks it when it ships, and stops with its task.
 */
export async function goesOnRefusal(ctx: Ctx, run: Run, task: Pick<Doc<"tasks">, "short_id" | "status"> | null, at: string | null | undefined): Promise<string | null> {
  const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  if (change?.landed_at && isCurrent(run, change)) {
    if (change.reverted_at) return `${change.short_id} is reverted`;
    return pastLand(at) ? null : `${change.short_id} has landed`;
  }
  const refusal = run.change_id || (await shipsChange(ctx, run)) ? await mayLand(ctx, run) : null;
  if (refusal) return refusal;
  return !run.change_id && task && isTerminalTaskStatus(task.status) ? `${task.short_id} is ${task.status}` : null;
}
