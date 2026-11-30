// Fix work never becomes priority material (ct-103717): a session the fix
// flow runs, or one working a bug, goes to unassigned the way a standing role
// or a one-off does, decided here in code rather than left to the prompt.
// The pass's inputs (priorityPassInputs.ts) and the per-session classifier
// (priorityClassifier.ts, lib/priorityClassifierHook.ts) both ask it.
//
// Leaf: reads rows only.

import type { Doc, Id } from "../_generated/dataModel";
import { isRunLog } from "@codecast/shared/contracts";

/** The most live flows one workspace is read for. */
const LIVE_FLOWS_READ = 20;

type FixFields = "active_task_id" | "workflow_run_id" | "parent_conversation_id" | "parent_message_uuid";

/**
 * Whether a session is fix work: it is working a bug (its active task's type
 * is bug), or it belongs to a workflow run of the fix flow, its own run or,
 * for a station agent, its parent run log's. A run is the fix flow's when its
 * workflow is a live flow of its workspace (the flow that works the team's
 * open problems, on or off now) or its task is a bug. Memoized per call of
 * fixSessions, so one transaction reads each run, task and workspace once.
 */
export function fixSessions(ctx: { db: any }): (conv: Pick<Doc<"conversations">, FixFields>) => Promise<boolean> {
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
    if (conv.active_task_id && (await isBug(conv.active_task_id))) return true;
    let runId = conv.workflow_run_id;
    // A station agent carries no run id of its own: its parent is the run's log.
    if (!runId && conv.parent_conversation_id && !conv.parent_message_uuid) {
      const parent: Doc<"conversations"> | null = await ctx.db.get(conv.parent_conversation_id);
      if (parent && isRunLog(parent)) runId = parent.workflow_run_id;
    }
    return !!runId && (await fixRun(runId));
  };
}
