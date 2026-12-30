import { mutation } from "./functions";
import { v } from "convex/values";
import { Id } from "./_generated/dataModel";
import { performReassignToDevice } from "./devices";
import { loadBatch } from "./lib/migrationReissue";
import { HEARTBEAT_ALIVE_MS } from "./inboxFilters";
import { enqueueTargetedResume } from "./sessionLaunch";
import { ASKED_TO_START_THERE, ranSince } from "@codecast/shared/contracts/moveRehearsal";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { IN_FLIGHT_STATUSES } from "./lib/sessionMigrationPlan";
import { sourceChanged } from "./lib/migrationUnderway";
import { clearFence, getAuthenticatedUserId } from "./sessionMigrations";

/**
 * A move back from a cloud host that cannot wake (its account refuses to start
 * it, or the instance is gone): nothing runs there and its files cannot be
 * fetched, so the destination resumes the conversation the server holds, the
 * way Run on this device moves a session off a laptop gone dark. The row then
 * waits for that resume like a finished transfer (sessionMigrations.confirmSession).
 */
export async function performResumeWithoutSource(
  ctx: { db: any },
  userId: Id<"users">,
  args: { migration_id: Id<"session_migrations">; reason: string },
  now = Date.now(),
): Promise<{ ok: true; resume_command_id: string | null } | { ok: false; reason: string }> {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) return { ok: false, reason: "no such migration" };
  if (!IN_FLIGHT_STATUSES.has(row.status)) return { ok: false, reason: `row is ${row.status}` };
  if (row.direction !== "to_local") return { ok: false, reason: "only a move back from a cloud host can go on without it" };
  const changed = sourceChanged(row, await ctx.db.get(row.conversation_id));
  if (changed) return { ok: false, reason: changed };
  // Nothing was stopped yet, so Cancel still holds, however late it came while the host was being woken.
  if ((await loadBatch(ctx, userId, row.batch_id))?.cancelled_at) return { ok: false, reason: "This move was cancelled before the session moved" };
  await clearFence(ctx, row);
  let moved: Awaited<ReturnType<typeof performReassignToDevice>>;
  try {
    moved = await performReassignToDevice(ctx, userId, { conversation_id: row.conversation_id, device_id: row.to_device_id, allow_cross_user: false });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  await ctx.db.patch(row._id, {
    status: "resuming" as const,
    stage: "resuming on the destination from the synced conversation",
    verification: `${args.reason.slice(0, 500)}; resumed from the synced conversation, files on the host were not brought`,
    resume_command_id: moved.command_id ?? undefined,
    handed_off: true,
    updated_at: now,
  });
  return { ok: true, resume_command_id: moved.command_id ?? null };
}

export const resumeWithoutSource = mutation({
  args: { api_token: v.optional(v.string()), migration_id: v.id("session_migrations"), reason: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performResumeWithoutSource(ctx, userId, args);
  },
});

/**
 * "Start there": the destination was handed the session and did not start it.
 * Asks that machine once more with a plain resume, which leaves a session that
 * is already running alone (a Restart would stop it first). Holds only while
 * the handoff that failed is still the session's last move and the destination
 * still owns it. The answer settles the row (settleLateResume).
 */
export async function performStartThere(
  ctx: { db: any },
  userId: Id<"users">,
  args: { migration_id: Id<"session_migrations">; attempt: number },
  now = Date.now(),
): Promise<{ ok: true }> {
  const row = await ctx.db.get(args.migration_id);
  if (!row || row.user_id.toString() !== userId.toString()) throw new Error("no such migration");
  // Started since, or asked already: nothing left to ask.
  if (row.attempt === args.attempt && row.handed_off && row.status === "done") return { ok: true };
  if (row.attempt !== args.attempt || !row.handed_off || row.status !== "failed") throw new Error("this move is no longer waiting to be started");
  const settledAt = row.finished_at ?? row.updated_at;
  if (row.stage === ASKED_TO_START_THERE && now - settledAt < DAEMON_COMMAND_TTL_MS) return { ok: true };
  const conv = await ctx.db.get(row.conversation_id);
  const moves = await ctx.db.query("session_migrations").withIndex("by_conversation", (q: any) => q.eq("conversation_id", row.conversation_id)).collect();
  if (!conv || conv.migration || conv.owner_device_id !== row.to_device_id || moves.some((m: any) => m.created_at > row.created_at)) {
    throw new Error("the session has moved since");
  }
  const agents = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", row.conversation_id)).collect();
  if (agents.some((s: any) => s.last_heartbeat > now - HEARTBEAT_ALIVE_MS && ranSince(s, settledAt))) {
    await ctx.db.patch(row._id, { status: "done" as const, stage: "running on the destination", error: undefined, finished_at: now, updated_at: now });
    return { ok: true };
  }
  const command = await enqueueTargetedResume(ctx, userId, conv, row.to_device_id, conv.project_path);
  // Still failed: an offload counts only once the session runs.
  await ctx.db.patch(row._id, { stage: ASKED_TO_START_THERE, error: undefined, resume_command_id: command as Id<"daemon_commands">, finished_at: now, updated_at: now });
  return { ok: true };
}

export const startThere = mutation({
  args: { api_token: v.optional(v.string()), migration_id: v.id("session_migrations"), attempt: v.number() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    return performStartThere(ctx, userId, args);
  },
});
