// Whether an existing session may change machine now, read from the database. The rule itself is leaveRefusal and
// arriveRefusal in sessionMigrationPlan.ts. A leaf, so every writer of owner_device_id can ask it.
import { ownDevice } from "./ownDevice";
import { arriveRefusal, leaveRefusal } from "./sessionMigrationPlan";

type Ctx = { db: any };

/** Why a session may not go to `dest` now, or null. The machine it is already on moves nothing. */
export async function moveRefusalTo(ctx: Ctx, conv: any, dest: any): Promise<string | null> {
  const owner: string | undefined = conv.owner_device_id;
  if (owner && owner === dest?.device_id) return null;
  return leaveRefusal(owner ? await ownDevice(ctx, conv.user_id, owner) : null) ?? arriveRefusal(dest);
}

/** The same for a claim, a start or a cloud placement, which is also how a new session first gets its machine: one that
 *  has none yet may start on a held machine named for it. */
export async function takeRefusal(ctx: Ctx, conv: any, deviceId: string): Promise<string | null> {
  if (!conv.owner_device_id || conv.owner_device_id === deviceId) return null;
  return await moveRefusalTo(ctx, conv, await ownDevice(ctx, conv.user_id, deviceId));
}

export async function requireTakeable(ctx: Ctx, conv: any, deviceId: string): Promise<void> {
  const refusal = await takeRefusal(ctx, conv, deviceId);
  if (refusal) throw new Error(`This session can't move: ${refusal}`);
}
