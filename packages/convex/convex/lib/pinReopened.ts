// conversations.pin_reopened_at: the machine's turn a subagent took after its done pin, while that turn runs. The
// inbox reads it to tell a helper back at work from a finished one (shared finishedChild), since the live status is
// on another table. The pin and a turn are timed by two clocks, so they are never compared here: a turn stamps when
// it lands, and the agent settling, or pinning again (performSetThreadState), clears it.
import { ACTIVE_AGENT_STATUSES, finishedChild, HEARTBEAT_ALIVE_MS, MID_TURN_AGENT_STATUSES } from "@codecast/shared/contracts";

// What the daemon reports for a session in a turn, coming up, or parked on something that will wake it.
export const AT_WORK_STATUSES: ReadonlySet<string> = new Set([...ACTIVE_AGENT_STATUSES, ...MID_TURN_AGENT_STATUSES, "waiting", "dormant"]);

/** The stamp for a turn that lands (messages). One whose settle was already reported is over, and one with no
 *  process is an old transcript. */
export async function pinReopenedPatch(ctx: { db: any }, conv: any, turnAt: number | null): Promise<{ pin_reopened_at?: number }> {
  if (turnAt == null || !conv.is_subagent || conv.thread_state_status !== "done" || turnAt <= (conv.last_turn_at ?? 0)) return {};
  const live = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  if (!live) return {};
  const settled = live.agent_status && !AT_WORK_STATUSES.has(live.agent_status) && (live.agent_status_write_at ?? live.agent_status_updated_at ?? 0) >= turnAt;
  return settled ? {} : { pin_reopened_at: turnAt };
}

/** The agent reports a status: a settle ends the turn it follows. */
export async function settlePinReopened(ctx: { db: any }, conversationId: any, agentStatus: string, statusTs: number): Promise<void> {
  if (AT_WORK_STATUSES.has(agentStatus)) return;
  const conv = await ctx.db.get(conversationId);
  if (conv?.pin_reopened_at != null && conv.pin_reopened_at <= statusTs) await ctx.db.patch(conv._id, { pin_reopened_at: undefined });
}

// The child's daemon row while its agent process is alive (a fresh heartbeat), else null.
export async function liveProcess(ctx: { db: any }, child: any, now: number): Promise<any | null> {
  const managed = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", child._id)).first();
  return managed?.last_heartbeat && now - managed.last_heartbeat < HEARTBEAT_ALIVE_MS ? managed : null;
}

// A child whose turn opened after its done pin and is not known to have ended: at work, or no status reported yet.
// Turns stamp this as they land (pinReopenedPatch); a child from before the stamp is read here.
export function reopened(child: any, live: any): boolean {
  return child.pin_reopened_at != null || ((child.last_turn_at ?? 0) > (child.thread_state_at ?? 0) && (!live.agent_status || AT_WORK_STATUSES.has(live.agent_status)));
}

// A live child whose turn is over by its own word: not at work, and finished as the inbox reads it once released.
export function declaredOver(child: any, live: any, releasedAt: number): boolean {
  if (AT_WORK_STATUSES.has(live.agent_status ?? "") || reopened(child, live)) return false;
  return finishedChild({ ...child, parent_released_at: child.parent_released_at ?? releasedAt });
}
