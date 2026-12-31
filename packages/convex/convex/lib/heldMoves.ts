// Queued moves that waited for a switched off machine, sent once it is opened
// again (deviceReservation.ts). Apart from migrationReissue.ts, which every
// heartbeat loads.
import type { Id } from "../_generated/dataModel";
import { machineHoldRow } from "@codecast/shared/contracts";
import { DEVICE_ONLINE_MS, isOffReservation } from "../deviceRouting";
import { batchRowsOf, enqueueRunner, machinesOf, offMachineRefusal, recentBatches, runnersOnTheirWay, sourceOf } from "./migrationReissue";
import { IN_FLIGHT_STATUSES } from "./sessionMigrationPlan";

/**
 * A machine is no longer switched off: the queued rows that waited for it go
 * to their executors that are online (an offline one gets them on its first
 * beat back). A runner still busy with other rows of the batch answers a second
 * command with "already running", so its rows are left for the next call.
 * Returns whether another call is needed to see every row picked up.
 */
export async function sendMovesHeldFor(ctx: { db: any }, userId: Id<"users">, deviceId: string, now = Date.now()): Promise<boolean> {
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const lifted = devices.find((d: any) => d.device_id === deviceId);
  if (lifted && isOffReservation(machineHoldRow(lifted, devices))) return false;
  // Rows can name the machine by another of its device ids (machineHoldRow).
  const instance = lifted?.cloud_host?.instance_id;
  const ids = new Set([deviceId, ...devices.filter((d: any) => instance && d.cloud_host?.instance_id === instance).map((d: any) => d.device_id)]);
  const online = new Set(devices.filter((d: any) => now - d.last_seen < DEVICE_ONLINE_MS).map((d: any) => d.device_id));
  const onItsWay = await runnersOnTheirWay(ctx, userId, now);
  let left = false;
  for (const batch of await recentBatches(ctx, userId, now)) {
    if (batch.cancelled_at) continue;
    const rows = await batchRowsOf(ctx, batch.batch_id);
    const executors = new Set<string>();
    for (const row of rows) {
      if (row.status !== "queued" || !online.has(row.executor_device_id) || executors.has(row.executor_device_id)) continue;
      const conv = await sourceOf(ctx, row);
      if (machinesOf(row, conv).some((id) => ids.has(id)) && !offMachineRefusal(row, conv, devices)) executors.add(row.executor_device_id);
    }
    for (const executor of executors) {
      left = true;
      const busy = rows.some((r: any) => r.executor_device_id === executor && IN_FLIGHT_STATUSES.has(r.status));
      if (!busy && !onItsWay(executor, batch.batch_id)) await enqueueRunner(ctx, userId, batch.batch_id, executor, now);
    }
  }
  return left;
}
