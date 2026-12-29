import { mutation } from "./functions";
import { v } from "convex/values";
import { Id } from "./_generated/dataModel";
import { performReassignToDevice } from "./devices";
import { loadBatch } from "./lib/migrationReissue";
import { IN_FLIGHT_STATUSES } from "./lib/sessionMigrationPlan";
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
