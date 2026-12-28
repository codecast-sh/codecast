// Ending a team membership (endMembership) and the session owner rows that
// end with it. teams.ts calls this from every path that removes someone.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { recordAuthorityEvent } from "./authorityEvents";
import { isTeamMember } from "../privacy";
import { isTeamMachineFor } from "../sessionLaunch";
import { runnerDeviceOf } from "./runnerDevice";
import { syncPrimaryOwnerCache } from "../sessionOwners";
import { withdrawMember } from "./changesDirty";
import { purgeChatMembership } from "./chatMembershipPurge";
import { removeFromTeamHosts } from "../teamHosts";
import { scheduleSeatSync } from "./teamSeats";
import { rerouteEscalatedWait } from "./inboxOwners";
import { endSlackAccess } from "./slackPersonalAccess";

// An owner row on a session another account runs steers that account's
// daemon, and it was granted inside one team: starting the session on a
// teammate's shared machine (the machine's device_shares team), a team agent
// box (the bot's team), or a handoff or claim, which needs the session's own
// team (sessionOwnership.resolveOwnerRef). The row holds while that grant
// still does. Another team the two people happen to share grants nothing
// here: it would not let them start a session on that machine either.
// `boxTeam` is the team a box stood for before it lost its own: without it a
// box with no team reads as somebody's personal one.
export async function ownerGrantHolds(ctx: { db: any }, userId: Id<"users">, conv: any, boxTeam?: Id<"teams">): Promise<boolean> {
  const runner = await ctx.db.get(conv.user_id);
  if (!runner) return false;
  if (runner.is_bot) {
    const team = runner.team_id ?? boxTeam;
    return !team || (await isTeamMember(ctx, userId, team));
  }
  if (conv.team_id && (await isTeamMember(ctx, userId, conv.team_id))) return true;
  const device = await runnerDeviceOf(ctx, conv);
  return !!device && (await isTeamMachineFor(ctx, userId, device));
}

// What a team lends its members: the machines shared with it and its agent
// boxes. Read before any membership ends, because the release pages run after:
// deleting a team clears its boxes' own team, and a regulated delete removes
// its machine shares.
export type TeamGrants = { machines: string[]; boxes: Id<"users">[] };

const machineKey = (userId: Id<"users">, deviceId: string) => `${userId}/${deviceId}`;

export async function teamGrants(ctx: { db: any }, teamId: Id<"teams">): Promise<TeamGrants> {
  const shares = await ctx.db.query("device_shares").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect();
  const seats = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
  const users = await Promise.all(seats.map((m: any) => ctx.db.get(m.user_id)));
  return {
    machines: shares.map((sh: any) => machineKey(sh.user_id, sh.device_id)),
    boxes: users.filter((u: any) => u?.is_bot && String(u.team_id ?? "") === String(teamId)).map((u: any) => u._id),
  };
}

// Whether `teamId` is one a grant on this session could have come through.
async function grantRunsThrough(ctx: { db: any }, conv: any, teamId: Id<"teams">, grants: TeamGrants): Promise<boolean> {
  if (grants.boxes.includes(conv.user_id)) return true;
  const runner = await ctx.db.get(conv.user_id);
  if (runner?.is_bot) return String(runner.team_id ?? "") === String(teamId);
  if (String(conv.team_id ?? "") === String(teamId)) return true;
  return !!conv.owner_device_id && grants.machines.includes(machineKey(conv.user_id, conv.owner_device_id));
}

export async function dropOwnerRow(ctx: { db: any }, row: any): Promise<void> {
  await ctx.db.delete(row._id);
  await syncPrimaryOwnerCache(ctx, row.conversation_id);
}

// Owner rows one releaseStrandedOwners run checks. Each costs several reads, and
// one transaction may make 4,096.
const OWNER_ROWS_PER_RUN = 100;

// When a membership ends, drop the person's owner rows on sessions others run
// whose grant came through that team and no longer holds. One page per run
// (teamOwnerRelease.releaseStrandedOwners): a person can own thousands of sessions, more
// than the leave itself could read. Membership is read afresh for every row, so
// someone who rejoins before the last page keeps what is left.
export async function releaseStrandedOwnersPage(
  ctx: { db: any; scheduler: any },
  args: { user_id: Id<"users">; team_id: Id<"teams">; grants: TeamGrants; cursor: string | null },
): Promise<void> {
  const page = await ctx.db
    .query("session_owners")
    .withIndex("by_user", (q: any) => q.eq("user_id", args.user_id))
    .paginate({ numItems: OWNER_ROWS_PER_RUN, cursor: args.cursor });
  for (const row of page.page) {
    const conv = await ctx.db.get(row.conversation_id);
    if (!conv || String(conv.user_id) === String(args.user_id)) continue;
    if (!(await grantRunsThrough(ctx, conv, args.team_id, args.grants))) continue;
    if (await ownerGrantHolds(ctx, args.user_id, conv, args.grants.boxes.includes(conv.user_id) ? args.team_id : undefined)) continue;
    await dropOwnerRow(ctx, row);
  }
  if (!page.isDone) {
    await ctx.scheduler.runAfter(0, internal.teamOwnerRelease.releaseStrandedOwners, { ...args, cursor: page.continueCursor });
  }
}

