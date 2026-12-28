import { internalMutation, mutation } from "./functions";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { cleanReservationPurpose } from "@codecast/shared/contracts";
import { reissueStrandedCloudSpawns } from "./cloudPlacement";
import { DEVICE_ONLINE_MS, isOffReservation } from "./deviceRouting";
import { sendMovesHeldFor } from "./lib/heldMoves";
import { ownDevice } from "./lib/startQueue";
import { getAuthenticatedUserId } from "./permissions";

/** How often, and how many times, the moves that waited are looked at again: long enough for a runner's longest idle wait. */
const HELD_MOVES_RECHECK_MS = 10 * 60 * 1000;
const HELD_MOVES_RECHECKS = 36;

/**
 * A remote machine is no longer switched off, so the work that waited goes on:
 * sessions parked on it are started, queued moves are sent, and a message that
 * waits wakes it (recoverPending). One that stopped under two minutes ago still reads as online, so the scan runs
 * when that reading is settled; a machine that beats by then needs no wake.
 */
async function resumeWaitingWork(ctx: any, userId: Id<"users">, device: any) {
  const settled = Math.max(0, device.last_seen + DEVICE_ONLINE_MS - Date.now());
  await ctx.scheduler.runAfter(settled, (internal as any).cloudWake.recoverPending, { ownerUserId: userId, deviceId: device.device_id, lifted: true });
  await ctx.scheduler.runAfter(0, (internal as any).deviceReservation.startParkedSessions, { user_id: userId, device_id: device.device_id });
  await ctx.scheduler.runAfter(0, (internal as any).deviceReservation.sendHeldMoves, { user_id: userId, device_id: device.device_id, tries: 0 });
}

/**
 * Has a laptop that is online start the sessions parked on this one machine;
 * the person's other machines were not touched, so nothing starts there. With
 * no laptop online they start when one comes back (users.catchUpCameOnline).
 */
export const startParkedSessions = internalMutation({
  args: { user_id: v.id("users"), device_id: v.string() },
  handler: async (ctx, { user_id, device_id }) => {
    const devices = await ctx.db.query("devices").withIndex("by_user_id", (q) => q.eq("user_id", user_id)).collect();
    const laptop = devices.find((d) => !d.is_remote && Date.now() - d.last_seen < DEVICE_ONLINE_MS);
    if (laptop) await reissueStrandedCloudSpawns(ctx, user_id, laptop.device_id, device_id);
  },
});

export const sendHeldMoves = internalMutation({
  args: { user_id: v.id("users"), device_id: v.string(), tries: v.number() },
  handler: async (ctx, { user_id, device_id, tries }) => {
    if (!(await sendMovesHeldFor(ctx, user_id, device_id)) || tries >= HELD_MOVES_RECHECKS) return;
    await ctx.scheduler.runAfter(HELD_MOVES_RECHECK_MS, (internal as any).deviceReservation.sendHeldMoves, { user_id, device_id, tries: tries + 1 });
  },
});

/**
 * Keep one of the caller's machines for one job (purpose), or open it again
 * (empty purpose). A reserved machine is skipped by every automatic placement
 * and takes work only by name: a --device pick, a move, a line slot. Sessions
 * already running there stay. Settings → Machines writes it through the
 * setDeviceReservation dispatch, the CLI through `cast devices reserve`.
 */
export async function performSetDeviceReservation(ctx: any, userId: Id<"users">, deviceId: string, purpose: string) {
  const device = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  const reserved_for = cleanReservationPurpose(purpose);
  await ctx.db.patch(device._id, { reserved_for: reserved_for ?? undefined });
  if (device.is_remote && isOffReservation(device) && !isOffReservation({ reserved_for })) await resumeWaitingWork(ctx, userId, device);
  return { reserved_for };
}

export const setDeviceReservation = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string(), purpose: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performSetDeviceReservation(ctx, userId, args.device_id, args.purpose);
  },
});
