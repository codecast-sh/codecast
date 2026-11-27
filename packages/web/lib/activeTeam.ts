// The team the active workspace scopes to: the store's mirror
// (clientState.ui.active_team_id), on every platform. The sanctioned switch
// (hooks/useSwitchWorkspace) writes it and the canonical users.active_team_id
// in the same tick, so a switch re-scopes everything at once. Shared chat and
// call code reads the active team through here. undefined is the personal
// workspace.
export function activeTeamIdOf(s: any): string | undefined {
  const id = s?.clientState?.ui?.active_team_id;
  return id ? String(id) : undefined;
}

const NO_MEMBERS: any[] = Object.freeze([]) as unknown as any[];
const rosterCache = new WeakMap<object, Map<string, any[]>>();

/**
 * THE reader of the team roster (`teamMembers`). The store holds the rosters
 * of the teams it has been fed, each row stamped with the team it came from
 * (`roster_team`, by useSyncTeamMembers). Only the active team's rows are
 * returned: in the personal workspace, and after a switch until the new
 * team's roster lands, it reads empty, never the last team's people. The
 * answer is the store's own array when every row matches (the common case),
 * and stable per (array, team) otherwise, so it is safe as a selector.
 */
export function teamMembersOf(s: any): any[] {
  return teamMembersFor(s, activeTeamIdOf(s));
}

/** One named team's roster, for an object that belongs to a team other than
 *  the window's (a decision in the viewer-wide queue): empty until that team's
 *  roster has been fed (useSyncTeamMembers(team)). Stable as teamMembersOf. */
export function teamMembersFor(s: any, team: string | null | undefined): any[] {
  const list = s?.teamMembers as any[] | null | undefined;
  if (!team || !list || list.length === 0) return NO_MEMBERS;
  let perTeam = rosterCache.get(list);
  const hit = perTeam?.get(team);
  if (hit) return hit;
  const mine = list.every((m) => m?.roster_team === team) ? list : list.filter((m) => m?.roster_team === team);
  const out = mine.length ? mine : NO_MEMBERS;
  if (!perTeam) { perTeam = new Map(); rosterCache.set(list, perTeam); }
  perTeam.set(team, out);
  return out;
}

/** A roster push for `team` laid over the held rosters: that team's rows are
 *  replaced, every other team's kept, so two surfaces feeding different teams
 *  (the header's active team, a decision's own) never evict each other. Rows
 *  of a team the viewer no longer belongs to are dropped once `teams` names
 *  the viewer's teams. */
export function withTeamRoster(s: any, rows: unknown, team: string): any[] {
  const fresh = stampRoster(rows, team);
  const held = (s?.teamMembers as any[] | null | undefined) ?? [];
  const mine = Array.isArray(s?.teams) && s.teams.length ? new Set(s.teams.map((t: any) => String(t?._id))) : null;
  const others = held.filter((m) => m?.roster_team && m.roster_team !== team && (!mine || mine.has(String(m.roster_team))));
  return others.length ? [...others, ...fresh] : fresh;
}

/** Stamp a roster push with the team it answers for (see teamMembersOf). */
export function stampRoster(rows: unknown, team: string): any[] {
  return Array.isArray(rows) ? rows.map((m) => (m && typeof m === "object" ? { ...m, roster_team: team } : m)) : [];
}
