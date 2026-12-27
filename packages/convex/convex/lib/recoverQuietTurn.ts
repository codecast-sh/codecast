import { formatScheduledTask } from "@codecast/shared/contracts";
import { rowVerifiedWake } from "@codecast/shared/contracts/inboxPlacement";
import { userRestOf } from "../inboxFilters";
import { deriveConversationVerdict } from "./conversationVerdict";
import { enqueuePendingMessage } from "../pendingMessages";
import type { MutationCtx } from "../functions";
import type { Doc } from "../_generated/dataModel";

// Re-read delivery and consent in the same transaction as enqueue. A model
// reply may arrive after a person or a real wake has resumed the session.
export async function recoverQuietTurn(ctx: MutationCtx, conv: Doc<"conversations">, statusTs: number) {
  const now = Date.now();
  if (!conv.last_person_turn_at || conv.pending_api_error || conv.is_subagent || conv.is_workflow_sub ||
      conv.inbox_stashed_at || conv.inbox_dismissed_at || conv.inbox_snoozed_until ||
      conv.inbox_killed_at || conv.thread_state_status === "blocked" || userRestOf(conv) ||
      conv.start_queue_key != null || conv.has_pending_messages) return false;

  const session = await ctx.db.query("managed_sessions")
    .withIndex("by_conversation_id", q => q.eq("conversation_id", conv._id)).first();
  if (!session || session.agent_status_updated_at !== statusTs || session.user_id !== conv.user_id || session.agent_status_boundary ||
      !["idle", "dormant", "waiting", "hibernated"].includes(session.agent_status ?? "")) return false;
  if (rowVerifiedWake({ ...conv, open_tasks: session.open_tasks, open_tasks_at: session.open_tasks_at,
    last_heartbeat: session.last_heartbeat }, now)) return false;
  const verdict = await deriveConversationVerdict(ctx, conv, session, now);
  if (verdict.state !== "needs_input" || verdict.activity.isUnresponsive || verdict.awaitingInput ||
      verdict.lastMsg?.tool_calls?.some((call: { name: string }) => call.name === "AskUserQuestion")) return false;
  for (const status of ["pending", "checking"] as const) {
    if (await ctx.db.query("session_decisions").withIndex("by_conversation_status",
      q => q.eq("conversation_id", conv._id).eq("status", status)).first()) return false;
  }
  const goal = await ctx.db.query("session_goals").withIndex("by_conversation",
    q => q.eq("conversation_id", conv._id)).order("desc").first();
  if (goal && goal.status !== "cleared") return false;

  // Machine messages do not advance last_person_turn_at. The queue's
  // idempotency key therefore covers duplicate classifications and re-settles.
  await enqueuePendingMessage(ctx, conv, conv.user_id, {
    origin: "scheduler",
    client_id: `quiet-turn:${conv.last_person_turn_at}`,
    content: formatScheduledTask({ title: "Continue outstanding work", body: "Check the outstanding work and continue within the original request. Check existing operations before repeating any action. If waiting, arrange a wake and pin what will resume the work. If a person is required, pin the exact question and what their answer unlocks." }),
  });
  return true;
}
