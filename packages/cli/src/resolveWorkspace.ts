// The ONE place the CLI decides which workspace a command operates in.
//
// Before this, every subcommand guessed: pass `--team` through if given,
// otherwise send nothing and let the server resolve `users.active_team_id`.
// That is two sources of truth for one question, and they disagree. It was
// reproduced live — `cast chat new` with no `--team` created a channel in team
// Union while the shell context said codecast, because the server read a
// pointer the user had last moved in the web app.
//
// The rule (matching web and mobile):
//   • The CANONICAL pointer is `users.active_team_id`. Unset means the PERSONAL
//     workspace — a real answer, not a missing one.
//   • An explicit `--team` always wins; `--team personal` names the personal
//     workspace while the pointer is a team.
//   • READS may resolve and default. WRITES must send an explicit workspace,
//     so the server never has to guess where a created row belongs.
//   • Inside an agent session the session's own workspace comes before the
//     pointer, for reads and writes (writeWorkspace.ts).
//
// The pointer is fetched once per process (short TTL, so a long-lived daemon
// notices a team switch) and shared by every subcommand.

import { workspaceFeatureEnabled, type TeamFeatureKey, type TeamFeatures } from "@codecast/shared/contracts";
import { isConvexId } from "@codecast/shared/entities";

export type Workspace =
  | { kind: "team"; teamId: string; name?: string }
  | { kind: "personal" };

export type WorkspaceRoster = {
  teams: Array<{ _id: string; name: string; role?: string; features?: TeamFeatures }>;
  activeTeamId: string | null;
  userId?: string;
};

/** How long a fetched pointer stays fresh. Short: a `cast ws`-style long-lived
 *  process must see a team switch made in the web app within a few seconds. */
export const WORKSPACE_TTL_MS = 15_000;

type Cache = { at: number; roster: WorkspaceRoster };
let cache: Cache | null = null;

/** Test seam and switch-away reset. */
export function clearWorkspaceCache(): void {
  cache = null;
  stampRead = null;
}

/**
 * The caller's teams plus the canonical active pointer, cached for TTL.
 * `fetchRoster` is injected so this file stays free of transport concerns
 * (the CLI passes its authenticated cliPost).
 */
export async function loadWorkspaceRoster(
  fetchRoster: () => Promise<{ teams?: any[]; active_team_id?: string | null; user_id?: string }>,
  now: number = Date.now(),
): Promise<WorkspaceRoster> {
  if (cache && now - cache.at < WORKSPACE_TTL_MS) return cache.roster;
  const raw = await fetchRoster();
  const roster: WorkspaceRoster = {
    teams: (raw?.teams ?? []).filter(Boolean).map((t: any) => ({
      _id: String(t._id), name: String(t.name ?? ""), role: t.role, features: t.features,
    })),
    activeTeamId: raw?.active_team_id ? String(raw.active_team_id) : null,
    userId: raw?.user_id ? String(raw.user_id) : undefined,
  };
  cache = { at: now, roster };
  return roster;
}

/** The words `--team` accepts for the personal workspace, so a command can
 *  name it while the active pointer is a team. A real team of the same name
 *  still wins: the roster is matched first. */
export const PERSONAL_WORKSPACE_WORDS = ["personal", "me"] as const;

export function namesPersonalWorkspace(wanted: string): boolean {
  return (PERSONAL_WORKSPACE_WORDS as readonly string[]).includes(wanted.trim().toLowerCase());
}

/** Match a `--team` value against the roster by id, exact name, or slug-ish
 *  name — a person types the name they see, not the id. */
export function matchTeam(
  roster: WorkspaceRoster,
  wanted: string,
): { _id: string; name: string } | null {
  const w = wanted.trim().toLowerCase();
  if (!w) return null;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return (
    roster.teams.find((t) => t._id.toLowerCase() === w) ??
    roster.teams.find((t) => t.name.toLowerCase() === w) ??
    roster.teams.find((t) => norm(t.name) === norm(w)) ??
    null
  );
}

/**
 * Resolve the workspace for a READ. An explicit team wins; otherwise the
 * canonical pointer; otherwise personal. An unmatched value shaped like a team
 * id passes through, since the roster can lag a new membership and a read that
 * lands in the wrong place costs only a re-run. An unmatched name raises
 * WorkspaceUnresolved with the real teams: the server can only refuse it as a
 * malformed id.
 */
