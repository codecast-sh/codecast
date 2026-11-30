// "Move to workspace" on a session: where it sits now and where its owner can
// move it. Pure and relative-import only, so the phone's long-press sheet
// draws the same choices as the web's right-click submenu.

export type WorkspaceChoice = { teamId: string | null; name: string; current: boolean };

type SessionRow = { user_id?: unknown; is_private?: boolean; team_id?: unknown; team_session?: boolean };

// A team still being created holds a client stub id until its echo; the server cannot move a session into it yet.
const isServerId = (id: string) => /^[a-z0-9]{32}$/.test(id);
type TeamRow = { _id?: unknown; name?: string } | null | undefined;

/** The team a session is shared with, or null when it is Personal (private, or shared with no team). */
export function sessionWorkspaceOf(row: SessionRow): string | null {
  return row.is_private === false && row.team_id ? String(row.team_id) : null;
}

/**
 * Personal first, then each of the viewer's teams by name, the current one
 * marked. Null when the viewer does not own the session (only its owner moves
 * it) or the team owns it (a team session stays in its team).
 */
export function workspaceChoices(row: SessionRow, teams: readonly TeamRow[] | Record<string, TeamRow> | null | undefined, viewerId: unknown): WorkspaceChoice[] | null {
  if (viewerId == null || row.user_id == null || String(row.user_id) !== String(viewerId)) return null;
  if (row.team_session) return null;
  const current = sessionWorkspaceOf(row);
  const list = (Array.isArray(teams) ? teams : Object.values(teams ?? {}))
    .filter((t): t is { _id: unknown; name?: string } => !!t?._id && isServerId(String(t._id)))
    .map((t) => ({ teamId: String(t._id), name: t.name || "Team", current: String(t._id) === current }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [{ teamId: null, name: "Personal", current: current === null }, ...list];
}
