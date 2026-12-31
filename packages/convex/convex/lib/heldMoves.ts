// Queued moves that waited for a switched off machine, sent once it is opened
// again (deviceReservation.ts), and failed ones a person runs again, which a
// held machine refuses. Apart from migrationReissue.ts, which every heartbeat
// loads.
import type { Id } from "../_generated/dataModel";
import { machineHoldRow } from "@codecast/shared/contracts";
import { runsAgain } from "@codecast/shared/contracts/moveRehearsal";
import { DEVICE_ONLINE_MS, isOffReservation } from "../deviceRouting";
import { moveRefusalAmong } from "./machineChange";
import { endsOf } from "./migrationUnderway";
import { batchRowsOf, enqueueRunner, loadBatch, machinesOf, offMachineRefusal, recentBatches, runnersOnTheirWay, sourceOf } from "./migrationReissue";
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

/**
 * Re-queue the failed rows of a batch and wake the executors again. Rows keep
 * their ids and attempt counts; a row whose session moved meanwhile is
 * re-validated by beginSession, not here. One that would move off or onto a
 * held machine stays as it was and says why, as a new move of it would be
 * refused; with only such rows nothing is written and the reason is thrown.
 */
export async function performRetryFailed(ctx: { db: any }, userId: Id<"users">, batchId: string, now = Date.now()): Promise<{ requeued: number; command_ids: string[]; refused: Array<{ conversation_id: string; short_id?: string; title?: string; reason: string }> }> {
  const batch = await loadBatch(ctx, userId, batchId);
  if (!batch) throw new Error("no such batch");
  if (batch.resource_offload) throw new Error("Review resource offload again before retrying this batch");
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const again: any[] = [];
  const held: Array<{ row: any; reason: string }> = [];
  for (const row of (await batchRowsOf(ctx, batchId)).filter(runsAgain)) {
    const reason = moveRefusalAmong(devices, endsOf(row, await ctx.db.get(row.conversation_id)));
    if (reason) held.push({ row, reason });
    else again.push(row);
  }
  if (held.length && !again.length) throw new Error(`Nothing was moved again: ${[...new Set(held.map((h) => h.reason))].join("; ")}`);
  for (const { row, reason } of held) await ctx.db.patch(row._id, { error: `not moved again: ${reason}`, updated_at: now });
  for (const row of again) {
    await ctx.db.patch(row._id, {
      status: "queued" as const, error: undefined, stage: undefined, finished_at: undefined, started_at: undefined,
      resume_command_id: undefined, updated_at: now,
    });
  }
  const commandIds: string[] = [];
  if (again.length > 0) {
    await ctx.db.patch(batch._id, { cancelled_at: undefined, updated_at: now });
    for (const executor of new Set<string>(again.map((row) => row.executor_device_id))) commandIds.push(await enqueueRunner(ctx, userId, batchId, executor, now));
  }
  return {
    requeued: again.length, command_ids: commandIds,
    refused: held.map(({ row, reason }) => ({ conversation_id: String(row.conversation_id), short_id: row.short_id, title: row.title, reason })),
  };
}
