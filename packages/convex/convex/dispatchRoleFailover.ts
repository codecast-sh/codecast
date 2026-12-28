// What a person does about a role's failover line, behind dispatch (convex/dispatch.ts spreads these into
// SIDE_EFFECTS): move it back, move it now, or keep it where it is (roleFailover.ts). No Convex functions here, so
// dispatch imports it without a cycle.
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { HandlerCtx } from "./dispatchHelpers";

export const ROLE_FAILOVER_SIDE_EFFECTS: Record<string, (ctx: HandlerCtx, userId: Id<"users">, args: any) => Promise<any>> = {
  moveOrgRoleBack: async (ctx, _userId, [roleId]: [string]) => {
    return await ctx.runMutation((api as any).roleFailover.moveBack, { role_id: roleId });
  },
  moveOrgRoleNow: async (ctx, _userId, [roleId, deviceId]: [string, string]) => {
    return await ctx.runMutation((api as any).roleFailover.moveNow, { role_id: roleId, device_id: deviceId });
  },
  keepOrgRoleHere: async (ctx, _userId, [roleId]: [string]) => {
    return await ctx.runMutation((api as any).roleFailover.keepHere, { role_id: roleId });
  },
};
