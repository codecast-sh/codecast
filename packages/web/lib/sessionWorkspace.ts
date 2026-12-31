// "Move to workspace" on a session: where it sits now and where its owner can
// move it. Pure, with no `@/` imports, so the phone's long-press sheet
// draws the same choices as the web's right-click submenu.
import { isConvexId } from "@codecast/shared/entities";
import { teamVisibleConvTeam } from "@codecast/shared/contracts/managedPolicy";

export type WorkspaceChoice = { teamId: string | null; name: string; current: boolean };

type SessionRow = { user_id?: unknown; is_private?: boolean; team_id?: unknown; team_visibility?: string | null; team_session?: boolean };
type TeamRow = { _id?: unknown; name?: string } | null | undefined;

/** The team a session is shared with, or null when it is Personal. The server's rule
 *  (teamVisibleConvTeam): a private session keeps its team_id as routing only. */
export function sessionWorkspaceOf(row: SessionRow): string | null {
  const team = teamVisibleConvTeam({ ...row, team_visibility: row.team_visibility ?? undefined });
  return team ? String(team) : null;
}

/** Whether a move to `to` (null: Personal) takes a session away from a team that can read it now. */
export function leavesTeam(row: SessionRow, to: string | null): boolean {
  const at = sessionWorkspaceOf(row);
  return at !== null && at !== to;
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
    .filter((t): t is { _id: unknown; name?: string } => !!t?._id && isConvexId(String(t._id)))
    .map((t) => ({ teamId: String(t._id), name: t.name || "Team", current: String(t._id) === current }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [{ teamId: null, name: "Personal", current: current === null }, ...list];
}
