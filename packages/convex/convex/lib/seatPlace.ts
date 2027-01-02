import { ROLE_MOVES_KEPT, type RoleFailoverReason } from "@codecast/shared/contracts/roleFailover";
import { runsForWorkspace } from "./accessKeys";

// Where a role's seat runs, and as whom. The standing session is the one home
// of both facts: the daemon rewrites its project_path when it places the
// session on a machine (the foreign path of another laptop becomes this
// machine's checkout of the same repo), and a move (cast pull, cast role move,
// cast migrate) changes its user_id and device. The role and anchor rows keep
// no copy, so a moved seat needs no second write to stay true.
//
// `host_user_id` on the role is who seated it. It answers only while no
// standing session exists, and for access (orgAccess), never for routing.

export function seatPlace(
  seat: { host_user_id: any },
  standing: { user_id: any; project_path?: string | null } | null | undefined,
): { runner_user_id: any; project_path: string | undefined } {
  return {
    runner_user_id: standing?.user_id ?? seat.host_user_id,
    project_path: standing?.project_path ?? undefined,
  };
}

/** The person who runs a role now: its standing session's runner, else who
 *  seated it. The sessions a role takes in are this person's. */
export async function roleRunner(ctx: { db: any }, role: { host_user_id: any; anchor_id?: any }): Promise<any> {
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  const standing = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
  return seatPlace(role, standing).runner_user_id;
}

/** Whether a seat may run on this person's machine: a team's seat only while they are on the team. A turn or a run
 *  sent there carries the team's words and work to them. */
export async function seatRunnerStands(ctx: { db: any }, seat: { team_id?: any }, runner: any): Promise<boolean> {
  return !seat.team_id || (await runsForWorkspace(ctx, runner, `team:${seat.team_id}`));
}

/** What a caller reads when it does not. */
export const SEAT_RUNNER_LEFT = "The person whose machine it runs on is no longer on the team: move it to a member's machine first";

// The record of a role's standing session moving between machines
// (org_roles.moves). Every move goes through the reparent, which writes the
// entry; the failover then says why (roleFailover.ts).
type SeatHost = { device_id: string; label: string };

/** The reparent placed a role's standing session on `to`; `from` is null when it was there already or had no machine. */
export async function roleSeatMoved(ctx: { db: any }, roleId: any, move: { from: SeatHost | null; to: SeatHost; by?: any; why?: string }): Promise<void> {
  const role = await ctx.db.get(roleId);
  if (!role) return;
  // The failover line (roleFailover.ts) describes where the session sits; any
  // move elsewhere makes it false, so it goes with the move.
  if (role.failover && role.failover.to?.device_id !== move.to.device_id) await ctx.db.patch(role._id, { failover: undefined });
  if (move.from) await noteRoleMove(ctx, role, { ...move, from: move.from });
}

async function noteRoleMove(ctx: { db: any }, role: any, move: { from: SeatHost; to: SeatHost; by?: any; why?: string }): Promise<void> {
  await ctx.db.patch(role._id, { moves: [{ at: Date.now(), ...move }, ...(role.moves ?? [])].slice(0, ROLE_MOVES_KEPT) });
}

/** Say why the move just made happened. The sweep's own move was chosen by nobody, so it names no person. */
export async function explainLastMove(ctx: { db: any }, roleId: any, reason: RoleFailoverReason, opts: { byPerson: boolean }): Promise<void> {
  const [last, ...rest] = (await ctx.db.get(roleId))?.moves ?? [];
  if (!last) return;
  const { by, ...move } = last;
  await ctx.db.patch(roleId, { moves: [{ ...move, reason, ...(opts.byPerson && by ? { by } : {}) }, ...rest] });
}
