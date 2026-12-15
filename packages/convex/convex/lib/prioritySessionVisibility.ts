// Which workspace a session belongs to for priorities, and whether a team may
// list it: the ONE predicate the pass (priorityPassRun.ts) and the API
// (priorities.ts) decide team-workspace questions with.
//
// A session is listed to a team when its owner is still a member, lists their
// sessions to that team at all (privacy.listsSessionsToTeam, the team session
// list's rule), and the team may read at least its summary at the level the
// owner shared when it started (privacy.teamReadLevelSync over
// effectiveMembershipVisibility). That last read is what keeps a locked-private
// session out even when it was auto-shared, where the policy team
// (teamVisibleConvTeam) would still name the team. Such a session counts in that
// team's workspace; one shared with no team is its owner's personal work. A
// workflow's run log counts in its team's workspace too (team work) but is
// never listed to a teammate (isRunLog, as the team floor leaves it out).
//
// Leaf: reads rows, defines no functions.
import { isRunLog } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { getOwnerMembership, listsSessionsToTeam, teamReadLevelSync } from "../privacy";
import { currentMembershipVisibility, effectiveMembershipVisibility, type MembershipVisibilityFacts } from "../teamVisibility";

type Session = Pick<Doc<"conversations">, "user_id" | "team_id" | "is_private" | "team_visibility" | "started_at" | "is_workflow_primary" | "workflow_run_id">;

type Owner = { activity_visibility?: string | null } | null;

/** Pure: the session shared with `teamId` (so it counts in that team's workspace), given its owner's account and their membership there (absent when not a member). */
export function sessionSharedWithTeam(conv: Session, teamId: Id<"teams"> | string, owner: Owner, membership: MembershipVisibilityFacts | null | undefined): boolean {
  if (!membership || !conv.team_id || String(conv.team_id) !== String(teamId)) return false;
  if (!listsSessionsToTeam(owner, currentMembershipVisibility(membership))) return false;
  return teamReadLevelSync(conv, effectiveMembershipVisibility(membership, conv.started_at)) !== "none";
}

/** Pure: the session listed to a teammate in `teamId`: shared with the team, and not a workflow's run log. */
export function sessionListedToTeam(conv: Session, teamId: Id<"teams"> | string, owner: Owner, membership: MembershipVisibilityFacts | null | undefined): boolean {
  return !isRunLog(conv) && sessionSharedWithTeam(conv, teamId, owner, membership);
}

/**
 * Pure: a session filed onto a priority of its owner's in another workspace
 * by the person: their own move, or a known link (a fork following a parent
 * they filed there), which mark it `priority_across` as they write the link,
 * or the classifier's filing of a private session onto its owner's priority in
 * the team it sits in (inOwnTeamFolder). Any other filing across by the
 * classifier (written before it stopped crossing) is no such filing, nor is one made in its own workspace that later left it
 * (made private, moved). The pass lets those go. A teammate still sees a
 * filing across only where it is listed to them (Reader.listed).
 */
export function placedAcrossWorkspaces(conv: Pick<Doc<"conversations">, "user_id" | "team_id" | "priority_across" | "priority_set_by">, ownerId: Id<"users"> | string, workspace: string): boolean {
  if (!conv.priority_across || String(conv.user_id) !== String(ownerId)) return false;
  return conv.priority_set_by === "person" || conv.priority_set_by === "link" || (conv.priority_set_by === "classifier" && inOwnTeamFolder(conv, workspace));
}

/**
 * Pure: `workspace` is the team the session sits in, though it counts as its owner's personal work (a private
 * session there). The classifier may file it onto its owner's own priorities in that team, as a filing across, so
 * no teammate reads it through the priority (lib/priorityAccess) and the team's pass never reads it.
 */
export function inOwnTeamFolder(conv: Pick<Doc<"conversations">, "team_id">, workspace: string): boolean {
  return !!conv.team_id && workspace === `team:${conv.team_id}`;
}

export type SessionVisibility = {
  /** The session listed to a teammate in this team (chips, counts, history, the pin line). */
  listedTo: (conv: Session, teamId: Id<"teams"> | string) => Promise<boolean>;
  /** The workspace key the session counts in: its team's when listed there, else its owner's personal one. */
  workspaceOf: (conv: Session) => Promise<string>;
};

/** The reader for one call: each owner's account and membership are read once. */
export function sessionVisibility(ctx: { db: any }): SessionVisibility {
  const owners = new Map<string, Promise<any>>();
  const memberships = new Map<string, Promise<MembershipVisibilityFacts | null | undefined>>();
  const sharedWith = async (conv: Session, teamId: Id<"teams"> | string) => {
    if (!conv.team_id || String(conv.team_id) !== String(teamId)) return false;
    const owner = String(conv.user_id);
    const key = `${owner}|${teamId}`;
    if (!owners.has(owner)) owners.set(owner, ctx.db.get(conv.user_id));
    if (!memberships.has(key)) memberships.set(key, getOwnerMembership(ctx, conv.user_id, conv.team_id));
    return sessionSharedWithTeam(conv, teamId, await owners.get(owner), await memberships.get(key));
  };
  return {
    listedTo: async (conv, teamId) => !isRunLog(conv) && (await sharedWith(conv, teamId)),
    workspaceOf: async (conv) => (conv.team_id && (await sharedWith(conv, conv.team_id)) ? `team:${conv.team_id}` : `user:${conv.user_id}`),
  };
}
