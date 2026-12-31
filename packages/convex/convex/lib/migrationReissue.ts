// The daemon's half of a session migration that outlived its first send:
// waiting migrations re-sent on a heartbeat, and a resume that landed late.
// A leaf, so users.ts (every heartbeat) does not load sessionMigrations.ts.
import { isUnstartedStage, landedStage } from "@codecast/shared/contracts/moveRehearsal";
import type { Id } from "../_generated/dataModel";
import { DAEMON_COMMAND_TTL_MS, machineHoldRow } from "@codecast/shared/contracts";
import { isOffReservation } from "../deviceRouting";
import { waitRefusal } from "./machineChange";

/** Wake one executor to run its rows of a batch (`cast migrate run`). */
export async function enqueueRunner(ctx: { db: any }, userId: Id<"users">, batchId: string, executor: string, now: number): Promise<string> {
  const id = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "migrate_sessions" as const,
    args: JSON.stringify({ batch_id: batchId }),
    created_at: now,
    target_device_id: executor,
  });
  return id.toString();
}

/** The machines a row needs: the one its session is on, its destination, and the one that runs the transfer. The last is
 *  one of the other two, except for a session no machine owned, which a laptop sends from its own copy. */
export const machinesOf = (row: any, conv: any): Array<string | undefined> => [conv?.owner_device_id ?? row.from_device_id, row.to_device_id, row.executor_device_id];

/** Why a row must stay queued for now: a machine it moves between is switched off. Null when it may run. */
export function offMachineRefusal(row: any, conv: any, devices: ReadonlyArray<any>): string | null {
  const between = machinesOf(row, conv);
  return waitRefusal(devices.filter((d) => between.includes(d.device_id)).map((d) => machineHoldRow(d, devices)).find(isOffReservation));
}

/** The conversation machinesOf reads; a move to the cloud names both machines on the row. */
export const sourceOf = async (ctx: { db: any }, row: any) => row.direction === "to_cloud" ? null : await ctx.db.get(row.conversation_id);

/** Why each of the user's queued rows may not run now, asked row by row (offMachineRefusal). The machines are read for the
 *  first queued row, so a list of settled moves does not follow every heartbeat. */
export function offMachineWaits(ctx: { db: any }, userId: Id<"users">): (row: any) => Promise<string | null> {
  let read: Promise<any[]> | undefined;
  return async (row) => {
    if (row.status !== "queued") return null;
    const devices = await (read ??= ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect() as Promise<any[]>);
    return devices.some(isOffReservation) ? offMachineRefusal(row, await sourceOf(ctx, row), devices) : null;
  };
}

/**
 * The rows of a batch its runner on `deviceId` is handed. One that waits for a
 * switched off machine is left out: every runner, older ones too, takes the
 * rows it is given and leaves the rest of the batch alone.
 */
export async function runnerRowsOf(ctx: { db: any }, userId: Id<"users">, batchId: string, deviceId: string): Promise<any[]> {
  const waits = offMachineWaits(ctx, userId);
  const rows: any[] = [];
  for (const row of await batchRowsOf(ctx, batchId)) {
    if (row.executor_device_id === deviceId && !(await waits(row))) rows.push(row);
  }
  return rows.sort((a, b) => a.position - b.position);
}

/** The runner commands still on their way to a machine, by batch id. */
export async function runnersOnTheirWay(ctx: { db: any }, userId: Id<"users">, now: number): Promise<(deviceId: string, batchId: string) => boolean> {
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  const sent = new Set(pending
    .filter((c: any) => c.command === "migrate_sessions" && now - (c.created_at ?? c._creationTime) < DAEMON_COMMAND_TTL_MS)
    .map((c: any) => { try { return `${c.target_device_id} ${JSON.parse(c.args).batch_id}`; } catch { return null; } }));
  return (deviceId, batchId) => sent.has(`${deviceId} ${batchId}`);
}

export const recentBatches = async (ctx: { db: any }, userId: Id<"users">, now: number): Promise<any[]> => await ctx.db
  .query("migration_batches")
  .withIndex("by_user_created", (q: any) => q.eq("user_id", userId).gte("created_at", now - WAITING_MIGRATION_LOOKBACK_MS))
  .collect();

/** How far back a machine coming online looks for rows still waiting for it. */
export const WAITING_MIGRATION_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A machine's offline→online transition (users.heartbeat): its queued rows
 * whose runner command expired while it was away get a fresh one. Rows are
 * planned onto an offline executor on purpose (planMigration `waits_for`), so
 * this is what makes them run, however long the machine was gone.
 */
