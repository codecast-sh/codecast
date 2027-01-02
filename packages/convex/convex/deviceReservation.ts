import { internalMutation, mutation } from "./functions";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { cleanReservationPurpose, isRecordsReservation } from "@codecast/shared/contracts";
import { releaseRecordsMachine, repairKeptMachine } from "./lib/recordsHold";
import { reissueStrandedCloudSpawns } from "./cloudPlacement";
import { DEVICE_ONLINE_MS, isOffReservation } from "./deviceRouting";
import { sendMovesHeldFor } from "./lib/heldMoves";
import { ownDevice } from "./lib/startQueue";
import { getAuthenticatedUserId } from "./permissions";
import { findPullableConversation } from "./devices";

/** How often, and how many times, the moves that waited are looked at again: long enough for a runner's longest idle wait. */
const HELD_MOVES_RECHECK_MS = 10 * 60 * 1000;
const HELD_MOVES_RECHECKS = 36;

/**
 * A machine is no longer switched off, so the work that waited goes on: its
 * queued moves are sent. On a remote one, sessions parked there are started and
 * a message that waits wakes it (recoverPending). One that stopped under two
 * minutes ago still reads as online, so that scan runs when the reading is
 * settled; a machine that beats by then needs no wake.
 */
async function resumeWaitingWork(ctx: any, userId: Id<"users">, device: any) {
  if (device.is_remote) {
    const settled = Math.max(0, device.last_seen + DEVICE_ONLINE_MS - Date.now());
    await ctx.scheduler.runAfter(settled, (internal as any).cloudWake.recoverPending, { ownerUserId: userId, deviceId: device.device_id, lifted: true });
    await ctx.scheduler.runAfter(0, (internal as any).deviceReservation.startParkedSessions, { user_id: userId, device_id: device.device_id });
  }
  await ctx.scheduler.runAfter(0, (internal as any).deviceReservation.sendHeldMoves, { user_id: userId, device_id: device.device_id, tries: 0 });
}

/**
 * This machine is open again, or came online while still switched off (users.daemonHeartbeat).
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
 * A purpose or lead left out stays as it is.
 */
export async function performSetDeviceReservation(ctx: any, userId: Id<"users">, deviceId: string, purpose: string | undefined, lead?: string) {
  const device = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  const reserved_for = purpose === undefined ? device.reserved_for ?? null : cleanReservationPurpose(purpose);
  const records = isRecordsReservation({ reserved_for });
  const leadRow = lead && reserved_for ? await findPullableConversation(ctx, userId, lead) : null;
  if (lead && reserved_for && !leadRow) throw new Error(`No session matches "${lead}"`);
  await ctx.db.patch(device._id, {
    ...(!reserved_for ? { lead_session_id: undefined } : leadRow ? { lead_session_id: leadRow._id } : {}),
    reserved_for: reserved_for ?? undefined, records_allow: undefined });
  if (isRecordsReservation(device) && !records) await releaseRecordsMachine(ctx, userId, device);
  if (isOffReservation(device) && !isOffReservation({ reserved_for })) await resumeWaitingWork(ctx, userId, device);
  return { reserved_for, ...(lead !== undefined ? { lead_session_id: reserved_for ? (leadRow?._id ?? device.lead_session_id ?? null) : null } : {}) };
}

/** What the earlier rule left stopped on machines still kept for their records goes on (repairKeptMachine). Run by a cron, until no machine has any. */
export const repairKeptMachines = internalMutation({
  args: {},
  handler: async (ctx) => {
    // Every purpose that starts with r, in either case: isRecordsReservation then decides.
    for (const [from, to] of [["R", "S"], ["r", "s"]]) {
      const rows = await ctx.db.query("devices").withIndex("by_reserved_for", (q) => q.gte("reserved_for", from).lt("reserved_for", to)).collect();
      // One machine per transaction, so a person with many stopped sessions holds up no other machine.
      for (const d of rows.filter(isRecordsReservation)) await ctx.scheduler.runAfter(0, internal.deviceReservation.repairKept, { device: d._id });
    }
  },
});

export const repairKept = internalMutation({
  args: { device: v.id("devices") },
  handler: async (ctx, args) => {
    const device = await ctx.db.get(args.device);
    if (device) await repairKeptMachine(ctx, device);
  },
});

export const setDeviceReservation = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    purpose: v.optional(v.string()),
    lead: v.optional(v.string()),
    /** Sent by `cast devices allow` in older command lines, and refused: a reservation holds no session back. */
    allow: v.optional(v.array(v.object({ conversation_id: v.id("conversations"), move: v.optional(v.boolean()) }))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    if (args.allow) throw new Error("`cast devices allow` is retired: sessions on a machine kept for its records go on by themselves, so there is nothing to allow.");
    return performSetDeviceReservation(ctx, userId, args.device_id, args.purpose, args.lead);
  },
});
