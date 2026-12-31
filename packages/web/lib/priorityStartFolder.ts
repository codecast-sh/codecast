// The folder a new session on a priority opens the composer in (New session, a
// compose link to it, the phone's sheet): the priority's own folder, where the
// newest of the person's sessions on it ran (priorityOwnFolder). Without one, a
// folder where its link to a team priority can hold (dispatch createSession
// keeps a session in the team its folder rule names, and never widens sharing): a
// folder the person maps to the priority's team with auto-share, the most
// recently used first; else one mapped to that team without auto-share (its
// session stays as private as the folder keeps it: sharing is the person's
// own pick, never a default this sets); else nothing, and the composer starts
// where it always does. Both apps.
import { matchDirectoryMapping } from "@codecast/shared/team/directoryRules";
import type { PriorityItem } from "@codecast/shared/contracts/priorities";
import { lookup } from "./liveEntities";
import { pathOnMyMachines, type MachineCandidate } from "./machinePicker";
import { settingsDataKey } from "./settingsData";

/** A folder rule as getDirectoryTeamMappings answers it. */
export type FolderRule = { path_prefix: string; team_id?: string | null; auto_share: boolean; private?: boolean; repository?: string };

export type StartFolder = { path: string };

/**
 * `recentPaths`: the person's folders, most recently used first; the rules'
 * own folders follow them. `usable`: a folder this person can start in (on
 * one of their machines). A candidate counts by the rule that governs it, so
 * a private lock inside a team's folder keeps that subfolder out.
 */
export function startFolderFor(
  priorityWorkspace: string | undefined,
  rules: readonly FolderRule[] | null | undefined,
  recentPaths: readonly string[],
  usable: (path: string) => boolean = () => true,
): StartFolder | null {
  if (!priorityWorkspace?.startsWith("team:") || !rules?.length) return null;
  const team = priorityWorkspace.slice("team:".length);
  const candidates = [...new Set([...recentPaths, ...rules.map((r) => r.path_prefix)])].filter((p) => p && usable(p));
  const ruleOf = (path: string) => matchDirectoryMapping(rules as FolderRule[], path);
  const mappedHere = (path: string, autoShare: boolean) => {
    const rule = ruleOf(path);
    return !!rule && !rule.private && String(rule.team_id ?? "") === team && !!rule.auto_share === autoShare;
  };
  const shared = candidates.find((p) => mappedHere(p, true));
  if (shared) return { path: shared };
  const mapped = candidates.find((p) => mappedHere(p, false));
  return mapped ? { path: mapped } : null;
}

/** The priority's own folder: the one the newest of its sessions the person started ran in (the server sends `folder` to them alone), on one of their machines. */
export function priorityOwnFolder(items: readonly PriorityItem[] | undefined, usable: (path: string) => boolean = () => true): StartFolder | null {
  let newest: { folder: string; at: number } | null = null;
  for (const i of items ?? []) {
    if (i.kind !== "session" || !i.folder || !usable(i.folder)) continue;
    if (!newest || i.last_active_at > newest.at) newest = { folder: i.folder, at: i.last_active_at };
  }
  return newest ? { path: newest.folder } : null;
}

type RowFields = { workspace?: string; items?: PriorityItem[] };
/** The store's rows a priority comes from: the list's, else the detail's own copy (lib/priorityDetail `base`); the detail's full items when it holds them. */
type PriorityRowsState = {
  priorities?: Record<string, RowFields | undefined>;
  priorityDetails?: Record<string, { base?: RowFields; items?: PriorityItem[] } | undefined>;
};

/** A priority's workspace from whichever row the store holds: the list's, else its detail's (one opened from its page or a pill, off the list). */
export function priorityWorkspaceIn(st: PriorityRowsState, ref: string): string | undefined {
  return ((lookup(st.priorities as Record<string, any>, ref) ?? lookup(st.priorityDetails as Record<string, any>, ref)?.base) as { workspace?: string } | undefined)?.workspace;
}

/** What the store reads for it: the priority's row, the person's folder rules and recent folders, their machines. */
type StartFolderState = PriorityRowsState & {
  settingsData?: Record<string, { value?: unknown } | undefined>;
  currentUser?: { _id?: unknown } | null;
  recentProjects?: ReadonlyArray<{ path: string }>;
  machineRoster?: ReadonlyArray<Pick<MachineCandidate, "local_project_roots">>;
};

/** The Start folder for priority `shortId` off the store: its own folder (priorityOwnFolder), else one mapped to its team (startFolderFor), else null. */
export function startFolderInStore(st: StartFolderState, shortId: string): StartFolder | null {
  const detail = lookup(st.priorityDetails as Record<string, any>, shortId) as { base?: RowFields; items?: PriorityItem[] } | undefined;
  const items = detail?.items ?? (lookup(st.priorities as Record<string, any>, shortId) as RowFields | undefined)?.items ?? detail?.base?.items;
  const roster = (st.machineRoster ?? []) as MachineCandidate[];
  return priorityOwnFolder(items, (p) => pathOnMyMachines(roster, p)) ?? workspaceStartFolderInStore(st, priorityWorkspaceIn(st, shortId));
}

/** The person's folder rules off the store, undefined until they have loaded. */
function folderRulesIn(st: Pick<StartFolderState, "settingsData" | "currentUser">): FolderRule[] | undefined {
  const key = settingsDataKey("directoryMappings", st.currentUser?._id ? String(st.currentUser._id) : null);
  return (key ? st.settingsData?.[key]?.value : undefined) as FolderRule[] | undefined;
}

/** The workspace a folder's rule puts a session in, as the server decides it
 *  (convex/privacy resolveTeamForPath): the rule's team, else personal, an
 *  unmapped or locked folder included. Null while the rules or the viewer are unknown. */
export function folderWorkspaceInStore(st: Pick<StartFolderState, "settingsData" | "currentUser">, path: string): string | null {
  const rules = folderRulesIn(st);
  if (!rules) return null;
  const rule = matchDirectoryMapping(rules, path);
  return rule?.team_id && !rule.private ? `team:${rule.team_id}` : `user:${String(st.currentUser!._id)}`;
}

/** The Start folder for a workspace (`team:<id>`) off the store, or null: a team task's start uses it too (lib/taskCompose). */
export function workspaceStartFolderInStore(st: StartFolderState, workspace: string | undefined): StartFolder | null {
  const roster = (st.machineRoster ?? []) as MachineCandidate[];
  return startFolderFor(workspace, folderRulesIn(st), (st.recentProjects ?? []).map((p) => p.path), (p) => pathOnMyMachines(roster, p));
}