export async function reissueWaitingMigrations(ctx: { db: any }, userId: Id<"users">, deviceId: string, now = Date.now()): Promise<string[]> {
  const onItsWay = await runnersOnTheirWay(ctx, userId, now);
  const waits = offMachineWaits(ctx, userId);
  const issued: string[] = [];
  for (const batch of await recentBatches(ctx, userId, now)) {
    if (batch.cancelled_at || !batch.executor_device_ids?.includes(deviceId) || onItsWay(deviceId, batch.batch_id)) continue;
    for (const row of await batchRowsOf(ctx, batch.batch_id)) {
      if (row.status !== "queued" || row.executor_device_id !== deviceId || (await waits(row))) continue;
      issued.push(await enqueueRunner(ctx, userId, batch.batch_id, deviceId, now));
      break;
    }
  }
  return issued;
}

/** One of the user's batches by its public id; null when it is not theirs. */
export async function loadBatch(ctx: { db: any }, userId: Id<"users">, batchId: string): Promise<any | null> {
  const batch = await ctx.db
    .query("migration_batches")
    .withIndex("by_batch_id", (q: any) => q.eq("batch_id", batchId))
    .first();
  if (!batch || batch.user_id.toString() !== userId.toString()) return null;
  return batch;
}

export async function batchRowsOf(ctx: { db: any }, batchId: string): Promise<any[]> {
  return await ctx.db
    .query("session_migrations")
    .withIndex("by_batch", (q: any) => q.eq("batch_id", batchId))
    .collect();
}

const refusedThere = (error: string) => `moved, but the resume there failed: ${error}`;

type Landing = { ok: boolean; error?: string; stage?: string };

/**
 * What a runner's "it landed" is worth when the destination's resume has not
 * succeeded. A refusal that came after the runner's last look fails any move.
 * Where the turn is never cut, a move to a cloud host, or one that frees a machine, then failed:
 * nothing may count it as running there. A Run here has landed all the same,
 * and its stage says it is not started. A failed row says so too while the
 * destination still works on a resume it took: a restart would cut that start.
 */
export async function confirmedLanding(ctx: { db: any }, batch: any, row: any, said: Landing): Promise<Landing> {
  const resume = row.resume_command_id ? await ctx.db.get(row.resume_command_id) : null;
  const starting = !!resume?.claimed_at && (!resume.executed_at || resume.error === "expired_ttl") ? landedStage("the destination", true) : undefined;
  if (!said.ok) return { ...said, stage: starting };
  if (resume?.error && resume.error !== "expired_ttl") return { ok: false, error: refusedThere(resume.error) };
  if (batch?.interrupt_on_timeout !== false || (resume?.executed_at && !resume.error)) return said;
  if (batch.resource_offload || row.direction === "to_cloud") {
    return { ok: false, error: "The session moved, but destination continuation was not confirmed. Open it on the destination before retrying.", stage: starting };
  }
  return { ok: true, stage: isUnstartedStage(said.stage) ? said.stage : landedStage("the destination", !!resume?.claimed_at) };
}

/**
 * The destination's resume reported after the runner stopped waiting for it
 * (a loaded machine can take longer than RESUME_CONFIRM_TIMEOUT_MS): the move
 * landed, so its row says done rather than the "not confirmed" failure, and a done row
 * stops saying the session is not started. A late refusal fails such a row.
 */
export async function settleLateResume(ctx: { db: any }, command: { _id: any; user_id: any; args?: string }, now = Date.now(), error?: string) {
  let conversationId: string | undefined;
  try { conversationId = JSON.parse(command.args ?? "{}").conversation_id; } catch { return; }
  if (!conversationId) return;
  const rows = await ctx.db
    .query("session_migrations")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
  for (const row of rows) {
    if (row.resume_command_id?.toString() !== command._id.toString() || (row.status === "done" && !isUnstartedStage(row.stage))) continue;
    if (row.user_id.toString() !== command.user_id.toString()) continue;
    if (error) {
      // A row still in flight learns of it as its runner confirms (confirmedLanding).
      if (row.status === "done" || (row.status === "failed" && isUnstartedStage(row.stage))) await ctx.db.patch(row._id, { status: "failed" as const, stage: undefined, error: refusedThere(error), finished_at: now, updated_at: now });
      continue;
    }
    await ctx.db.patch(row._id, { status: "done" as const, stage: "running on the destination", error: undefined, finished_at: now, updated_at: now });
  }
}
