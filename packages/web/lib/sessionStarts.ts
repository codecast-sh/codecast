// Workspace starts: Modern's Experimental switch (settings, Appearance).
// Each workspace the person belongs to has one start: the folder, machine,
// agent, model and effort a new session there opens with. A start the person
// saved (client_state.ui.workspace_starts, the composer's pin) is used as it
// is; a workspace with none saved starts in its most recent folder and leaves
// the rest to the ordinary defaults (machinePicker, defaultAgent).
import { makeCollectionSig } from "@platform/engine";
import type { ComposeContext } from "../store/composeSlice";
import { isConvexId } from "./entityLinks";
import { pathOnMyMachines, repoName, type MachineCandidate } from "./machinePicker";

/** One workspace's saved start. Absent fields fall to the ordinary defaults. */
export type WorkspaceStart = {
  project?: string;
  device?: string;
  agent?: string;
  model?: string;
  effort?: string;
};

/** The Experimental switch's own keys in client_state.ui (ClientUI). Both are
 *  stamped, so they follow the person; they act only where Modern is on. */
export type StartsClientUI = {
  /** Modern's Experimental switch (useIsModernExperimental): one-press starts
   *  per workspace in the rail and the composer's start row. */
  modern_experimental?: boolean;
  /** One saved start per workspace, by team id: written by the composer's
   *  pin, read wherever a workspace start opens. */
  workspace_starts?: Record<string, WorkspaceStart>;
};

/** What a start leaves on a new-session stub, local only. _start_n counts the
 *  starts applied to the stub in place, so the machine picker opens again on
 *  the start's machine (picked_device_id). _start_picked: the person chose
 *  where this session runs (a start by name, or a folder of their own), so the
 *  prompt is no longer followed. _start_guess: the folder the prompt's guess
 *  put on the stub; a different folder later is the person's own.
 *  _start_from: the folder the stub was in before the guess moved it, where
 *  it goes back once the prompt names no workspace. _start_hint: the app that
 *  was in front when the session's screenshot was framed, which the guess
 *  reads when the prompt names no workspace. */
export type StubStart = { _start_n?: number; _start_picked?: boolean; _start_guess?: string; _start_from?: string; _start_hint?: string };

/** The start stamp on a stub row. */
export const stubStart = (row: unknown): StubStart => (row ?? {}) as StubStart;

/** One write of the stamp (the store's stampStubStart, store/composeSlice).
 *  `applied`: a start was applied in place, so the machine picker opens
 *  again on the machine the caller set (setSessionTargetDevice). `picked`:
 *  the person chose. `guess`: the prompt's guess is moving the stub to this
 *  folder, stamped before the move so the move is not read as the person's
 *  own; `from` is the folder it leaves (null forgets it). `hint`: the app in
 *  front when the session's screenshot was framed. */
export type StartStamp = { applied?: boolean; picked?: boolean; guess?: string; from?: string | null; hint?: string };

type SendState = {
  sessions: Record<string, any>;
  pendingSessionCreates: Record<string, unknown>;
  pendingMessages: Record<string, unknown[] | undefined>;
  resolveLiveSessionId: (id: string) => string;
};

/** The new-session stub behind `conversationId` while a start may still move
 *  it: a local row whose first send has not gone out. From the send on (a
 *  create in flight, a first message waiting or failed under the stub, or the
 *  created row itself) the session's folder is its agent's working folder,
 *  which only the project picker's reconfigure moves, so nothing of a start
 *  writes it: not a chip, not a guess, and not a guess's undo, which a send
 *  emptying the draft would otherwise read as "the prompt names nothing".
 *  Null then. */
export function unsentStub<S extends SendState>(s: S, conversationId: string): S["sessions"][string] | null {
  const row = s.sessions[s.resolveLiveSessionId(conversationId)];
  if (!row) return null;
  const id = String(row._id);
  if (isConvexId(id) || s.pendingSessionCreates[id] || s.pendingMessages[id]?.length || (row.message_count ?? 0) > 0) return null;
  return row;
}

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

/** What the starts read off the machine roster: each machine's folders and
 *  name. A subscriber signs the roster with this, so a machine's heartbeat
 *  (last_seen, online) wakes nobody. */
const rosterSig = makeCollectionSig<Record<string, any>>((d) =>
  [d.device_id, d.label, d.display_name, d.cloud_host?.name, d.platform, d.is_remote, (d.local_project_roots ?? []).join("\n")].join("|"),
);
export const startsRosterSig = (roster: readonly unknown[] | null | undefined): string =>
  roster ? rosterSig(roster as unknown as Record<string, Record<string, any>>) : "";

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
