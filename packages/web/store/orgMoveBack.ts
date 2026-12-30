// Settling a failover as an org intent: Move back (convex roleFailover.moveBack),
// Keep here (roleFailover.keepHere, `keep`), or Move now on a role that stays on
// its machine (roleFailover.moveNow, `now`). Each takes the line off the role
// (orgSlice.ts header), so the owner's line leaves the role in the same tick as
// the press, a stale org.tree push replays the removal, the echo is a tree
// with no failover (or a newer one), and a refusal puts the line back.
import type { RoleFailover } from "@codecast/shared/contracts/roleFailover";

export type MoveBackIntent = { kind: "moveBack"; id: string; role_id: string; handle: string; from: RoleFailover; keep?: true; now?: true; at: number };
type Tree = { roles: Array<{ _id: string; handle: string; failover?: RoleFailover }> };

const roleOf = (tree: Tree | null | undefined, roleId: string) => tree?.roles.find((r) => r._id === roleId);

/** The intent for a press on Move back (or Keep here, or Move now), or null when the role has no such line to settle. */
export function moveBackIntent(tree: Tree, roleId: string, id: string, how?: "keep" | "now"): MoveBackIntent | null {
  const role = roleOf(tree, roleId);
  const f = role?.failover;
  return role && f && (how === "now" ? f.kept && f.next : f.to) ? { kind: "moveBack", id, role_id: roleId, handle: role.handle, from: JSON.parse(JSON.stringify(f)), ...(how ? { [how]: true as const } : {}), at: Date.now() } : null;
}

export function moveBackEchoed(tree: Tree, intent: MoveBackIntent): boolean {
  const role = roleOf(tree, intent.role_id);
  return !role || role.failover?.at !== intent.from.at;
}

export function applyMoveBack(tree: Tree, intent: MoveBackIntent): void {
  const role = roleOf(tree, intent.role_id);
  if (role?.failover?.at === intent.from.at) delete role.failover;
}

export function revertMoveBack(tree: Tree | null | undefined, intent: MoveBackIntent): void {
  const role = roleOf(tree, intent.role_id);
  if (role && !role.failover) role.failover = intent.from;
}
