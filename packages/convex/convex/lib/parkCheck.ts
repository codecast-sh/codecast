// The settle check of a parked session (dormant, waiting or hibernated). A
// park whose wake never lands changes no status, so nothing else would look at
// it again. A leaf, so the status path does not load the classifier.
import { v } from "convex/values";
import { DORMANT_CLAIM_TTL_MS, isSettleVerdictCurrent } from "@codecast/shared/contracts";
import type { QueryCtx } from "../functions";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

/** The status change a live settle check reads for, and the idle push it competes with. */
export const liveCheckArgs = { status_ts: v.optional(v.number()), idle_push_id: v.optional(v.id("_scheduled_functions")) };
export type LiveCheck = { status_ts?: number; idle_push_id?: Id<"_scheduled_functions"> };

/** The person's setting (users.auto_continue_stalled), read before scheduling a check, reading a parked session and sending. */
export const autoContinues = async (ctx: Pick<QueryCtx, "db">, userId: Id<"users">): Promise<boolean> =>
  (await ctx.db.get(userId))?.auto_continue_stalled === true;

/** The setting's one writer (the store's setAutoContinueStalled rides it). Off is absent. */
export async function setAutoContinueStalledFor(ctx: { db: any }, userId: Id<"users">, on: boolean): Promise<void> {
  await ctx.db.patch(userId, { auto_continue_stalled: on || undefined });
}

export const isParkedStatus = (status: string | null | undefined): boolean =>
  status === "dormant" || status === "waiting" || status === "hibernated";

/** With the setting on, a parked session is looked at again once its wake is lost, even under a verdict that predates the
 *  loss. One not read since it parked gets its ordinary check first; a hibernated one has no other. */
export const parkRechecked = async (ctx: Pick<QueryCtx, "db">, conv: Doc<"conversations">, status: string | undefined): Promise<boolean> =>
  isParkedStatus(status) && (status === "hibernated" || isSettleVerdictCurrent(conv)) && (await autoContinues(ctx, conv.user_id));

/** Check a park once a bare claim on it would have expired. That counts from the row's last activity, which can land
 *  after the status did; one a wake still holds past that is looked at again a full claim later. A new status
 *  supersedes the check (settleCheckRefusal), so a session has one at a time. */
export async function scheduleParkCheck(ctx: any, conversationId: Id<"conversations">, status: string, statusTs: number): Promise<void> {
  if (!isParkedStatus(status)) return;
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conv || !(await autoContinues(ctx, conv.user_id))) return;
  const left = conv.updated_at + DORMANT_CLAIM_TTL_MS + 1000 - Date.now();
  await ctx.scheduler.runAfter(left > 0 ? left : DORMANT_CLAIM_TTL_MS, internal.idleSummary.classifySettle, {
    conversation_id: conversationId,
    status_ts: statusTs,
  });
}
