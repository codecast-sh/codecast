// Machines kept for their records (devices.reserved_for starts with "records"):
// nothing is deleted there and no new work is placed there (lib/recordsMachine.ts).
// The sessions already there are not held: they recover from a usage limit,
// change account and move to another machine as anywhere else.
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isOffReservation, isRecordsReservation } from "@codecast/shared/contracts";
import { isDeviceOnline } from "../ccAccountsShared";
import { isRecoveryContinue, requestRemoteWake } from "../cloudWake";
import { endParked } from "../executionBindings";
import { clearHasPendingIfQuiet } from "../pendingMessages";
import { refusesResume } from "../pendingMessageWrites";
import { RECORDS_KEPT_NOTE, withoutKeptNote } from "./blockedWorkers";
import { setDeviceAccountNames } from "./deviceAccountNames";
import { holdRowOf } from "./machineChange";

type Ctx = { db: any };
type Device = Doc<"devices">;
type Conv = Doc<"conversations">;

/** Who asks. `only`: the one session a request named by its id. `person`: signed in to the app, not a cast token. */
export type RecoveryAsk = { only?: Id<"conversations">; person?: boolean };

// A session started with the promise that nothing reaches it after its brief (conversations.one_brief: `cast spawn
// --one-brief`, a flow station with one_brief=true). Union's independent reviewers need it: a verdict given after any
// message is refused, so a reviewer stopped on a limit is replaced, never continued. Account recovery reads the rule
// where it picks stopped sessions, where it sends, and where a machine's own late send comes in (pendingMessageWrites.ts refusesResume). The
// stop stays on the row, so whoever runs the session sees it. A message someone writes still gets through.
/** Whether recovery leaves this session stopped. The one way through is a person's press on this session alone. */
export function keepsToBrief(conv: Pick<Conv, "_id" | "one_brief">, ask: RecoveryAsk = {}): boolean {
  return conv.one_brief === true && !(ask.person === true && ask.only === conv._id);
}

/** The person's machines kept for their records, by device id, offline ones included. */
export async function recordsMachines(ctx: Ctx, userId: Id<"users">): Promise<Map<string, Device>> {
  const devices: Device[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return new Map(devices.filter(isRecordsReservation).map((d) => [d.device_id, d]));
}

/** The continues parked for a machine while a reservation for its records still held its sessions back. A fenced one a daemon has taken is no longer waiting. */
async function parkedContinues(ctx: Ctx, userId: Id<"users">, deviceId: string): Promise<Doc<"pending_messages">[]> {
  const rows: Doc<"pending_messages">[] = await ctx.db
    .query("pending_messages")
    .withIndex("by_owner_status_device", (q: any) => q.eq("owner_user_id", userId).eq("status", "held").eq("target_device_id", deviceId))
    .collect();
  return rows.filter((r) => isRecoveryContinue(r) && !r.queued && (r.delivery_protocol_version === undefined || r.delivery_status === "pending"));
}

/** Takes the notes off this machine's sessions and sends the continues parked for it. Returns whether there were any. */
async function releaseParked(ctx: Ctx & { scheduler: any }, userId: Id<"users">, device: Device): Promise<boolean> {
  const stops: Conv[] = await ctx.db
    .query("conversations")
    .withIndex("by_user_pending_api_error", (q: any) => q.eq("user_id", userId).eq("pending_api_error", true))
    .collect();
  const noted = stops.filter((c) => c.owner_device_id === device.device_id && c.session_error === RECORDS_KEPT_NOTE);
  for (const c of noted) await ctx.db.patch(c._id, withoutKeptNote(c));
  const parked = await parkedContinues(ctx, userId, device.device_id);
  for (const row of parked) {
    const conv: Conv | null = await ctx.db.get(row.conversation_id);
    // Its session was killed since, or is held to its brief.
    if (conv && refusesResume(conv, row.client_id)) {
      await endParked(ctx, row);
      continue;
    }
    await ctx.db.patch(row._id, { status: "pending" });
    if (!conv) continue;
    await ctx.db.patch(conv._id, { has_pending_messages: true, ...withoutKeptNote(conv) });
    await requestRemoteWake(ctx, conv, true);
  }
  return noted.length + parked.length > 0;
}

/**
 * What the earlier rule left on a machine that is still kept for its records: the same release, with the reservation
 * standing. Finds nothing once it has run. One switched off under another of its ids is left alone until that is lifted.
 */
export async function repairKeptMachine(ctx: Ctx & { scheduler: any }, device: Device): Promise<void> {
  if (!isRecordsReservation(device) || isOffReservation(await holdRowOf(ctx, device))) return;
  if (await releaseParked(ctx, device.user_id, device)) await bookRecovery(ctx, device.user_id, device);
}

/**
 * The reservation ended: the notes come off, and a recovery pass picks the stopped sessions up the normal way. Without
 * the pass nothing would, because each stop booked its check long ago. A machine that is offline now is left out of
 * that pass, so its row gets a check that is already due: its next beat books the pass it missed (resumeRecovery).
 * The continues parked for it wait for it again, and wake it as any message does.
 */
export async function releaseRecordsMachine(ctx: Ctx & { scheduler: any }, userId: Id<"users">, device: Device): Promise<void> {
  await releaseParked(ctx, userId, device);
  await bookRecovery(ctx, userId, device);
}

async function bookRecovery(ctx: Ctx & { scheduler: any }, userId: Id<"users">, device: Device): Promise<void> {
  const now = Date.now();
  if (!isDeviceOnline(device, now)) await ctx.db.patch(device._id, { cc_auto_switch_state: { ...device.cc_auto_switch_state, next_check_at: now } });
  await ctx.scheduler.runAfter(0, internal.accountSwitch.autoSwitchCheck, { user_id: userId });
}

/** Takes a machine off the roster: its row (null when it has none), its account names and its daemon's state. That ends a reservation too. */
export async function deleteDevice(ctx: Ctx & { scheduler: any }, userId: Id<"users">, deviceId: string, device: Device | null): Promise<void> {
  if (device && isRecordsReservation(device)) await releaseRecordsMachine(ctx, userId, device);
  if (device) await ctx.db.delete(device._id);
  await setDeviceAccountNames(ctx, userId, deviceId, null);
  await ctx.scheduler.runAfter(0, internal.capabilityState.deleteDeviceState, { user_id: userId, device_id: deviceId });
}