export function resolveWorkspaceForRead(
  roster: WorkspaceRoster,
  explicitTeam?: string,
  /** The calling session's server stamp (`team:<id>`, `personal`, or null
   *  outside a session). The session's folder decides its workspace, so a
   *  session reads its own before the pointer, which follows whatever the
   *  person last picked in an app: a Codecast session of someone whose pointer
   *  says Union otherwise woke Union's @release for Codecast work, and a
   *  `~/.claude` session read Union's priorities and org. */
  sessionStamp?: string | null,
): Workspace {
  if (!explicitTeam && sessionStamp === "personal") return { kind: "personal" };
  if (!explicitTeam && sessionStamp?.startsWith("team:")) {
    const hit = roster.teams.find((t) => t._id === sessionStamp.slice("team:".length));
    if (hit) return { kind: "team", teamId: hit._id, name: hit.name };
  }
  if (explicitTeam) {
    const hit = matchTeam(roster, explicitTeam);
    if (hit) return { kind: "team", teamId: hit._id, name: hit.name };
    if (namesPersonalWorkspace(explicitTeam)) return { kind: "personal" };
    if (!isConvexId(explicitTeam.trim())) throw new WorkspaceUnresolved(unknownTeamMessage(roster, explicitTeam));
    return { kind: "team", teamId: explicitTeam.trim() };
  }
  if (roster.activeTeamId) {
    const hit = roster.teams.find((t) => t._id === roster.activeTeamId);
    return { kind: "team", teamId: roster.activeTeamId, name: hit?.name };
  }
  return { kind: "personal" };
}

export class WorkspaceUnresolved extends Error {}

/** The calling session's server stamp for resolveWorkspaceForRead, read once
 *  per process: null outside a session or when the server cannot say. */
let stampRead: { session: string; stamp: Promise<string | null> } | null = null;
export function sessionTeamStamp(post: (route: string, body: Record<string, unknown>) => Promise<any>, session: string | undefined): Promise<string | null> {
  if (!session) return Promise.resolve(null);
  if (stampRead?.session !== session) {
    stampRead = { session, stamp: post("/cli/workflows/workspace-facts", { session }).then((r) => (typeof r?.workspace === "string" ? r.workspace : null), () => null) };
  }
  return stampRead.stamp;
}

/**
 * Resolve the workspace for a WRITE. Same inputs, but the answer must be
 * something the caller can be told: an unknown `--team`, or no team at all
 * when the command needs one, raises with the list of real choices rather
 * than letting the server pick.
 */
export function resolveWorkspaceForWrite(
  roster: WorkspaceRoster,
  explicitTeam: string | undefined,
  /** `sessionStamp`: the calling session's workspace (`team:<id>`, `personal`), null when an agent runs this and the
   *  server cannot say, undefined at a person's own shell. */
  opts: { teamRequired?: boolean; sessionStamp?: string | null } = {},
): Workspace {
  if (explicitTeam) {
    const hit = matchTeam(roster, explicitTeam);
    if (hit) return { kind: "team", teamId: hit._id, name: hit.name };
    if (namesPersonalWorkspace(explicitTeam)) {
      if (opts.teamRequired) throw new WorkspaceUnresolved(noTeamMessage(roster));
      return { kind: "personal" };
    }
    throw new WorkspaceUnresolved(unknownTeamMessage(roster, explicitTeam, opts.teamRequired));
  }
  if (opts.sessionStamp !== undefined) {
    const hit = roster.teams.find((t) => `team:${t._id}` === opts.sessionStamp);
    if (hit) return { kind: "team", teamId: hit._id, name: hit.name };
    if (opts.sessionStamp !== "personal") throw new WorkspaceUnresolved(sessionUnreadMessage(roster, opts.teamRequired));
    if (opts.teamRequired) throw new WorkspaceUnresolved(noTeamMessage(roster));
    return { kind: "personal" };
  }
  if (roster.activeTeamId) {
    const hit = roster.teams.find((t) => t._id === roster.activeTeamId);
    // Membership can lapse while the pointer still names the team.
    if (!hit) throw new WorkspaceUnresolved(stalePointerMessage(roster));
    return { kind: "team", teamId: hit._id, name: hit.name };
  }
  if (opts.teamRequired) throw new WorkspaceUnresolved(noTeamMessage(roster));
  return { kind: "personal" };
}

function teamList(roster: WorkspaceRoster): string {
  if (roster.teams.length === 0) return "  (you are not a member of any team)";
  return roster.teams.map((t) => `  ${t.name}  ${t._id}`).join("\n");
}

/**
 * A command's `--team <name|id>` as a team id, for a route that takes only an
 * id: a name sent as is reaches the server as a malformed id and comes back
 * as "Value does not match validator". An id the roster lacks passes through,
 * since the roster can lag a new membership and the server checks it anyway.
 */
