import { mutation } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { cleanReservationPurpose, isRecordsReservation } from "@codecast/shared/contracts";
import { releaseRecordsMachine } from "./lib/recordsHold";
import { ownDevice } from "./lib/startQueue";
import { getAuthenticatedUserId } from "./permissions";

/**
 * Keep one of the caller's machines for one job (purpose), or open it again
 * (empty purpose). A reserved machine is skipped by every automatic placement
 * and takes work only by name: a --device pick, a move, a line slot. Sessions
 * already running there stay. Settings → Machines writes it through the
 * setDeviceReservation dispatch, the CLI through `cast devices reserve`.
 * `allow` names the sessions a machine kept for its records still lets go on
 * over a usage limit (devices.records_allow). Either one left out stays as it is.
 */
export async function performSetDeviceReservation(ctx: any, userId: Id<"users">, deviceId: string, purpose: string | undefined, allow?: Doc<"devices">["records_allow"]) {
  const device = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  const reserved_for = purpose === undefined ? device.reserved_for ?? null : cleanReservationPurpose(purpose);
  const records = isRecordsReservation({ reserved_for });
  if (allow?.length && !records) throw new Error("Only a machine kept for its records takes a list of sessions");
  for (const a of allow ?? []) {
    const conv = await ctx.db.get(a.conversation_id);
    if (!conv || conv.user_id !== userId || conv.owner_device_id !== deviceId) throw new Error("A session on that list does not run on this machine");
  }
  await ctx.db.patch(device._id, { reserved_for: reserved_for ?? undefined, records_allow: records ? allow ?? device.records_allow : undefined });
  if (isRecordsReservation(device) && !records) await releaseRecordsMachine(ctx, userId, device);
  return { reserved_for };
}

export const setDeviceReservation = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    purpose: v.optional(v.string()),
    allow: v.optional(v.array(v.object({ conversation_id: v.id("conversations"), move: v.optional(v.boolean()) }))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performSetDeviceReservation(ctx, userId, args.device_id, args.purpose, args.allow);
  },
});
