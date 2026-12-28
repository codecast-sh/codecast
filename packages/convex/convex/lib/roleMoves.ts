// The record of a role's standing session moving between machines
// (org_roles.moves). Every move goes through the reparent, which writes the
// entry; the failover then says why (roleFailover.ts).
import { ROLE_MOVES_KEPT, type RoleFailoverReason } from "@codecast/shared/contracts/roleFailover";

type Host = { device_id: string; label: string };

export async function noteRoleMove(ctx: { db: any }, role: any, move: { from: Host; to: Host; by: any }): Promise<void> {
  await ctx.db.patch(role._id, { moves: [{ at: Date.now(), ...move }, ...(role.moves ?? [])].slice(0, ROLE_MOVES_KEPT) });
}

/** Say why the move just made happened. The sweep's own move was chosen by nobody, so it names no person. */
export async function explainLastMove(ctx: { db: any }, roleId: any, reason: RoleFailoverReason, opts: { byPerson: boolean }): Promise<void> {
  const [last, ...rest] = (await ctx.db.get(roleId))?.moves ?? [];
  if (!last) return;
  const { by, ...move } = last;
  await ctx.db.patch(roleId, { moves: [{ ...move, reason, ...(opts.byPerson && by ? { by } : {}) }, ...rest] });
}
