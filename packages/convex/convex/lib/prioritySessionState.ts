// A mapped session's state as a priority reads it: off its conversation for
// the lists (linkedSessionState), and with its running process for the work
// path (pathSessionState), which must tell a working session from an idle one.

import type { Doc } from "../_generated/dataModel";
import { rowPinPredatesTurn } from "@codecast/shared/contracts/inboxPlacement";
import { ACTIVE_AGENT_STATUSES, HEARTBEAT_ALIVE_MS, isSettleVerdictCurrent, trustedAgentStatus } from "@codecast/shared/contracts";
import type { PrioritySessionState } from "@codecast/shared/contracts/priorities";

/**
 * A session's state read off its conversation alone, conservatively: a client
 * holding its inbox row lays the inbox's live verdict over this. Without
 * liveness nothing can say "working", and a settled row with no verdict is
 * idle here, never "needs you" (only an explicit ask or failure is).
 */
export function linkedSessionState(c: Doc<"conversations">, now: number): PrioritySessionState {
  if (c.inbox_killed_at || c.inbox_dismissed_at) return "killed";
  const pin = rowPinPredatesTurn(c as any) ? undefined : c.thread_state_status;
  if (pin === "blocked" || c.pending_api_error || c.session_error) return "needs_you";
  if (pin === "dormant" || (c.inbox_snoozed_until ?? 0) > now || c.parked_wake_kind || c.armed_trigger_kind) return "dormant";
  // A settle verdict holds only while no activity followed it (a session settled done that started working again is live).
  if (pin === "done" || (c.settle_verdict === "done" && isSettleVerdictCurrent(c))) return "done";
  return "idle";
}

/**
 * A session's state for the work path (shared workPath): its conversation's,
 * and where that says idle, its running process's (managed_sessions, its
 * status trusted as the inbox trusts it): mid-turn is working, a permission
 * prompt needs you, held background work is dormant.
 */
export async function pathSessionState(ctx: { db: any }, c: Doc<"conversations">, now: number): Promise<PrioritySessionState> {
  const state = linkedSessionState(c, now);
  if (state !== "idle") return state;
  const m: Doc<"managed_sessions"> | null = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", c._id)).first();
  if (!m) return "idle";
  const status = trustedAgentStatus(m.agent_status, m.agent_status_updated_at, now, now - m.last_heartbeat < HEARTBEAT_ALIVE_MS);
  if (status === "permission_blocked") return "needs_you";
  if (status === "waiting") return "dormant";
  return status && ACTIVE_AGENT_STATUSES.has(status) ? "working" : "idle";
}
