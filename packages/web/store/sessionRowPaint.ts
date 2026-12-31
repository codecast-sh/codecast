// What a session row shows for its folder and Claude provider profile, painted
// inside a store action's draft (inboxStore).
import { paintClaudeProfile } from "./claudeProfileSlice";
import { paintAgentProfile } from "./agentProfileSlice";
import { folderTeam } from "../lib/recentProjectPaths";

// A session row's folder: a stub's own (updateSessionProject), or a server row's through its reconfigureSession.
export function paintSessionProject(draft: any, id: string, projectPath: string, gitRoot = projectPath, opts: { onlyExisting?: boolean } = {}) {
  dropFolderBoundTeamPick(draft, id, projectPath);
  dropFolderBoundPoolPick(draft, id, projectPath);
  if (!draft.conversations[id] && !opts.onlyExisting) draft.conversations[id] = { _id: id } as any;
  for (const row of [draft.sessions[id], draft.conversations[id]] as any[]) {
    if (!row) continue;
    row.project_path = projectPath;
    row.git_root = gitRoot;
  }
}

// What a reconfigureSession changes on the row, painted in the command's own
// draft: a refusal takes it back with the command, on this page or after a
// reload, and the server writes it only through the command (dispatch keeps
// these fields out of the command's patch).
export function paintReconfigure(draft: any, convId: string, args: Record<string, any>) {
  if (typeof args.project_path === "string") paintSessionProject(draft, convId, args.project_path, args.git_root ?? args.project_path, { onlyExisting: true });
  if (args.claude_profile !== undefined) {
    const profile = args.claude_profile as string | null;
    paintClaudeProfile(draft, convId, profile, profile && args.model && args.model !== "default" ? args.model : null);
  }
  for (const agent of ["codex", "opencode"] as const) {
    if (args[`${agent}_profile`] === undefined) continue;
    const profile = args[`${agent}_profile`] as string | null;
    paintAgentProfile(draft, agent, convId, profile, profile && args.model && args.model !== "default" ? args.model : null);
  }
}

// A Team pick names the folder's team (the sharing menu offers Team only where
// that team has Team sessions on), so a real folder change drops it and the new
// folder's default applies: a pick made in one folder must never start a Team
// session in another team. Share levels carry over against the new team.
export function dropFolderBoundTeamPick(draft: any, id: string, path: string) {
  for (const row of [draft.sessions[id], draft.conversations[id]] as any[]) {
    if (row?._team === "team" && (row.git_root || row.project_path) !== path) delete row._team;
  }
}

// A pool takes one team's sessions, so a folder of another team drops the pick,
// with the member it stamped: the server refuses a pool of another team. A
// machine picked by name is binding and stays.
export function dropFolderBoundPoolPick(draft: any, id: string, path: string) {
  for (const row of [draft.sessions[id], draft.conversations[id]] as any[]) {
    if (!row?.picked_pool || (row.git_root || row.project_path) === path || folderTeam(draft.recentProjects ?? [], path) === row.picked_pool.team) continue;
    if (row.target_device_id === row.picked_device_id) row.target_device_id = null;
    row.picked_device_id = null;
    row.picked_pool = undefined;
  }
}

// A parked create's launch reconcile carries what the stub changed after the
// create went out (pendingLaunchReconfigure). Before it is sent, the row goes
// back to what the create carried and the stub's own locks on those fields are
// dropped, so the command's draft paints them as its own: a refusal takes them
// back, and no rekey flush writes them beside it (flushResolvedSessionFields).
export function yieldLaunchFields(draft: any, id: string, created: Record<string, any> | undefined, sent: Record<string, any>) {
  if (!created) return;
  const fields = [
    ...(sent.project_path !== undefined ? ["project_path", "git_root"] : []),
    ...(sent.claude_profile !== undefined ? ["claude_profile", "claude_profile_model", "model"] : []),
    ...(sent.codex_profile !== undefined ? ["codex_profile", "codex_profile_model", "model"] : []),
    ...(sent.opencode_profile !== undefined ? ["opencode_profile", "opencode_profile_model", "model"] : []),
  ];
  for (const f of fields) for (const t of ["sessions", "conversations"]) delete draft.pending?.[`${t}:${id}:${f}`];
  if (sent.project_path !== undefined && typeof created.project_path === "string") paintSessionProject(draft, id, created.project_path, created.git_root ?? created.project_path, { onlyExisting: true });
  if (sent.claude_profile !== undefined) {
    const profile = (created.claude_profile ?? null) as string | null;
    paintClaudeProfile(draft, id, profile, profile ? created.model ?? null : null, { model: created.model ?? undefined });
  }
  for (const agent of ["codex", "opencode"] as const) {
    if (sent[`${agent}_profile`] === undefined) continue;
    const profile = (created[`${agent}_profile`] ?? null) as string | null;
    paintAgentProfile(draft, agent, id, profile, profile ? created.model ?? null : null, { model: created.model ?? undefined });
  }
}