// A wait in this team that escalated to the leaver (wait_up_person) goes on
// to the next person its audience names (shared waitAudience), never back to
// them, and the needs-input check rings that person: one who left can neither
// see the session nor act on it, and they were its whole audience.
export async function handOnEscalatedWaits(ctx: { db: any }, userId: Id<"users">, teamId: Id<"teams">): Promise<void> {
  const rows = await ctx.db
    .query("conversations")
    .withIndex("by_wait_up_person", (q: any) => q.eq("wait_up_person", userId))
    .order("desc")
    // This team's live waits, newest first: a killed session waits on nobody.
    .filter((q: any) => q.eq(q.field("team_id"), teamId))
    .filter((q: any) => q.eq(q.field("inbox_killed_at"), undefined))
    .take(ESCALATIONS_PER_LEAVE);
  for (const conv of rows) await rerouteEscalatedWait(ctx, conv, { exclude: [String(userId)] });
}
const ESCALATIONS_PER_LEAVE = 200;

/** The secrets a team's admins reach, after someone became one, stopped being one or left: in pages, since a team can hold a thousand. */
export const settleVaultRole = (ctx: { scheduler: any }, userId: Id<"users">, teamId: Id<"teams">, actor: Id<"users">, what: { was_admin: boolean; left: boolean }) =>
  ctx.scheduler.runAfter(0, internal.vaultAccess.settleMember, { user_id: userId, team_id: teamId, actor, ...what, cursor: null });

// End one user's membership in one team, and everything that rides on it:
// the roster row, chat state (reads, follows, room seats, queued pushes), the
// directory mappings that would keep stamping new conversations with the team,
// owner rows on sessions others run whose grant came through this team (in
// pages right after, releaseStrandedOwnersPage),
// and the user's own pointers when they name this team. The fallback pointer is
// the user's oldest remaining team (never index order), else no team. Every
// path that ends a membership goes through here: admin removal, self leave,
// team deletion and test cleanup, so none of them can diverge on what "gone"
// means.
export async function endMembership(
  ctx: { db: any; runMutation: any; scheduler: any },
  userId: Id<"users">,
  teamId: Id<"teams">,
  actor: Id<"users"> = userId,
  // The whole team is going: the Vault records no per-secret change and tells nobody (vault.md, Leaving and rejoining).
  // It also passes the team's grants, read before the first member (its boxes are members too) went.
  opts: { teamDeleted?: boolean; grants?: TeamGrants } = {},
): Promise<void> {
  const rows = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .collect();
  // A team being deleted takes its secrets, groups and asks with it (lib/deletionPlans.ts): no per-member Vault work.
  // Only a restricted secret has anyone to narrow; a team with none skips the Vault.
  const vaultWork = rows.length > 0 && !opts.teamDeleted && (await ctx.db.query("secrets").withIndex("by_workspace", (q: any) => q.eq("workspace", `team:${String(teamId)}`)).collect())
    .some((r: any) => !r.managed_by && r.access && r.access.team !== "manage");
  // In this transaction, through runMutation so teams.ts does not load the Vault's writes and the decisions they withdraw.
  const vault = vaultWork ? await ctx.runMutation(internal.vaultAccess.leaveSnapshot, { team_id: teamId }) : [];
  for (const row of rows) await ctx.db.delete(row._id);
  // Their Vault group rows go whether or not the team holds a restricted secret yet, so rejoining revives no group.
  if (rows.length && !opts.teamDeleted) {
    for (const m of await ctx.db.query("team_group_members").withIndex("by_team_user", (q: any) => q.eq("team_id", teamId).eq("user_id", userId)).collect()) await ctx.db.delete(m._id);
  }
  if (vaultWork) {
    await ctx.runMutation(internal.vaultAccess.afterLeave, { user_id: userId, team_id: teamId, snapshot: vault, actor });
    await settleVaultRole(ctx, userId, teamId, actor, { was_admin: rows.some((r: any) => r.role === "admin"), left: true });
  }
  if (rows.length) await scheduleSeatSync(ctx as any, teamId, "member_left");
  if (rows.length) {
    await recordAuthorityEvent(ctx, {
      kind: "team_member_removed", actor_user_id: actor, team_id: teamId, target_user_id: userId,
      detail: { before: { role: rows[0].role, visibility: rows[0].visibility } },
    });
  }
  await purgeChatMembership(ctx as any, userId, teamId);
  await endSlackAccess(ctx, userId, teamId, opts);
  // Their logins on the team's machines go too (locked, home kept).
  await removeFromTeamHosts(ctx as any, userId, teamId);
  const mappings = await ctx.db
    .query("directory_team_mappings")
    .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
    .collect();
  for (const dm of mappings) await ctx.db.delete(dm._id);
  await withdrawMember(ctx, userId, teamId);
  if (rows.length) {
    await ctx.scheduler.runAfter(0, internal.teamOwnerRelease.releaseStrandedOwners, {
      user_id: userId, team_id: teamId, grants: opts.grants ?? await teamGrants(ctx, teamId), cursor: null,
    });
  }
  await handOnEscalatedWaits(ctx, userId, teamId);

  const user = await ctx.db.get(userId);
  if (!user) return;
  const pointsHere = (id: unknown) => !!id && String(id) === String(teamId);
  if (!pointsHere(user.team_id) && !pointsHere(user.active_team_id)) return;
  const remaining = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const fallback = remaining
    .slice()
    .sort((a: any, b: any) => (a.joined_at ?? 0) - (b.joined_at ?? 0))[0];
  const patch: Record<string, unknown> = {};
  if (pointsHere(user.team_id)) {
    patch.team_id = fallback?.team_id;
    patch.role = fallback?.role;
  }
  if (pointsHere(user.active_team_id)) patch.active_team_id = fallback?.team_id;
  await ctx.db.patch(userId, patch);
}
