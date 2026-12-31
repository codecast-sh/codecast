import { useMemo } from "react";
import { useTeamDefaultFlowSlug, useTeamRetiredFlows } from "./useSyncWorkflows";
import { useWorkspaceFlowPool } from "./useRepoFlows";
import { useWorkspaceRuns } from "./useSyncRuns";
import { useLiveFlow, type LiveFlow } from "./useLiveFlow";
import { useActiveWorkspaceKey } from "./useWorkspaceCollection";
import { unretired, workspacePool } from "@codecast/shared/contracts/flowPool";
import { defaultSlugsOf, flowOfRun, flowPagesIn, flowRunSlug, type AppFlow, type FlowPages } from "../lib/line/flowPool";
import { flowLibrary, libraryFlows, type FlowLibrary, type LibraryRow } from "../lib/line/flowLibrary";

/** A run as the Flows views read it. */
export type FlowRun = { _id: string; status: string; run_kind?: string; current_node_id?: string | null; current_node_label?: string | null; fail_reason?: string | null; task_id?: string | null; task_short_id?: string | null; task_title?: string | null; change_short_id?: string | null; change_title?: string | null; workflow_slug?: string; workflow_name?: string; workflow_id?: string; org_role_id?: string; flow_versions?: ReadonlyArray<{ version_id: string }>; repository?: string; user_id?: string; primary_conversation_id?: string | null; created_at: number; updated_at: number };

/** The flows a workspace's Flows page lists (the active one's unless `space` names one) as its library, and its live
 *  flow, in the workspace's terms, as `cast flow` reads it: a team's library never offers the personal Ship
 *  (workspacePool), nor a flow the team retired (cast flow retire). */
export function useListedFlows(space?: string | null): { lib: FlowLibrary; flows: AppFlow[]; live: LiveFlow | null } {
  const active = useActiveWorkspaceKey();
  const of = space ?? active;
  const { pool: every, rows, repositories } = useWorkspaceFlowPool(space);
  const personal = !!of?.startsWith("user:");
  const names = useTeamRetiredFlows(of);
  const live = useLiveFlow(of);
  const spine = live ? live.flow : null;
  const lib = useMemo(() => {
    const retired = names.split(",").filter(Boolean);
    // One repository's own `change` is that repository's: a personal workspace's others still ship through `personal`,
    // so the terms are read without the repositories' flows.
    const kept = new Set(workspacePool(every.filter((f) => !f.repository), personal));
    return flowLibrary(unretired(every.filter((f) => !!f.repository || kept.has(f)), retired), rows as LibraryRow[], spine, retired, repositories);
  }, [every, rows, repositories, personal, names, spine]);
  return { lib, flows: useMemo(() => libraryFlows(lib), [lib]), live };
}

/** Where a flow's card in a conversation opens it and the flow it extends, on the active workspace's Flows page. `from`:
 *  the pool the flow was read from, whose names it uses; for a run's flow, `run` and none. */
export function useFlowPages(flow: AppFlow | null | undefined, { from, run }: { from?: ReadonlyArray<AppFlow>; run?: Parameters<typeof flowOfRun>[1] | null }): FlowPages {
  const { flows } = useListedFlows();
  return useMemo(() => {
    if (!flow) return NO_PAGES;
    if (from) return flowPagesIn(flows, flow, from);
    // A run's flow is drawn from the graph it ran, maybe an older one: it opens the listed flow it is a run of.
    const named = run ? flowOfRun(flows, run) : null;
    const listed = named && flowRunSlug(named) === flowRunSlug(flow) ? named : null;
    return { page: listed ? flowPagesIn(flows, listed, flows).page : null, base: flowPagesIn(flows, { ...flow, repository: named?.repository ?? run?.repository ?? undefined }, flows).base };
  }, [flow, flows, from, run]);
}
const NO_PAGES: FlowPages = { page: null, base: null };

/** The library a workspace reads, its live flow, and its runs by flow. */
export function useFlowLibrary(space: string | null | undefined) {
  const { lib, flows, live } = useListedFlows(space);
  const personal = !!space?.startsWith("user:");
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
