// Whether an existing session may change machine now: the rule (leaveRefusal, arriveRefusal), then the same read from
// the database. A leaf, so every writer of owner_device_id can ask it.
import { isOffReservation, isRecordsReservation, machineHoldRow, machineHoldText } from "@codecast/shared/contracts";
import { ownDevice } from "./ownDevice";

type Ctx = { db: any };

type HeldMachine = { label?: string; display_name?: string; reserved_for?: string };
const machineName = (d: HeldMachine): string => d.display_name ?? d.label ?? "this machine";

const LIFT_OFF = "The person whose machine it is can lift that with \"Open to any work\" in Settings, Machines";

/** Why no session may leave this machine now, or null: one kept for its records holds what it has, and one switched off
 *  on purpose would be started by the move. Moves queued before it was switched off wait for it (offMachineRefusal). */
export function leaveRefusal(d: HeldMachine | null | undefined): string | null {
  if (d && isRecordsReservation(d)) return `${machineName(d)} ${machineHoldText(d)}, so its sessions stay there until that ends`;
  if (d && isOffReservation(d)) return `${machineName(d)} ${machineHoldText(d)}, so its sessions wait there. ${LIFT_OFF}`;
  return null;
}

/** Why no session may move onto this machine now, or null. */
export function arriveRefusal(d: HeldMachine | null | undefined): string | null {
  if (d && isRecordsReservation(d)) return `${machineName(d)} ${machineHoldText(d)}, so nothing moves there until that ends`;
  if (d && isOffReservation(d)) return `${machineName(d)} ${machineHoldText(d)}, so nothing moves there. ${LIFT_OFF}`;
  return null;
}

/** Why a move planned before one of its machines was switched off stays queued, or null. */
export function waitRefusal(d: HeldMachine | null | undefined): string | null {
  return d && isOffReservation(d) ? `${machineName(d)} ${machineHoldText(d)}, so this move waits until that is lifted` : null;
}

/** The machines no session may leave now, each with why, over all of a person's device rows. */
export function stayingMachines(devices: ReadonlyArray<any>): Map<string, string> {
  return new Map(devices.flatMap((d) => { const why = leaveRefusal(machineHoldRow(d, devices)); return why ? [[d.device_id, why] as const] : []; }));
}

/** Why a session may not go from one of these machines to another now, or null: leaving `from`, arriving on `to`, and the
 *  machine that sends it (`by`), over all of a person's device rows. */
export function moveRefusalAmong(devices: ReadonlyArray<any>, { from, to, by }: { from?: string; to?: string; by?: string }): string | null {
  const hold = (id: string | undefined) => { const d = devices.find((r) => r.device_id === id); return d ? machineHoldRow(d, devices) : null; };
  return leaveRefusal(hold(from)) ?? arriveRefusal(hold(to)) ?? leaveRefusal(hold(by));
}

/** machineHoldRow for one device row, read from the database: what leaveRefusal and arriveRefusal are asked about. */
export async function holdRowOf(ctx: Ctx, d: any): Promise<any> {
  if (!d?.cloud_host || leaveRefusal(d)) return d ?? null;
  return machineHoldRow(d, await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", d.user_id)).collect());
}

/** The same for one of a person's machines, by its device id. */
export const machineHold = async (ctx: Ctx, userId: any, deviceId: string | undefined): Promise<any> =>
  deviceId ? await holdRowOf(ctx, await ownDevice(ctx, userId, deviceId)) : null;

/** Why a session may not go to `dest` now, or null. The machine it is already on moves nothing. */
export async function moveRefusalTo(ctx: Ctx, conv: any, dest: any): Promise<string | null> {
  const owner: string | undefined = conv.owner_device_id;
  if (owner && owner === dest?.device_id) return null;
  return leaveRefusal(await machineHold(ctx, conv.user_id, owner)) ?? arriveRefusal(await holdRowOf(ctx, dest));
}

/** The same for a claim, a start or a cloud placement, which is also how a new session first gets its machine: one that
 *  has none yet may start on a held machine named for it. */
export async function takeRefusal(ctx: Ctx, conv: any, deviceId: string): Promise<string | null> {
  if (!conv.owner_device_id || conv.owner_device_id === deviceId) return null;
  return await moveRefusalTo(ctx, conv, await ownDevice(ctx, conv.user_id, deviceId));
}

/** Why a session's files may not be copied from these machines to those, or null: the check a transfer asks before it
 *  touches either one. Both ends count whoever owns the session, since both are written to; so does its owner. */
export async function copyRefusalBetween(ctx: Ctx, userId: any, conv: any, from: string[], to: string[]): Promise<string | null> {
  const owner: string | undefined = conv?.owner_device_id;
  for (const id of new Set([...(owner && !to.includes(owner) ? [owner] : []), ...from])) {
    const refusal = leaveRefusal(await machineHold(ctx, userId, id));
    if (refusal) return refusal;
  }
  for (const id of new Set(to)) {
    const refusal = arriveRefusal(await machineHold(ctx, userId, id));
    if (refusal) return refusal;
  }
  return null;
}

export async function requireTakeable(ctx: Ctx, conv: any, deviceId: string): Promise<void> {
  const refusal = await takeRefusal(ctx, conv, deviceId);
  if (refusal) throw new Error(`This session can't move: ${refusal}`);
}

/** Refuses a move the planner would refuse for the machine's sake: off or onto one that is held. Every function that changes a
 *  session's machine asks it, so a caller of its own (a role's move, a transfer's last step) cannot go round the planner.
 *  Asking for the machine it is on already moves nothing. */
export async function requireMovable(ctx: Ctx, conv: any, dest: any): Promise<void> {
  const refusal = await moveRefusalTo(ctx, conv, dest);
  if (refusal) throw new Error(`This session can't move: ${refusal}`);
}
