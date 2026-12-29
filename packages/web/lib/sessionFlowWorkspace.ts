// Which workspace a session's flows and settings come from. It imports nothing, so a store file can ask without loading
// the flow readers (hooks/useRepoFlows.ts).

export type SessionRows = { sessions?: Record<string, any>; conversations?: Record<string, any> };

/** The workspace whose pool a session's flows come from: the team the session is routed to (its directory's team, the
 *  one `cast flow run` there reads), else the viewer's personal one. Null while the session or the viewer is unknown. */
export function sessionWorkspaceOf(s: SessionRows & { currentUser?: { _id?: unknown } | null }, id: string): string | null {
  if (!s.sessions?.[id] && !s.conversations?.[id]) return null;
  const team = s.sessions?.[id]?.team_id ?? s.conversations?.[id]?.team_id;
  if (team) return `team:${team}`;
  return s.currentUser?._id ? `user:${s.currentUser._id}` : null;
}
