import { personNameFor } from "./lib/personNaming";
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./functions";
import type { Id } from "./_generated/dataModel";
import { allRolesInBoundary, isHeadOfPeopleRole, headOfPeopleIn } from "./lib/orgAccess";
import { performStaff } from "./orgRoles";

// One agent at the root (docs/architecture/org-staffing.md S22). A workspace
// that has a standing agent (an anchors row with no role pointer) and no root
// role gets one: the anchor's session is seated as the Head of People through
// the same seating `cast org staff` uses (S16), so nothing restarts and every
// alias keeps working. Personal workspaces too. Idempotent: a seated anchor
// carries `org_role_id` and is passed over on the next run.
//
// `planRootSeats` is the read-only half: it names every workspace the run
// would touch and why some are left alone, so the run can be read before it
// is made. `seatRootRoles` applies that plan, all or nothing: a seating that
// fails throws out of the mutation, so no workspace is left with a Head of
// People row and no seat; the plan is read first, and a failed run is fixed
// and run again.

export type RootSeatAction =
  | "seat"          // a live anchor with a session and no root role: seat it
  | "retired_root"  // the same, where a person retired an earlier root and kept the agent: seated under a fresh root
  | "seated"        // already a role's seat (org_role_id set)
  | "no_session"    // the anchor never came online; nothing to seat
  | "dead_session"  // its session completed; the row is a leftover
  | "two_roots";    // a root role already stands in another session; a person decides

export type RootSeatRow = {
  anchor_id: Id<"anchors">;
  workspace: string;
  kind: "team" | "user";
  host: string;
  conversation: string | null;
  action: RootSeatAction;
  root_role?: string;
  /** The retired root this seat replaces (`retired_root` only). */
  retired_root?: { short_id: string; handle: string };
  /** The run was told to seat other workspaces; this one waits. */
  held?: boolean;
};

export const ROOT_SEAT_ACTIONS_THAT_SEAT: ReadonlySet<RootSeatAction> = new Set(["seat", "retired_root"]);

async function nameOf(ctx: { db: any }, id: Id<"users"> | undefined): Promise<string> {
  const u = id ? await ctx.db.get(id) : null;
  return u ? personNameFor(u, null) : String(id ?? "?");
}

export async function planRootSeats(ctx: { db: any }): Promise<RootSeatRow[]> {
  const anchors: any[] = await ctx.db.query("anchors").collect();
  const out: RootSeatRow[] = [];
  for (const a of anchors) {
    if (a.status === "decommissioned") continue;
    const boundary = a.team_id ? { team_id: a.team_id } : { scope_user_id: a.scope_user_id };
    const workspace = a.team_id ? ((await ctx.db.get(a.team_id))?.name ?? String(a.team_id)) : `${await nameOf(ctx, a.scope_user_id)} (personal)`;
    const conv = a.conversation_id ? await ctx.db.get(a.conversation_id) : null;
    const row: RootSeatRow = {
      anchor_id: a._id,
      workspace,
      kind: a.scope_type,
      host: await nameOf(ctx, a.host_user_id),
      conversation: conv?.short_id ?? null,
      action: "seat",
    };
    const head = await headOfPeopleIn(ctx, boundary);
    if (head) row.root_role = head.short_id;
    if (a.org_role_id) row.action = "seated";
    else if (!conv) row.action = "no_session";
    else if (conv.status === "completed") row.action = "dead_session";
    else if (head?.anchor_id && String(head.anchor_id) !== String(a._id)) {
      const seat = await ctx.db.get(head.anchor_id);
      if (seat && seat.status !== "decommissioned") row.action = "two_roots";
    }
    // A root a person retired while keeping the agent: the workspace still
    // gets a named root (S22), but the plan says which seat it replaces.
    if (row.action === "seat" && !head) {
      const retired = (await allRolesInBoundary(ctx, boundary)).filter((r) => isHeadOfPeopleRole(r) && r.status === "retired").sort((x, y) => (y.updated_at ?? 0) - (x.updated_at ?? 0))[0];
      if (retired) { row.action = "retired_root"; row.retired_root = { short_id: retired.short_id, handle: retired.handle }; }
    }
    out.push(row);
  }
  return out;
}

// `only` names the anchor rows to seat (the ids the plan prints); the rest
// of the plan is reported with `held` and left as it is, so a person can
// seat their own workspaces and leave other people's for them to hire.
export async function performSeatRootRoles(ctx: any, dryRun: boolean, only?: ReadonlySet<string>): Promise<{ dry_run: boolean; rows: RootSeatRow[]; seated: number }> {
  const rows = await planRootSeats(ctx);
  let seated = 0;
  for (const row of rows) {
    if (only && ROOT_SEAT_ACTIONS_THAT_SEAT.has(row.action) && !only.has(String(row.anchor_id))) row.held = true;
  }
  if (!dryRun) {
    for (const row of rows) {
      if (!ROOT_SEAT_ACTIONS_THAT_SEAT.has(row.action) || row.held) continue;
      const a = await ctx.db.get(row.anchor_id);
      // The host is the person the role reports to and the one who seats
      // it: the seating note reads as theirs, and the role's admin is the
      // person who already runs the agent. A failure here propagates, so
      // the whole run rolls back with it.
      const standing = a.conversation_id ? await ctx.db.get(a.conversation_id) : null;
      const out = await performStaff(ctx, a.host_user_id, { team_id: a.team_id ?? undefined, seat: "existing", project_path: standing?.project_path ?? undefined });
      row.root_role = out.role.short_id;
      row.action = "seated";
      seated++;
    }
  }
  return { dry_run: dryRun, rows, seated };
}

// Read only: which workspaces the run would touch, and why the rest are left.
// `packages/convex/run.sh orgRootSeat:rootSeatPlan` (through packages/convex/deploy.sh's env).
export const rootSeatPlan = internalQuery({
  args: {},
  handler: async (ctx) => planRootSeats(ctx),
});

// Run once: `packages/convex/run.sh orgRootSeat:seatRootRoles '{"dry_run":true}'`, then
// without. `anchor_ids` seats only those rows (from the plan's `anchor_id`).
export const seatRootRoles = internalMutation({
  args: { dry_run: v.optional(v.boolean()), anchor_ids: v.optional(v.array(v.string())) },
  handler: async (ctx, args) => performSeatRootRoles(ctx, !!args.dry_run, args.anchor_ids ? new Set(args.anchor_ids) : undefined),
});
