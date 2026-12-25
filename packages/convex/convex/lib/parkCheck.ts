// The settle check of a parked session (dormant, waiting or hibernated). A
// park whose wake never lands changes no status, so nothing else would look at
// it again. A leaf, so the status path does not load the classifier.
import { DORMANT_CLAIM_TTL_MS } from "@codecast/shared/contracts";
import { getSystemConfig } from "./systemConfigRead";
import type { QueryCtx } from "../functions";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

/** A single switch for scheduling, reading a parked session and sending.
 * No valid scope means nobody. The return value lists machines to skip. */
export async function recoveryFor(ctx: Pick<QueryCtx, "db">, userId: Id<"users">): Promise<string[] | null> {
  const raw = await getSystemConfig(ctx, "quiet_turn_recovery");
  if (!raw) return null;
  try {
    const { enabled, userIds, excludedDeviceIds } = JSON.parse(raw);
    if (enabled !== true || !Array.isArray(excludedDeviceIds) ||
        !excludedDeviceIds.every(id => typeof id === "string" && id.trim() === id && id.length > 0)) return null;
    if (userIds !== "all" && (!Array.isArray(userIds) || !userIds.includes(userId) ||
        !userIds.every(id => typeof id === "string" && ctx.db.normalizeId("users", id)))) return null;
    return excludedDeviceIds;
  } catch {
    return null;
  }
}

export const quietTurnClientId = (personTurn: number) => `quiet-turn:${personTurn}`;

export const isParkedStatus = (status: string | null | undefined): boolean =>
  status === "dormant" || status === "waiting" || status === "hibernated";

/** Check a park once a bare claim on it would have expired. That counts from the row's last activity, which can land
 *  after the status did; one a wake still holds past that is looked at again a full claim later. A new status
 *  supersedes the check (settleCheckRefusal), so a session has one at a time. */
export async function scheduleParkCheck(ctx: any, conversationId: Id<"conversations">, status: string, statusTs: number): Promise<void> {
  if (!isParkedStatus(status)) return;
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conv || !(await recoveryFor(ctx, conv.user_id))) return;
  const left = conv.updated_at + DORMANT_CLAIM_TTL_MS + 1000 - Date.now();
  await ctx.scheduler.runAfter(left > 0 ? left : DORMANT_CLAIM_TTL_MS, internal.idleSummary.classifySettle, {
    conversation_id: conversationId,
    status_ts: statusTs,
  });
}
