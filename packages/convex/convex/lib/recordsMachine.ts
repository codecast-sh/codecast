// A machine reserved for its records (devices.reserved_for starting "records", isRecordsReservation) takes no new
// work, whoever names it: no new session, run, move or line slot. Decided here, on the server, so a machine's start
// is refused whatever version of the CLI asks. What already lives there goes on: a session's restart, its own
// triggers, a run already started. One rule for every path; each path says what is new.

import { isRecordsReservation } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { ownDevice } from "./ownDevice";

type Ctx = { db: any };
type DeviceRow = { device_id?: string; label?: string | null; reserved_for?: string | null } | null | undefined;

/** Why `device` takes no new work, or null when it may. */
export function recordsRefusal(device: DeviceRow): string | null {
  if (!device || !isRecordsReservation(device)) return null;
  const name = device.label || device.device_id || "This machine";
  return `${name} is reserved for its records (${device.reserved_for!.trim()}) and takes no new work. Choose another machine with --device <another machine>.`;
}

/** recordsRefusal for the machine `deviceId` of `userId`; null when it is not theirs or not known. */
export async function recordsRefusalOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined): Promise<string | null> {
  if (!deviceId) return null;
  return recordsRefusal(await ownDevice(ctx, userId, deviceId));
}

/** Throw the refusal for `deviceId` when it has one. Inside a mutation the throw takes back everything it wrote. */
export async function refuseNewWorkOn(ctx: Ctx, userId: Id<"users">, deviceId: string | null | undefined, what?: string): Promise<void> {
  const refusal = await recordsRefusalOn(ctx, userId, deviceId);
  if (refusal) throw new Error(what ? `${what} did not start: ${refusal}` : refusal);
}

/**
 * Whether a trigger made on a machine reserved for its records (created_device_id, where its daemon fires it) is
 * refused there: it goes on when the session it belongs to, by its own row, lives on that machine, and is refused
 * otherwise. A trigger made elsewhere is not this rule's to judge.
 */
export async function triggerRefusedOnRecords(ctx: Ctx, task: { user_id: Id<"users">; created_device_id?: string; originating_conversation_id?: Id<"conversations">; created_by_conversation_id?: Id<"conversations"> }): Promise<boolean> {
  if (!task.created_device_id || !(await recordsRefusalOn(ctx, task.user_id, task.created_device_id))) return false;
  const sessionId = task.originating_conversation_id ?? task.created_by_conversation_id;
  const session = sessionId ? await ctx.db.get(sessionId) : null;
  return session?.owner_device_id !== task.created_device_id;
}
