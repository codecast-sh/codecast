// Machines kept for their records (devices.reserved_for starts with "records"):
// nothing starts there by itself while the reservation stands. Recovery reads
// the rule here, where it picks stopped sessions (listBlockedConversations) and
// where it sends commands (insertSwitchCommands). A person's own message to a
// session there is not recovery and still goes through.
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isRecordsReservation } from "@codecast/shared/contracts";
import { isDeviceOnline } from "../ccAccountsShared";
import { dropRecoveryWake, isRecoveryContinue, requestRemoteWake } from "../cloudWake";
import { cancelParkedDelivery, isFencedPendingMessage } from "../executionBindings";
import { clearHasPendingIfQuiet } from "../pendingMessages";
import { refusesResume } from "../pendingMessageWrites";
import { RECORDS_KEPT_NOTE, withoutKeptNote } from "./blockedWorkers";
import { setDeviceAccountNames } from "./deviceAccountNames";

type Ctx = { db: any };
type Device = Doc<"devices">;
type Conv = Doc<"conversations">;

/** Who asks. `only`: the one session a request named by its id. `move`: to another account, not a plain continue. `person`: signed in to the app, not a cast token. */
export type RecoveryAsk = { only?: Id<"conversations">; move?: boolean; person?: boolean };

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

/**
 * Whether recovery leaves this session alone. The one way through is the reservation's own list (records_allow): a
 * session on it goes on when a request names it alone, and moves to another account only when its entry says so.
 */
export function keptStopped(kept: ReadonlyMap<string, Device>, conv: Pick<Conv, "_id" | "owner_device_id">, ask: RecoveryAsk): boolean {
  const device = conv.owner_device_id ? kept.get(conv.owner_device_id) : undefined;
  if (!device) return false;
  const entry = ask.only === conv._id ? device.records_allow?.find((a) => a.conversation_id === conv._id) : undefined;
  return !entry || (ask.move === true && entry.move !== true);
}

/** The machines that kept sessions stopped, as a person names them, for the reply to a continue or switch by hand. */
export function keptLabels(kept: ReadonlyMap<string, Device>, left: readonly Pick<Conv, "owner_device_id">[]): string[] {
  const ids = new Set(left.map((c) => c.owner_device_id));
  return [...kept.values()].filter((d) => ids.has(d.device_id)).map((d) => d.display_name ?? d.label);
}

/** Why an account switch on such a machine is refused. */
export const accountStays = (d: Pick<Device, "display_name" | "label">): string =>
  `${d.display_name ?? d.label} is kept for its records, so its account stays as it is until that ends.`;

/** Says on each session why it stays stopped. An error it already shows is left in place. */
export async function noteKept(ctx: Ctx, left: readonly Conv[]): Promise<void> {
  for (const c of left) if (!c.session_error) await ctx.db.patch(c._id, { session_error: RECORDS_KEPT_NOTE });
}

/** The continues recovery queued for a machine that stand in this state. A fenced one a daemon has taken is no longer waiting. */
async function recoveryContinues(ctx: Ctx, userId: Id<"users">, deviceId: string, status: "pending" | "held"): Promise<Doc<"pending_messages">[]> {
  const rows: Doc<"pending_messages">[] = await ctx.db
    .query("pending_messages")
    .withIndex("by_owner_status_device", (q: any) => q.eq("owner_user_id", userId).eq("status", status).eq("target_device_id", deviceId))
    .collect();
  return rows.filter((r) => isRecoveryContinue(r) && !r.queued && (r.delivery_protocol_version === undefined || r.delivery_status === "pending"));
}

/**
 * The machine becomes one kept for its records: the continues that still wait for it, queued while it was off, are
 * parked and wake nothing, and each session says why. A message a person typed waits on, the word "continue" included.
 * A fenced one keeps its place in its session's order, and no daemon can claim it while it is parked
 * (executionBindings.claimNextDeliveryInDb). A wake these continues asked for is taken back unless other work waits.
 */
export async function parkRecoveryContinues(ctx: Ctx, userId: Id<"users">, device: Device): Promise<void> {
  for (const row of await recoveryContinues(ctx, userId, device.device_id, "pending")) {
    await ctx.db.patch(row._id, { status: "held" });
    await clearHasPendingIfQuiet(ctx, row.conversation_id);
    const conv: Conv | null = await ctx.db.get(row.conversation_id);
    if (conv) await noteKept(ctx, [conv]);
  }
  const waits = await ctx.db
    .query("pending_messages")
    .withIndex("by_owner_status_device", (q: any) => q.eq("owner_user_id", userId).eq("status", "pending").eq("target_device_id", device.device_id))
    .first();
  if (!waits) await dropRecoveryWake(ctx, device._id);
}

/**
 * The reservation ended: the notes come off, and a recovery pass picks the stopped sessions up the normal way. Without
 * the pass nothing would, because each stop booked its check long ago. A machine that is offline now is left out of
 * that pass, so its row gets a check that is already due: its next beat books the pass it missed (resumeRecovery).
 * The continues parked for it wait for it again, and wake it as any message does.
 */
export async function releaseRecordsMachine(ctx: Ctx & { scheduler: any }, userId: Id<"users">, device: Device): Promise<void> {
  const noted: Conv[] = await ctx.db
    .query("conversations")
    .withIndex("by_user_pending_api_error", (q: any) => q.eq("user_id", userId).eq("pending_api_error", true))
    .collect();
  for (const c of noted) if (c.owner_device_id === device.device_id && c.session_error === RECORDS_KEPT_NOTE) await ctx.db.patch(c._id, withoutKeptNote(c));
  for (const row of await recoveryContinues(ctx, userId, device.device_id, "held")) {
    const conv: Conv | null = await ctx.db.get(row.conversation_id);
    // Its session was killed since, or is held to its brief.
    if (conv && refusesResume(conv, row.client_id)) {
      if (isFencedPendingMessage(row)) await cancelParkedDelivery(ctx, row);
      else await ctx.db.patch(row._id, { status: "cancelled" });
      continue;
    }
    await ctx.db.patch(row._id, { status: "pending" });
    if (!conv) continue;
    await ctx.db.patch(conv._id, { has_pending_messages: true, ...withoutKeptNote(conv) });
    await requestRemoteWake(ctx, conv, true);
  }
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
