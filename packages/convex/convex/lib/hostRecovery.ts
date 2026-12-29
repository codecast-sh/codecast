// Recovery for a cloud host on a fleet store of its own (line-pool copies,
// ccAccountsShared.runsOwnFleet): which machine a pass judges, and when the
// heartbeat books a host's switch-ahead check. Used by accountSwitch.ts and
// users.ts.
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isDeviceOnline, recoveryModeOf, runsOwnFleet, withPersonRecovery } from "../ccAccountsShared";
import { isRecordsReservation } from "@codecast/shared/contracts";

/**
 * The machine one recovery pass judges and moves. Without a device_id it is
 * the person's laptop, as it always was. With one it is that cloud host, when
 * the host runs on a fleet store of its own (line-pool copies, runsOwnFleet):
 * the host's parks and meters are about its own accounts, which the laptop's
 * pass can neither see nor move. The host pass runs under the person's
 * recovery mode (withPersonRecovery, whether or not their laptop is online), with
 * ask-first taken as auto: putting an account in the line pool is the
 * approval, and nobody sits at a host to answer an ask. Returns the host row
 * carrying that mode, so every rule below reads it as it reads a laptop's.
 * A host kept for its records has no pass: nothing there continues or moves by
 * itself (recordsHold.ts).
 */
export async function recoveryFleet(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId: string | undefined,
  online: Doc<"devices">[],
  laptop: Doc<"devices"> | undefined,
): Promise<Doc<"devices"> | undefined> {
  if (!deviceId) return laptop;
  const host = online.find((d) => d.device_id === deviceId && runsOwnFleet(d));
  if (!host || isRecordsReservation(host)) return undefined;
  const person: Doc<"devices"> | undefined = laptop ?? (await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect())
    .filter((d: Doc<"devices">) => !d.is_remote)
    .sort((a: Doc<"devices">, b: Doc<"devices">) => b.last_seen - a.last_seen)[0];
  const user = await ctx.db.get(userId);
  const on = !!person && recoveryModeOf(withPersonRecovery(person, user)) !== "off";
  return { ...host, cc_auto_switch: on, cc_recovery_ask: false, cc_auto_continue: false };
}

type DbAndScheduler = { db: any; scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } };

/**
 * The laptop whose staged release (limit_probe) the person's tick carries on: the one that holds it, since with two
 * laptops online the freshest may be the other one. Without a release it is that freshest one.
 */
export function releasingLaptop(online: Doc<"devices">[], laptop: Doc<"devices"> | undefined): Doc<"devices"> | undefined {
  return online.find((d) => !d.is_remote && d.cc_auto_switch_state?.limit_probe) ?? laptop;
}

/**
 * A staged release whose tick finds its machine offline waits for it: the release stays on the machine's row and loses
 * its booked time, which tells the machine's next beat to book the tick again (resumeRecovery). `deviceId` as in
 * recoveryFleet.
 */
export async function pauseReleases(ctx: { db: any }, userId: Id<"users">, deviceId: string | undefined, now: number): Promise<void> {
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  for (const d of devices) {
    const state = d.cc_auto_switch_state;
    if ((deviceId ? d.device_id !== deviceId : d.is_remote) || isDeviceOnline(d, now)) continue;
    if (!state?.limit_probe || state.throttle_check_at === undefined || state.throttle_check_at > now) continue;
    await ctx.db.patch(d._id, { cc_auto_switch_state: { ...state, throttle_check_at: undefined } });
  }
}

/**
 * Called on every beat with the machine's row as it stood before it. Books what the machine's recovery missed while it
 * was offline: the next tick of a release that waits for it (pauseReleases), and a pass when a booked check came due in
 * between. Nothing else would, because the stopped sessions were counted when they stopped and book no check again.
 */
