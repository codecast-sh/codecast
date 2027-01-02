import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useMemo } from "react";
import { useFeederWorkspace, useWorkspaceArgs, workspaceStamp } from "./useWorkspaceArgs";
import { useSyncCollection } from "./useSyncCollection";
import { useBootstrapCollection } from "./useBootstrapCollection";
import { chipProjectFilters, isConvexId, useInboxStore } from "../store/inboxStore";
import { workProjectIdOfChipKey, workProjectsBySession, type WorkProjectSource } from "../store/workProjects";

const api = _api as any;

export function useSyncProjects() {
  const workspaceArgs = useWorkspaceArgs();
  // The projects list is the project switcher: it spans the whole workspace,
  // so pass only the {workspace, team_id} pair — never the active project_path.
  // Bootstrap floor, one-shot per workspace (sync-log-cargo E8); the sync log
  // carries every later change. Host-gated inside the hook. A failed floor
  // only leaves the rail on its cached rows.
  useBootstrapCollection(
    "projects",
    api.projects.webList,
    workspaceArgs === "skip" ? "skip" : workspaceStamp(workspaceArgs),
    { liveLoadingScope: "projects" },
  );
  useSyncNamedProjects();
}

const NONE: readonly string[] = [];
// projects.webGetByIds reads this many ids a call; the filter's come first.
const IDS_PER_CALL = 300;
type NamedProjectState = WorkProjectSource & Parameters<typeof chipProjectFilters>[0] & { projects: Record<string, unknown> };
let memo: { from: unknown[]; key: string } | null = null;

/** The projects the inbox names, by its filter or by a session it holds, whose
 *  rows are not in the store. Comma-joined, so a subscriber wakes only when the
 *  set changes; recomputed only when what it reads did. */
export function missingNamedProjects(s: NamedProjectState): string {
  const bySession = s.sessions ? workProjectsBySession(s) : null;
  const from = [bySession, s.projects, s.activeProjectFilter, s.extraProjectFilters];
  if (memo && from.every((v, i) => v === memo!.from[i])) return memo.key;
  const ids = new Set<string>();
  const add = (id: string | null) => { if (id && isConvexId(id) && !s.projects[id]) ids.add(id); };
  for (const term of chipProjectFilters(s)) add(workProjectIdOfChipKey(term.id));
  for (const id of bySession?.values() ?? NONE) add(id);
  memo = { from, key: [...ids].slice(0, IDS_PER_CALL).join(",") };
  return memo.key;
}

/**
 * The inbox lists and filters sessions of every workspace, while the feeder
 * above loads the open one's projects. This one asks for the rest by id, so
 * each has its name in the filter, and a session started under it its folder
 * and workspace (store/inboxStore inheritedProjectOf). The server leaves out a
 * project the viewer may not read or that is gone: it stays unnamed and starts
 * nothing. Runs in every window, since each has its own filter; a row that
 * lands leaves the ask, and the sync log keeps it current. The phone mounts it
 * too (mobile hooks/useSyncWorkspaceData).
 */
export function useSyncNamedProjects() {
  const missing = useInboxStore(missingNamedProjects);
  const args = useMemo(() => (missing ? { ids: missing.split(",") } : "skip"), [missing]);
  useSyncCollection("projects", api.projects.webGetByIds, args as any, { syncOpts: { isDelta: true } });
}

/**
 * Per-view feeder: the projects of a workspace that is not the active one (the
 * line app reading the workspace its address names). The active workspace's
 * ride useSyncProjects above; null subscribes nothing.
 */
export function useSyncWorkspaceProjects(workspace: string | null | undefined) {
  const { args } = useFeederWorkspace(workspace);
  const teamId = args === "skip" ? "skip" : args.team_id ?? "";
  const queryArgs = useMemo(() => (!workspace || teamId === "skip" ? "skip" : teamId ? { workspace: "team", team_id: teamId } : { workspace: "personal" }), [workspace, teamId]);
  return useSyncCollection("projects", api.projects.webList, queryArgs as any);
}
