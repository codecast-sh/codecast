// The settle check of a parked session (dormant, waiting or hibernated). A
// park whose wake never lands changes no status, so nothing else would look at
// it again. A leaf, so the status path does not load the classifier.
import { DORMANT_CLAIM_TTL_MS } from "@codecast/shared/contracts";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

export const quietTurnClientId = (personTurn: number) => `quiet-turn:${personTurn}`;

export const isParkedStatus = (status: string | null | undefined): boolean =>
  status === "dormant" || status === "waiting" || status === "hibernated";

/** Check a park once a bare claim on it would have expired. That counts from the row's last activity, which can land
 *  after the status did; one a wake still holds past that is looked at again a full claim later. A new status
 *  supersedes the check (settleCheckRefusal), so a session has one at a time. */
export async function scheduleParkCheck(ctx: any, conversationId: Id<"conversations">, status: string, statusTs: number): Promise<void> {
  if (!isParkedStatus(status)) return;
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conv) return;
  const left = conv.updated_at + DORMANT_CLAIM_TTL_MS + 1000 - Date.now();
  await ctx.scheduler.runAfter(left > 0 ? left : DORMANT_CLAIM_TTL_MS, internal.idleSummary.classifySettle, {
    conversation_id: conversationId,
    status_ts: statusTs,
  });
}
