// What never becomes priority material (ct-103717): fix work (a session the
// fix flow runs, or one working a bug) and a workflow's station agents. Both
// go to unassigned the way a standing role or a one-off does, decided here in
// code rather than left to the prompt. The pass's inputs
// (priorityPassInputs.ts) and the per-session classifier
// (priorityClassifier.ts, lib/priorityClassifierHook.ts) skip either; the
// backfill (priorityFixSessionBackfill.ts) releases only fix work, since a
// station's placement can carry a milestone's evidence. Only what the pass
// and classifier read is filtered: a milestone's tasks and pull requests
// count toward done through its refs, whoever carried them.
//
// Leaf: reads rows only.

import type { Doc, Id } from "../_generated/dataModel";
import { isRunLog } from "@codecast/shared/contracts";

/** The most live flows one workspace is read for. */
const LIVE_FLOWS_READ = 20;

type Fields = "active_task_id" | "workflow_run_id" | "is_workflow_sub" | "parent_conversation_id" | "parent_message_uuid";

/** Why a session is never priority material: fix work, or a workflow's station. */
export type NotMaterial = "fix" | "station";

/**
 * Whether a session is never priority material, and why. Fix work: it is
 * working a bug (its active task's type is bug), or it belongs to a workflow
 * run of the fix flow, its own run or its parent run log's; a run is the fix
 * flow's when its workflow is a live flow of its workspace (the flow that
 * works the team's open problems, on or off now) or its task is a bug. A
 * station: a workflow's station agent, stored with its run's log as parent
 * (or marked a workflow sub). Memoized per call of notMaterial, so one
 * transaction reads each run, task and workspace once.
 */
export function notMaterial(ctx: { db: any }): (conv: Pick<Doc<"conversations">, Fields>) => Promise<NotMaterial | null> {
  const memo = <T,>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> => {
    if (!cache.has(key)) cache.set(key, read());
    return cache.get(key)!;
  };
  const bugs = new Map<string, Promise<boolean>>();
  const flows = new Map<string, Promise<Set<string>>>();
  const runs = new Map<string, Promise<boolean>>();
  const isBug = (id: Id<"tasks">) => memo(bugs, String(id), async () => ((await ctx.db.get(id)) as Doc<"tasks"> | null)?.task_type === "bug");
  const liveFlowWorkflows = (workspace: string) =>
    memo(flows, workspace, async () => {
      const rows: Doc<"live_flows">[] = await ctx.db.query("live_flows").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).take(LIVE_FLOWS_READ);
      return new Set(rows.map((f) => String(f.workflow_id)));
    });
  const fixRun = (id: Id<"workflow_runs">) =>
    memo(runs, String(id), async () => {
      const run: Doc<"workflow_runs"> | null = await ctx.db.get(id);
      if (!run) return false;
      if (run.task_id && (await isBug(run.task_id))) return true;
      return !!run.workflow_id && !!run.workspace && (await liveFlowWorkflows(run.workspace)).has(String(run.workflow_id));
    });
  return async (conv) => {
    if (conv.active_task_id && (await isBug(conv.active_task_id))) return "fix";
    let runId = conv.workflow_run_id;
    let station = !!conv.is_workflow_sub;
    // A station agent carries no run id of its own: its parent is the run's log.
    if (!runId && conv.parent_conversation_id && !conv.parent_message_uuid) {
      const parent: Doc<"conversations"> | null = await ctx.db.get(conv.parent_conversation_id);
      if (parent && isRunLog(parent)) {
        runId = parent.workflow_run_id;
        station = true;
      }
    }
    if (runId && (await fixRun(runId))) return "fix";
    return station ? "station" : null;
  };
}
