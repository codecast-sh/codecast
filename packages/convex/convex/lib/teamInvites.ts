// Team invite codes and the removals that close them for one person.

import type { Id } from "../_generated/dataModel";
import { isTeamAdmin } from "../privacy";

// How long a team invite code lives from the moment it is generated.
export const INVITE_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function inviteRowFor(ctx: { db: any }, teamId: Id<"teams">, email: string): Promise<any | null> {
  return ctx.db
    .query("team_invites")
    .withIndex("by_team_email", (q: any) => q.eq("team_id", teamId).eq("email", email))
    .first();
}

/** Whether the row is an invite still open on the team's current link. */
export function inviteIsPending(invite: { accepted_at?: number; invite_code: string } | null, team: { invite_code?: string }): boolean {
  return !!invite && !invite.accepted_at && invite.invite_code === team.invite_code;
}

// An admin removal is recorded on the person's invite row for the team
// (team_invites, by their address and their account), so the link or the
// enrollment profile they still hold does not let them straight back in.
// Everyone else's keeps working: it refuses only a credential issued before the
// removal, and only until an admin invites them again (a fresh invite email, a
// new code or a new enrollment token).
export async function recordAdminRemoval(
  ctx: { db: any },
  team: { _id: Id<"teams">; invite_code?: string },
  member: { _id: Id<"users">; email?: string },
  adminId: Id<"users">,
): Promise<void> {
  const email = member.email?.trim().toLowerCase() ?? "";
  const now = Date.now();
  const row = email ? await inviteRowFor(ctx, team._id, email) : null;
  if (row) {
    await ctx.db.patch(row._id, { removed_at: now, removed_user_id: member._id, ...(row.accepted_at ? {} : { accepted_at: now }) });
    return;
  }
  // accepted_at keeps this row from holding a seat as a pending invite.
  await ctx.db.insert("team_invites", {
    team_id: team._id, email, invite_code: team.invite_code ?? "", invited_by: adminId,
    created_at: now, accepted_at: now, removed_at: now, removed_user_id: member._id,
  });
}

/** Whether an admin removed this person after `issuedAt`, when the credential they bring was made, and no admin has invited them since. */
export async function removedSince(
  ctx: { db: any },
  teamId: Id<"teams">,
  issuedAt: number,
  person: { _id?: Id<"users">; email?: string } | null,
): Promise<boolean> {
  const email = person?.email?.trim().toLowerCase();
  const invite = email ? await inviteRowFor(ctx, teamId, email) : null;
  const byAccount: any[] = person?._id
    ? await ctx.db
        .query("team_invites")
        .withIndex("by_team_removed_user", (q: any) => q.eq("team_id", teamId).eq("removed_user_id", person._id))
        .collect()
    : [];
  const removedAt = Math.max(0, ...[invite, ...byAccount].map((r) => r?.removed_at ?? 0));
  if (!removedAt) return false;
  if (invite && invite.created_at > removedAt && (await isTeamAdmin(ctx, invite.invited_by, teamId))) return false;
  return issuedAt <= removedAt;
}

/** The same, for the team's current invite code. */
export const removedSinceCodeIssued = (
  ctx: { db: any },
  team: { _id: Id<"teams">; invite_code_expires_at?: number },
  person: { _id?: Id<"users">; email?: string } | null,
): Promise<boolean> => removedSince(ctx, team._id, team.invite_code_expires_at ? team.invite_code_expires_at - INVITE_CODE_TTL_MS : 0, person);
