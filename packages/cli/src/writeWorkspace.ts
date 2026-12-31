// Where a write with no --team lands, and what a read with none lists. Inside an agent session that is the
// session's own workspace, whichever folder its shell stands in and whatever
// its person has open in the app; when the server cannot say which that is,
// the write stops with the list of choices. A person's own shell goes by the
// checkout's profile, then the active team. One copy, so every command that
// saves something answers the same.
import { apiPost, type PublishDeps } from "./castApi.js";
import { lineDefaults } from "./lineScope.js";
import { loadWorkspaceRoster, resolveWorkspaceForRead, resolveWorkspaceForWrite, sessionTeamStamp, type Workspace, type WorkspaceRoster } from "./resolveWorkspace.js";

/** The group's deps: `flow.callingSession` names the calling session from exact evidence only. */
export type WriteDeps = PublishDeps & { flow?: { callingSession: () => string | undefined; unnamedAgent?: () => boolean } };

/** The calling session's stamp as resolveWorkspaceForWrite takes it: undefined at a person's own shell, null when an agent runs this and its workspace cannot be read. */
export async function writerStamp(post: Parameters<typeof sessionTeamStamp>[0], session: string | undefined, unnamedAgent: () => boolean): Promise<string | null | undefined> {
  if (session) return sessionTeamStamp(post, session);
  return unnamedAgent() ? null : undefined;
}

/** The workspace a read lists: --team, else the calling session's own, else the active team. Throws WorkspaceUnresolved. */
export async function workspaceForRead(deps: PublishDeps, team: string | undefined, session: string | undefined): Promise<Workspace> {
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  const stamp = team ? null : await sessionTeamStamp((route, body) => apiPost(deps, route, body, { read: true, exitOnError: false }), session);
  return resolveWorkspaceForRead(roster, team, stamp);
}

/** `profile`: at a person's shell, the checkout's `[line] team` comes before the active team. Throws WorkspaceUnresolved. */
export async function workspaceForWrite(deps: WriteDeps, team: string | undefined, opts: { profile?: boolean } = {}): Promise<{ ws: Workspace; roster: WorkspaceRoster }> {
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  const stamp = team ? undefined : await writerStamp(
    (route, body) => apiPost(deps, route, body, { read: true, exitOnError: false }),
    deps.flow?.callingSession(), () => deps.flow?.unnamedAgent?.() ?? false,
  );
  const named = team || (opts.profile && stamp === undefined ? lineDefaults().team : undefined);
  return { ws: resolveWorkspaceForWrite(roster, named, { sessionStamp: stamp }), roster };
}
