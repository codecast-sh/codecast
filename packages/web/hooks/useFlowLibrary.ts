import { useMemo } from "react";
import { useTeamDefaultFlowSlug } from "./useSyncWorkflows";
import { useListedFlows } from "./useRepoFlows";
import { useWorkspaceRuns } from "./useSyncRuns";
import { useLiveFlow } from "./useLiveFlow";
import { defaultSlugsOf, flowOfRun } from "../lib/line/flowPool";
import { flowLibrary, libraryFlows, type LibraryRow } from "../lib/line/flowLibrary";

/** A run as the Flows views read it. */
export type FlowRun = { _id: string; status: string; run_kind?: string; current_node_id?: string | null; current_node_label?: string | null; fail_reason?: string | null; task_id?: string | null; task_short_id?: string | null; task_title?: string | null; workflow_slug?: string; workflow_name?: string; repository?: string; user_id?: string; primary_conversation_id?: string | null; created_at: number; updated_at: number };

/** The library a workspace reads, its live flow, and its runs by flow. */
export function useFlowLibrary(space: string | null | undefined) {
  const { pool, rows: published, retired } = useListedFlows(space);
  const rows = published as LibraryRow[];
  const personal = !!space?.startsWith("user:");
  const live = useLiveFlow(space);
  const spine = live ? live.flow : null;
  const lib = useMemo(() => flowLibrary(pool, rows, spine, retired), [pool, rows, spine, retired]);
  const flows = useMemo(() => libraryFlows(lib), [lib]);
  // What a session's change goes through when it names no flow (RunThroughFlow), by slug.
  const set = useTeamDefaultFlowSlug(space?.startsWith("team:") ? space.slice(5) : null);
  const defaults = useMemo(() => defaultSlugsOf(flows, set, personal), [flows, set, personal]);
  // The workspace's own runs only: built-in flows share a slug in every
  // workspace, so matching by flow alone would list another team's runs.
  const runs = useWorkspaceRuns(space, { all: true }) as unknown as FlowRun[];
  const runsOf = useMemo(() => {
    const m = new Map<string, FlowRun[]>();
    for (const r of runs) {
      const f = flowOfRun(flows, r);
      // A run of a repository whose own flow of that name is not listed counts on no other's, and still in the totals.
      const key = f?.slug ?? (r.repository && flowOfRun(flows, { ...r, repository: null }) ? `${r.workflow_slug ?? r.workflow_name}@${r.repository}` : null);
      if (key) m.set(key, [...(m.get(key) ?? []), r]);
    }
    return m;
  }, [runs, flows]);
  return { lib, flows, live, runsOf, runs, defaults };
}
