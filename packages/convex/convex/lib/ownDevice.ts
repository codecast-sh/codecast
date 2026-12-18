// Whose a machine is: the one ownership test every device-targeted write uses, and every reader that says whether such
// a write would be accepted (deployTargetsState's can_rollback). A leaf, so readers take it without startQueue's graph.
import type { Id } from "../_generated/dataModel";

/** The user's own device row by device id, or null. */
export async function ownDevice(ctx: { db: any }, userId: Id<"users">, deviceId: string) {
  return await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
    .first();
}
