// One recovery pass answers for every check that was already due when it
// started. A fleet that parks together books a check per session, and when the
// scheduler runs behind they come due together: each read hundreds of rows the
// heartbeats and message syncs keep rewriting, so most lost their commit,
// retried, and held the scheduler's slots. One such burst put every scheduled
// job 11 minutes behind (2026-12-21). The mark is a row of its own, read before
// anything else, so a covered check commits on one small read. Only passes
// write it, never the message or heartbeat paths, whose writes would contend.
import type { Doc, Id } from "../_generated/dataModel";

/** How long after a check came due a pass must start to answer for it: long
 *  enough that the write which booked the check has committed. */
export const PASS_COVER_MARGIN_MS = 5_000;

/**
 * Claims the pass for one machine (no device_id: the person's own pass).
 * False when a pass that started after this check came due already ran. A check
 * booked for a set moment (a reset, a cooldown's end) names no `dueAt` and
 * always runs.
 */
export async function claimRecoveryPass(
  ctx: { db: any },
  args: { user_id: Id<"users">; device_id?: string; due_at?: number },
  now: number,
): Promise<boolean> {
  const mark: Doc<"recovery_passes"> | null = await ctx.db
    .query("recovery_passes")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", args.user_id).eq("device_id", args.device_id))
    .first();
  if (mark && args.due_at !== undefined && mark.started_at >= args.due_at + PASS_COVER_MARGIN_MS) return false;
  if (mark) await ctx.db.patch(mark._id, { started_at: now });
  else await ctx.db.insert("recovery_passes", { user_id: args.user_id, device_id: args.device_id, started_at: now });
  return true;
}
