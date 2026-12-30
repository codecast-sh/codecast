// conversations.pin_reopened_at: the machine's turn a subagent took after its done pin, while that turn runs. The
// inbox reads it to tell a helper back at work from a finished one (shared finishedChild), since the live status is
// on another table. The pin and a turn are timed by two clocks, so they are never compared here: a turn stamps when
// it lands, and the agent settling, or pinning again (performSetThreadState), clears it.
import { ACTIVE_AGENT_STATUSES, MID_TURN_AGENT_STATUSES } from "@codecast/shared/contracts";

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