export async function resumeRecovery(ctx: DbAndScheduler, userId: Id<"users">, device: Doc<"devices">, now: number): Promise<void> {
  const state = device.cc_auto_switch_state;
  if (!state || (device.is_remote && !runsOwnFleet(device))) return;
  const machine = { user_id: userId, ...(device.is_remote ? { device_id: device.device_id } : {}) };
  if (state.limit_probe && state.throttle_check_at === undefined) {
    await ctx.scheduler.runAfter(0, internal.accountSwitch.throttleContinueCheck, machine);
    await ctx.db.patch(device._id, { cc_auto_switch_state: { ...state, throttle_check_at: now } });
  }
  const due = state.next_check_at;
  if (!isDeviceOnline(device, now) && due !== undefined && due > device.last_seen && due <= now) {
    await ctx.scheduler.runAfter(0, internal.accountSwitch.autoSwitchCheck, { ...machine, due_at: now });
  }
}

/** How often one local machine may book a switch-ahead check. Its meters
 *  change on nearly every 30s beat (each fetch restamps fetched_at), and a
 *  check per beat across the fleet was a quarter of all scheduled jobs on
 *  2026-12-10, enough to hold the scheduler 45 minutes behind. */
export const SWITCH_AHEAD_BOOK_MS = 2 * 60 * 1000;

/**
 * When a meter change on a local machine should be checked: now when the last
 * booking is a window old, else at the end of the current window. A booking
 * still ahead covers the change already, because the check reads the machine's
 * meters when it runs, so it returns undefined.
 */
export function switchAheadSlot(bookedAt: number | undefined, now: number): number | undefined {
  if (bookedAt === undefined || now - bookedAt >= SWITCH_AHEAD_BOOK_MS) return now;
  if (bookedAt >= now) return undefined;
  return bookedAt + SWITCH_AHEAD_BOOK_MS;
}

/**
 * Book the switch-ahead check a heartbeat calls for. A local machine on the
 * fleet store asks when its inventory changed (new meters), at most once a
 * SWITCH_AHEAD_BOOK_MS window (switchAheadSlot); it returns the time it booked,
 * which the caller keeps on the device row as `switch_ahead_at`. A cloud host
 * on its own fleet store reads its meters from each account's holder, whose
 * beats it never sees, so it asks on its own beat, at most once a write
 * throttle window (`seenStale`).
 */
export async function scheduleSwitchAhead(
  ctx: { scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
  beat: { deviceId: string; local: boolean; ccAccounts?: { fleet_store?: boolean } | null; previous?: unknown; seenStale: boolean; bookedAt?: number; now: number },
): Promise<number | undefined> {
  if (!beat.ccAccounts?.fleet_store) return undefined;
  if (beat.local) {
    if (JSON.stringify(beat.ccAccounts) === JSON.stringify(beat.previous)) return undefined;
    const at = switchAheadSlot(beat.bookedAt, beat.now);
    if (at === undefined) return undefined;
    await ctx.scheduler.runAfter(at - beat.now, internal.accountSwitch.switchAheadCheck, { user_id: userId });
    return at;
  }
  if (beat.seenStale) {
    await ctx.scheduler.runAfter(0, internal.accountSwitch.switchAheadCheck, { user_id: userId, device_id: beat.deviceId });
  }
  return undefined;
}

type BeatAccounts = { profiles?: ReadonlyArray<{ email?: string }> } | null | undefined;

/**
 * Book a recovery pass when a machine gains an account: one just opened to it
 * (accountPool.setAccountDevices), a pool copy arriving, a new login. Sessions
 * parked there on spent accounts may now have somewhere to go, and the pass
 * that found every account spent is asleep until the next reset. A first beat
 * is not a gain. The pass is idempotent, so a spare one costs nothing.
 */
export async function scheduleRecoveryOnNewAccount(
  ctx: { scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  userId: Id<"users">,
  beat: { ccAccounts?: BeatAccounts; previous?: BeatAccounts },
): Promise<void> {
  if (!beat.ccAccounts || !beat.previous) return;
  const key = (email?: string) => email?.trim().toLowerCase();
  const before = new Set((beat.previous.profiles ?? []).map((p) => key(p.email)).filter(Boolean));
  if (!(beat.ccAccounts.profiles ?? []).some((p) => key(p.email) && !before.has(key(p.email)))) return;
  await ctx.scheduler.runAfter(0, internal.accountSwitch.autoSwitchCheck, { user_id: userId, due_at: Date.now() });
}
