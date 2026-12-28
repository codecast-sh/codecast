import { mutation } from "./functions";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { cleanReservationPurpose } from "@codecast/shared/contracts";
import { ownDevice } from "./lib/startQueue";
import { getAuthenticatedUserId } from "./permissions";
import { findPullableConversation } from "./devices";

/**
 * Keep one of the caller's machines for one job (purpose), or open it again
 * (empty purpose). A reserved machine is skipped by every automatic placement
 * and takes work only by name: a --device pick, a move, a line slot. Sessions
 * already running there stay. Settings → Machines writes it through the
 * setDeviceReservation dispatch, the CLI through `cast devices reserve`.
 */
export async function performSetDeviceReservation(ctx: any, userId: Id<"users">, deviceId: string, purpose: string, lead?: string) {
  const device = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  const reserved_for = cleanReservationPurpose(purpose);
  // The lead: any ref to a session the owner runs, owns or sees in the team (a short id or a full session id). A
  // reservation made again without one keeps it; opening the machine clears it.
  const leadRow = lead && reserved_for ? await findPullableConversation(ctx, userId, lead) : null;
  if (lead && reserved_for && !leadRow) throw new Error(`No session matches "${lead}"`);
  await ctx.db.patch(device._id, {
    reserved_for: reserved_for ?? undefined,
    ...(!reserved_for ? { lead_session_id: undefined } : leadRow ? { lead_session_id: leadRow._id } : {}),
  });
  return { reserved_for, lead_session_id: reserved_for ? (leadRow?._id ?? device.lead_session_id ?? null) : null };
}

export const setDeviceReservation = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string(), purpose: v.string(), lead: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performSetDeviceReservation(ctx, userId, args.device_id, args.purpose, args.lead);
  },
});
