// Workspace starts: Modern's Experimental switch (settings, Appearance).
// Each workspace the person belongs to has one start: the folder, machine,
// agent, model and effort a new session there opens with. A start the person
// saved (client_state.ui.workspace_starts, the composer's pin) is used as it
// is; a workspace with none saved starts in its most recent folder and leaves
// the rest to the ordinary defaults (machinePicker, defaultAgent).
import type { ComposeContext } from "../store/composeSlice";
import { pathOnMyMachines, repoName, type MachineCandidate } from "./machinePicker";

/** One workspace's saved start. Absent fields fall to the ordinary defaults. */
export type WorkspaceStart = {
  project?: string;
  device?: string;
  agent?: string;
  model?: string;
  effort?: string;
};

export type StartOption = {
  teamId: string;
  name: string;
  start: WorkspaceStart;
  /** The person saved this start; false when it was derived from recents. */
  saved: boolean;
};

type StartsState = {
  teams?: Array<{ _id: unknown; name?: string }> | null;
  recentProjects?: Array<{ path: string; team_id?: unknown }> | null;
  machineRoster?: Array<Pick<MachineCandidate, "local_project_roots">> | null;
  clientState?: { ui?: { workspace_starts?: Record<string, WorkspaceStart> | null } | null } | null;
};

/** The team a folder's sessions are shared with, by the recents' own tag. */
export function teamOfProject(recentProjects: StartsState["recentProjects"], path: string | null | undefined): string | null {
  if (!path) return null;
  const exact = recentProjects?.find((p) => p.path === path && p.team_id != null);
  if (exact) return String(exact.team_id);
  // Another machine's checkout of the same repo carries the same team.
  const byName = recentProjects?.find((p) => p.team_id != null && repoName(p.path) === repoName(path));
  return byName ? String(byName.team_id) : null;
}

/** One start per workspace that has a folder on the person's machines, in the
 *  order the workspaces are listed. */
export function workspaceStartOptions(s: StartsState): StartOption[] {
  const roster = s.machineRoster ?? [];
  const saved = s.clientState?.ui?.workspace_starts ?? {};
  const out: StartOption[] = [];
  for (const team of s.teams ?? []) {
    const teamId = String(team._id);
    const own = saved[teamId];
    const savedProject = own?.project && pathOnMyMachines(roster, own.project) ? own.project : undefined;
    const project = savedProject
      ?? s.recentProjects?.find((p) => p.team_id != null && String(p.team_id) === teamId && pathOnMyMachines(roster, p.path))?.path;
    if (!project) continue;
    out.push({ teamId, name: team.name || repoName(project), start: { ...own, project }, saved: !!own });
  }
  return out;
}

/** A change-detection digest of what workspaceStartOptions reads, so a
 *  subscriber wakes only when a start could differ. */
export function workspaceStartsSig(s: StartsState): string {
  return JSON.stringify(workspaceStartOptions(s));
}

/** The compose context that opens a composer on a start. */
export function startComposeContext(start: WorkspaceStart): ComposeContext {
  return {
    projectPath: start.project,
    gitRoot: start.project,
    ...(start.agent ? { agentType: start.agent } : {}),
    launch: { deviceId: start.device, model: start.model, effort: start.effort },
  };
}

/** What a session is set to start with, read off its stub row. */
export type StartFields = {
  project_path?: string | null;
  target_device_id?: string | null;
  agent_type?: string | null;
  model?: string | null;
  effort?: string | null;
};

export function startFromRow(row: StartFields | undefined): WorkspaceStart {
  return {
    ...(row?.project_path ? { project: row.project_path } : {}),
    ...(row?.target_device_id ? { device: row.target_device_id } : {}),
    ...(row?.agent_type ? { agent: row.agent_type } : {}),
    ...(row?.model ? { model: row.model } : {}),
    ...(row?.effort ? { effort: row.effort } : {}),
  };
}

const START_KEYS = ["project", "device", "agent", "model", "effort"] as const;

/** True when the row would start exactly as the saved start says. */
export function sameStart(a: WorkspaceStart | undefined, b: WorkspaceStart | undefined): boolean {
  if (!a || !b) return false;
  return START_KEYS.every((k) => (a[k] ?? "") === (b[k] ?? ""));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The workspace a prompt names: its own name or its folder's, as a whole
 *  word. Null when the text names none, or more than one. */
export function guessStart(text: string | null | undefined, options: StartOption[]): string | null {
  if (!text || options.length < 2) return null;
  const hits = options.filter((o) => {
    const names = new Set([o.name, o.start.project ? repoName(o.start.project) : ""].map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 3));
    return [...names].some((n) => new RegExp(`(^|[^a-z0-9])${escapeRe(n)}($|[^a-z0-9])`, "i").test(text));
  });
  return hits.length === 1 ? hits[0].teamId : null;
}
