// Workflow runs across workflows (docs/architecture/the-line.md L8, L10):
// the one list feed for the scope line board and the routines Runs tab.
// workflow_runs.listRuns answers for the active workspace (team_id when the
// viewer is in a team, personal otherwise) and overlays the shared
// `workflowRuns` collection, so a run the workflow page fed earlier and a run
// this feed brings share one row.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useWorkflowRuns } from "./useSyncWorkflows";
import { settledRun } from "../lib/line/runReport";
import { useFeederWorkspace } from "./useWorkspaceArgs";
import { useWorkspaceCollection } from "./useWorkspaceCollection";
import type { Superseded } from "@codecast/shared/contracts/superseded";

const api = _api as any;

export type RunsFeedArgs = { task_id?: string; plan_id?: string; status?: string; limit?: number };

/** Feeder: a workspace's runs, newest first, into `workflowRuns`: the active
 *  workspace's unless `workspace` names another (a stored access key). */
export function useSyncRuns(args: RunsFeedArgs = {}, enabled = true, workspace?: string | null) {
  const { args: ws } = useFeederWorkspace(workspace);
  const teamId = ws === "skip" ? undefined : ws.team_id;
  const queryArgs = useMemo(
    () => (ws === "skip" || !enabled ? "skip" : { ...(teamId ? { team_id: teamId } : {}), ...args }),
    // args is a plain object literal at most call sites; key it by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws === "skip", enabled, teamId, args.task_id, args.plan_id, args.status, args.limit],
  );
  return useSyncCollection("workflowRuns", api.workflow_runs.listRuns, queryArgs as any);
}

/** A run row as listRuns shapes it (the raw row plus its joins). */
export type LineRun = {
  _id: string;
  status: "pending" | "running" | "paused" | "completed" | "failed";
  workspace?: string;
  task_id?: string;
  plan_id?: string;
  task_short_id?: string;
  task_title?: string;
  plan_short_id?: string;
  /** The change the run carries; absent on a run with none. */
  change_short_id?: string;
  change_title?: string;
  workflow_id?: string;
  workflow_name?: string;
  workflow_slug?: string;
  /** The repository it works in (`owner/name`); absent on a run from before runs recorded it. */
  repository?: string;
  current_node_id?: string;
  current_node_label?: string;
  gate_decision_id?: string;
  gate_decision_short_id?: string;
  gate_decision_status?: string;
  /** The last gate's answer, in the option's words (workflow_runs.enrichRun). */
  gate_answer?: string;
  /** The cost the run's card records, in dollars. */
  /** The card's billed money and its subscription sessions' list price (changeCard costParts). */
  card_billed_usd?: number;
  card_list_usd?: number;
  gate_node_id?: string;
  gate_choices?: Array<{ key: string; label: string; target: string }>;
  gate_response?: string;
  /** LE14: the content hash of the graph the run executed. */
  graph_hash?: string;
  merge?: { sha: string; branch: string; into: string; at: number; pr_url?: string };
  primary_conversation_id?: string;
  primary_session_id?: string;
  fail_reason?: string;
  /** Why a live run no longer stands (line-versions.md LV1); null while current. */
  superseded?: Superseded;
  node_statuses?: Array<{ node_id: string; status: string; outcome?: string; label?: string; session_id?: string; started_at?: number; completed_at?: number; result_preview?: string; session?: any }>;
  created_at: number;
  updated_at: number;
};

const lineRunSig = (r: LineRun) =>
  `${r.superseded?.why ?? ""}|${r.status}|${r.current_node_id ?? ""}|${r.current_node_label ?? ""}|${r.updated_at ?? 0}|${r.gate_decision_id ?? ""}|${r.gate_decision_status ?? ""}|${r.task_id ?? ""}|${r.change_short_id ?? ""}|${r.change_title ?? ""}|${r.workflow_name ?? ""}|${r.repository ?? ""}|${r.primary_conversation_id ?? ""}|${r.gate_answer ?? ""}|${r.graph_hash ?? ""}|${r.card_billed_usd ?? ""}|${r.card_list_usd ?? ""}`;
const newestFirst = (a: LineRun, b: LineRun) => (b.updated_at ?? b.created_at ?? 0) - (a.updated_at ?? a.created_at ?? 0);

/** Reader: a workspace's runs from the store, newest first: the active
 *  workspace's unless `workspace` names another. A run belongs to a
 *  workspace by its stored access key (L8), read through the workspace
 *  chokepoint. Superseded runs (line-versions.md LV1) are left out unless `all`. */
export function useWorkspaceRuns(workspace?: string | null, opts: { all?: boolean } = {}): LineRun[] {
  const all = !!opts.all;
  const rows = useWorkspaceCollection<LineRun>("workflowRuns", lineRunSig, workspace || null);
  // A run as it went, not as a second runner's stale report left it (runReport settledRun).
  return useMemo(() => rows.filter((r) => all || !r.superseded).sort(newestFirst).map(settledRun), [rows, all]);
}


/** Feeder and reader: every run on one task, newest first (web and phone). */
export function useTaskRuns<R extends { task_id?: unknown; created_at?: number } = any>(taskId: string | null | undefined): R[] {
  useSyncRuns(taskId ? { task_id: taskId, limit: 20 } : {}, !!taskId);
  const where = useMemo(() => (r: any) => !!taskId && r.task_id === taskId, [taskId]);
  const rows = useWorkflowRuns(where) as R[];
  return useMemo(() => [...rows].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0)), [rows]);
}

/** workflow_runs.byIds answers at most this many (RUNS_BY_IDS_MAX). */
const BY_IDS_MAX = 200;

/** Feeder: the runs a list names that the store does not hold yet (a stalled run left every windowed feed long ago),
 *  asked for by id, so a count's list shows every run it counts. */
export function useSyncRunsByIds(missing: ReadonlyArray<string>) {
  const key = [...missing].sort().slice(0, BY_IDS_MAX).join(",");
  const args = useMemo(() => (key ? { ids: key.split(",") } : "skip"), [key]);
  return useSyncCollection("workflowRuns", api.workflow_runs.byIds, args as { ids: string[] } | "skip");
}
