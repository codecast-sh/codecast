// Whether an existing session may change machine now, read from the database. The rule itself is leaveRefusal and
// arriveRefusal in sessionMigrationPlan.ts. A leaf, so every writer of owner_device_id can ask it.
import { machineHoldRow } from "@codecast/shared/contracts";
import { ownDevice } from "./ownDevice";
import { arriveRefusal, leaveRefusal } from "./sessionMigrationPlan";

type Ctx = { db: any };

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
