// The daemon's half of a session migration that outlived its first send:
// waiting migrations re-sent on a heartbeat, and a resume that landed late.
// A leaf, so users.ts (every heartbeat) does not load sessionMigrations.ts.
import { RESUME_STILL_QUEUED } from "@codecast/shared/contracts/moveRehearsal";
import type { Id } from "../_generated/dataModel";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";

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

/** How far back a machine coming online looks for rows still waiting for it. */
export const WAITING_MIGRATION_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A machine's offline→online transition (users.heartbeat): its queued rows
 * whose runner command expired while it was away get a fresh one. Rows are
 * planned onto an offline executor on purpose (planMigration `waits_for`), so
 * this is what makes them run, however long the machine was gone.
 */
export async function reissueWaitingMigrations(ctx: { db: any }, userId: Id<"users">, deviceId: string, now = Date.now()): Promise<string[]> {
  const batches = await ctx.db
    .query("migration_batches")
    .withIndex("by_user_created", (q: any) => q.eq("user_id", userId).gte("created_at", now - WAITING_MIGRATION_LOOKBACK_MS))
    .collect();
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .collect();
  const queuedFor = new Set(pending
    .filter((c: any) => c.command === "migrate_sessions" && c.target_device_id === deviceId && now - (c.created_at ?? c._creationTime) < DAEMON_COMMAND_TTL_MS)
    .map((c: any) => { try { return JSON.parse(c.args).batch_id; } catch { return null; } }));
  const issued: string[] = [];
  for (const batch of batches) {
    if (batch.cancelled_at || !batch.executor_device_ids?.includes(deviceId) || queuedFor.has(batch.batch_id)) continue;
    const rows = await batchRowsOf(ctx, batch.batch_id);
    if (!rows.some((r: any) => r.status === "queued" && r.executor_device_id === deviceId)) continue;
    issued.push(await enqueueRunner(ctx, userId, batch.batch_id, deviceId, now));
  }
  return issued;
}

export async function batchRowsOf(ctx: { db: any }, batchId: string): Promise<any[]> {
  return await ctx.db
    .query("session_migrations")
    .withIndex("by_batch", (q: any) => q.eq("batch_id", batchId))
    .collect();
}

/**
 * The destination's resume reported after the runner stopped waiting for it
 * (a loaded machine can take longer than RESUME_CONFIRM_TIMEOUT_MS): the move
 * landed, so its row says done rather than the "not confirmed" failure, and a done row
 * stops saying the resume is still queued.
 */
export async function settleLateResume(ctx: { db: any }, command: { _id: any; user_id: any; args?: string }, now = Date.now()) {
  let conversationId: string | undefined;
  try { conversationId = JSON.parse(command.args ?? "{}").conversation_id; } catch { return; }
  if (!conversationId) return;
  const rows = await ctx.db
    .query("session_migrations")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId))
    .collect();
  for (const row of rows) {
    if (row.resume_command_id?.toString() !== command._id.toString() || (row.status === "done" && !row.stage?.endsWith(RESUME_STILL_QUEUED))) continue;
    if (row.user_id.toString() !== command.user_id.toString()) continue;
    await ctx.db.patch(row._id, { status: "done" as const, stage: "running on the destination", error: undefined, finished_at: now, updated_at: now });
  }
}
