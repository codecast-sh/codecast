// A mapped session's state as a priority reads it: off its conversation for
// the lists (listedSessionState), and with its running process for the work
// path (pathSessionState), which must tell a working session from an idle one.

import type { Doc } from "../_generated/dataModel";
import { rowPinStale } from "@codecast/shared/contracts/inboxPlacement";
import { ACTIVE_AGENT_STATUSES, HEARTBEAT_ALIVE_MS, isClosedHidden, isFireAndForgetHidden, isSettleVerdictCurrent, trustedAgentStatus } from "@codecast/shared/contracts";
import type { PrioritySessionState } from "@codecast/shared/contracts/priorities";

/**
 * A session's state read off its conversation alone, conservatively: a client
 * holding its inbox row lays the inbox's live verdict over this. Without
 * liveness nothing can say "working", and a settled row with no verdict is
 * idle here, never "needs you" (only an explicit ask or failure is).
 */
export function linkedSessionState(c: Doc<"conversations">, now: number): PrioritySessionState {
  if (c.inbox_killed_at || c.inbox_dismissed_at) return "killed";
  const pin = rowPinStale(c as any) ? undefined : c.thread_state_status;
  if (pin === "blocked" || c.pending_api_error || c.session_error) return "needs_you";
  // The row stores "none" when nothing wakes it.
  const woken = (c.parked_wake_kind ?? "none") !== "none" || (c.armed_trigger_kind ?? "none") !== "none";
  if (pin === "dormant" || (c.inbox_snoozed_until ?? 0) > now || woken) return "dormant";
  return settledDone(c) ? "done" : "idle";
}

/**
 * A session's state as a priority lists it: one the person closed stays closed
 * while a machine wake runs it out of sight (shared isClosedHidden), until
 * something brings it back. The work path reads linkedSessionState instead, so
 * that run still counts as in flight. A fire-and-forget session is born with
 * the same hide and nobody closed it, so it keeps its own state.
 */
export function listedSessionState(c: Doc<"conversations">, now: number): PrioritySessionState {
  return isClosedHidden(c) && !isFireAndForgetHidden(c) ? "killed" : linkedSessionState(c, now);
}

/**
 * The session's own last word was done: a current done pin, or a settle
 * verdict of done that no activity followed (a session settled done that
 * started working again is live). Closing keeps both, so a closed session
 * still says whether its work was done when it closed.
 */
export function settledDone(c: Doc<"conversations">): boolean {
  return (!rowPinStale(c as any) && c.thread_state_status === "done") || (c.settle_verdict === "done" && isSettleVerdictCurrent(c));
}

/** A session quiet this long holds no work in flight, whatever stale flag it still carries (an old error, a recurring trigger, a snooze). */
export const PATH_STALE_MS = 14 * 86_400_000;

/**
 * A session's state for the work path (shared workPath), and when it got
 * there. Killed and a current done pin come first (a done session with a
 * trigger armed is done); one quiet past PATH_STALE_MS is idle; else its
 * conversation's state, and where that says idle, its running process's
 * (managed_sessions, its status trusted as the inbox trusts it, against the
 * conversation's last activity, so a long turn stays working): mid-turn is
 * working, a permission prompt needs you, held background work is dormant.
 */
export async function pathSessionState(ctx: { db: any }, c: Doc<"conversations">, now: number): Promise<{ state: PrioritySessionState; at: number }> {
  const at = c.updated_at ?? c._creationTime;
  const killedAt = c.inbox_killed_at ?? c.inbox_dismissed_at;
  if (killedAt) return { state: "killed", at: killedAt };
  if (!rowPinStale(c as any) && c.thread_state_status === "done") return { state: "done", at: c.thread_state_at ?? at };
  if (c.settle_verdict === "done" && isSettleVerdictCurrent(c)) return { state: "done", at: c.settle_verdict_at ?? at };
  if (now - at > PATH_STALE_MS) return { state: "idle", at };
  const state = await liveState(ctx, c, now);
  // Settled done by its verdict: it finished when the verdict was given, not at its last patch.
  return { state, at: state === "done" ? (c.settle_verdict_at ?? at) : at };
}

async function liveState(ctx: { db: any }, c: Doc<"conversations">, now: number): Promise<PrioritySessionState> {
  const state = linkedSessionState(c, now);
  if (state !== "idle") return state;
  const m: Doc<"managed_sessions"> | null = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", c._id)).first();
  if (!m) return "idle";
  const status = trustedAgentStatus(m.agent_status, Math.max(m.agent_status_updated_at ?? 0, c.updated_at ?? 0), now, now - m.last_heartbeat < HEARTBEAT_ALIVE_MS);
  if (status === "permission_blocked") return "needs_you";
  if (status === "waiting") return "dormant";
  return status && ACTIVE_AGENT_STATUSES.has(status) ? "working" : "idle";
}
