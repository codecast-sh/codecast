import { internalMutation, mutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { recordsRefusal } from "./lib/recordsMachine";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { cleanReservationPurpose, normalizeGitOrigin } from "@codecast/shared/contracts";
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

/**
 * Close one of the caller's machines to new runs of any flow, until `until` when given, or open it again (no `why`).
 * What runs there goes on, and the machine's label and the repositories it takes runs of stay as they are.
 */
export const setRunHold = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string(), why: v.optional(v.string()), until: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const device = await ownDevice(ctx, userId, args.device_id);
    if (!device) throw new Error("Unknown device");
    const why = args.why?.replace(/\s+/g, " ").trim().slice(0, 200);
    const now = Date.now();
    if (why && args.until !== undefined && args.until <= now) throw new Error("That end time has passed already");
    const line_hold = why ? { why, at: now, ...(args.until !== undefined ? { until: args.until } : {}) } : undefined;
    await ctx.db.patch(device._id, { line_hold });
    // Readers that take no clock (linePlacement slotRuns) see the row alone, so its end clears it.
    if (line_hold?.until) await ctx.scheduler.runAt(line_hold.until, internal.deviceReservation.endRunHold, { id: device._id, at: now });
    return { line_hold: line_hold ?? null };
  },
});

/** The end of the hold set at `at`; one set since stays. */
export const endRunHold = internalMutation({
  args: { id: v.id("devices"), at: v.number() },
  handler: async (ctx, args) => {
    const device = await ctx.db.get(args.id);
    if (device?.line_hold?.at === args.at) await ctx.db.patch(args.id, { line_hold: undefined });
  },
});

/**
 * Which repositories' runs one of the caller's machines takes (an empty list: runs by name only, as before), and the
 * free disk it needs for one more (null: the usual limit). An argument left out changes nothing. A machine kept for
 * its records takes no runs, so no repository opens it.
 */
export const setRunRules = mutation({
  args: { api_token: v.optional(v.string()), device_id: v.string(), repos: v.optional(v.array(v.string())), disk_gb: v.optional(v.union(v.number(), v.null())) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const device = await ownDevice(ctx, userId, args.device_id);
    if (!device) throw new Error("Unknown device");
    const records = args.repos?.length ? recordsRefusal(device) : null;
    if (records) throw new Error(records);
    const repos = args.repos?.map((r) => {
      const origin = normalizeGitOrigin(/^[\w.-]+\/[\w.-]+$/.test(r.trim()) ? `https://github.com/${r.trim()}` : r);
      if (!origin) throw new Error(`"${r}" names no repository: write owner/name, or its git address`);
      return origin;
    });
    if (typeof args.disk_gb === "number" && !(args.disk_gb >= 1 && args.disk_gb <= 100_000)) throw new Error("The disk limit is a number of GB, 1 or more");
    await ctx.db.patch(device._id, {
      ...(repos ? { run_repos: repos.length ? [...new Set(repos)] : undefined } : {}),
      ...(args.disk_gb !== undefined ? { run_disk_floor_gb: args.disk_gb ?? undefined } : {}),
    });
    const now: Doc<"devices"> | null = await ownDevice(ctx, userId, args.device_id);
    return { run_repos: now?.run_repos ?? [], run_disk_floor_gb: now?.run_disk_floor_gb ?? null };
  },
});