export async function teamIdForFlag(
  fetchRoster: Parameters<typeof loadWorkspaceRoster>[0],
  wanted: string,
): Promise<string> {
  const roster = await loadWorkspaceRoster(fetchRoster);
  const hit = matchTeam(roster, wanted);
  if (hit) return hit._id;
  if (isConvexId(wanted.trim())) return wanted.trim();
  throw new WorkspaceUnresolved(`No team matching "${wanted}". Your teams:\n${teamList(roster)}`);
}

/** The choices a refusal lists: personal is one only where the command can write there. */
const choices = (roster: WorkspaceRoster, teamRequired?: boolean) => `${teamList(roster)}${teamRequired ? "" : "\n  personal  your own workspace"}`;

export function unknownTeamMessage(roster: WorkspaceRoster, wanted: string, teamRequired?: boolean): string {
  return `No team matching "${wanted}". Your teams:\n${choices(roster, teamRequired)}`;
}

export function noTeamMessage(roster: WorkspaceRoster): string {
  return `This command writes to a team, and none is named. Pass --team <name|id>:\n${teamList(roster)}`;
}

export function sessionUnreadMessage(roster: WorkspaceRoster, teamRequired?: boolean): string {
  return `Nothing was saved: the workspace this session belongs to could not be read. Pass --team <name|id>:\n${choices(roster, teamRequired)}`;
}

export function stalePointerMessage(roster: WorkspaceRoster): string {
  return `Your active team is no longer one you belong to. Pass --team <name|id>:\n${teamList(roster)}`;
}

/** The wire argument for a resolved workspace: a team id, or nothing for the
 *  personal workspace (which every chat endpoint treats as "no team"). */
export function workspaceArgs(ws: Workspace): { team_id?: string } {
  return ws.kind === "team" ? { team_id: ws.teamId } : {};
}

/** The workspace as a positive value for the work routes (tasks, plans,
 *  projects): a named team, or the personal workspace said outright, so a
 *  shell whose active team is a team can still list and file personal work.
 *  Nothing is sent when the person named no workspace: the route's own
 *  default (the directory rule, the session's team) stays in force. */
export function workspaceScope(ws: Workspace): { workspace: "team"; team_id: string } | { workspace: "personal" } {
  return ws.kind === "team" ? { workspace: "team", team_id: ws.teamId } : { workspace: "personal" };
}

/** How to name the resolved workspace in output. */
export function workspaceLabel(ws: Workspace): string {
  return ws.kind === "team" ? (ws.name || ws.teamId) : "personal";
}

/**
 * Is `key` on for the workspace? A team reads its own flag; the personal
 * workspace is off unless the catalog marks the feature `personal`, in which
 * case any of the person's teams having it on counts (shared rule:
 * workspaceFeatureEnabled). Unknown team in the roster = off, never everything.
 */
export function workspaceHasFeature(roster: WorkspaceRoster, ws: Workspace, key: TeamFeatureKey): boolean {
  return workspaceFeatureEnabled(roster.teams, ws.kind === "team" ? ws.teamId : null, key);
}

/**
 * The caller's other workspaces (every team but `current`, and personal when
 * `current` is a team) where `has` finds the name, so a miss in one workspace
 * can say where the name lives instead of reading as missing. A probe that
 * fails counts as absent.
 */
export async function otherWorkspacesWith(
  roster: WorkspaceRoster,
  current: Workspace,
  has: (ws: Workspace) => Promise<boolean>,
): Promise<Workspace[]> {
  const others: Workspace[] = [
    ...roster.teams.filter((t) => current.kind !== "team" || t._id !== current.teamId).map((t): Workspace => ({ kind: "team", teamId: t._id, name: t.name })),
    ...(current.kind === "team" ? [{ kind: "personal" } as Workspace] : []),
  ];
  const found = await Promise.all(others.map((ws) => has(ws).catch(() => false)));
  return others.filter((_, i) => found[i]);
}

/** `"@cmo" is in Codecast: add --team Codecast`, or null when it is nowhere else. */
export function elsewhereHint(what: string, hits: Workspace[]): string | null {
  if (!hits.length) return null;
  const flag = (ws: Workspace) => {
    const name = workspaceLabel(ws);
    return `--team ${/^[\w.-]+$/.test(name) ? name : JSON.stringify(name)}`;
  };
  const names = hits.map(workspaceLabel);
  return hits.length === 1
    ? `${what} is in ${names[0]}: add ${flag(hits[0])}`
    : `${what} is in ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}: add ${flag(hits[0])} (or another of those)`;
}
