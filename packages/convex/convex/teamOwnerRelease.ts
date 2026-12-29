import { v } from "convex/values";
import { internalMutation } from "./functions";
import { endMembership, releaseStrandedOwnersPage } from "./lib/teamMembershipEnd";

// The owner rows a finished membership leaves behind, a page per run
// (lib/teamMembershipEnd endMembership schedules it).
export const releaseStrandedOwners = internalMutation({
  args: {
    user_id: v.id("users"),
    team_id: v.id("teams"),
    grants: v.object({ machines: v.array(v.string()), boxes: v.array(v.id("users")) }),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => releaseStrandedOwnersPage(ctx, args),
});

/** A deleted account leaves one team. Apart from accountDelete.ts so users.ts does not load what a leave touches. */
export const leaveForDeletedAccount = internalMutation({
  args: { user_id: v.id("users"), team_id: v.id("teams") },
  handler: async (ctx, args): Promise<void> => endMembership(ctx, args.user_id, args.team_id),
});
