import { quietTurnClientId } from "./parkCheck";
import { getSystemConfig } from "./systemConfigRead";
import { isDeviceOnline } from "../ccAccountsShared";
import { formatScheduledTask, isReservedDevice } from "@codecast/shared/contracts";
import { rowVerifiedWake } from "@codecast/shared/contracts/inboxPlacement";
import { userRestOf } from "../inboxFilters";
import { deriveConversationVerdict } from "./conversationVerdict";
import { enqueuePendingMessage } from "../pendingMessages";
import { notPriorityCard } from "./priorityCardAccess";
import type { MutationCtx } from "../functions";
import type { Doc } from "../_generated/dataModel";

// The switch and its exclusions are one atomic setting. Only an explicit
// enable with a valid list of device IDs permits a send.
async function canResumeHere(ctx: MutationCtx, conv: Doc<"conversations">, now: number): Promise<boolean> {
  const owner = conv.owner_device_id;
  if (!owner) return false;
  const raw = await getSystemConfig(ctx, "quiet_turn_recovery");
  if (!raw) return false;
  try {
    const config = JSON.parse(raw);
    const excluded = config?.excludedDeviceIds;
    if (config?.enabled !== true || !Array.isArray(excluded) ||
        !excluded.every(id => typeof id === "string" && id.trim() === id && id.length > 0) ||
        excluded.includes(owner)) return false;
  } catch {
    return false;
  }
  const device = await ctx.db.query("devices")
    .withIndex("by_user_device", q => q.eq("user_id", conv.user_id).eq("device_id", owner)).unique();
  return !!device && isDeviceOnline(device, now) && !isReservedDevice(device);
}

export const quietTurnMessage = formatScheduledTask({
  title: "Continue outstanding work",
  body: "Check what remains of the original request before acting. If it is complete, pin done and leave it there. If told to wait or stop, keep waiting and pin whose word you need. Otherwise continue only unfinished work within the request, checking existing operations before repeating any action. If waiting on a job, arrange a wake and pin what will resume the work. If a person is required, pin the exact question and what their answer unlocks.",
});

export type Recovery = "unavailable" | "held" | "continued";

// Re-read delivery and consent in the same transaction as enqueue. A model
// reply may arrive after a person or a real wake has resumed the session.
// An unavailable machine or disabled recovery keeps the original inbox behavior.
export async function recoverQuietTurn(ctx: MutationCtx, conv: Doc<"conversations">, statusTs: number, read: "stalled" | "machine_wait"): Promise<Recovery> {
  const now = Date.now();
  if (!await canResumeHere(ctx, conv, now)) return "unavailable";
  if (conv.quiet_turn_stopped || !conv.last_person_turn_at || conv.quiet_turn_continued_at === conv.last_person_turn_at || conv.pending_api_error || conv.is_subagent || conv.is_workflow_sub ||
      conv.inbox_stashed_at || conv.inbox_dismissed_at || conv.inbox_snoozed_until ||
      conv.inbox_killed_at || conv.thread_state_status === "blocked" || userRestOf(conv) ||
      conv.start_queue_key != null || conv.has_pending_messages || conv.ended_at) return "held";

  const session = await ctx.db.query("managed_sessions")
    .withIndex("by_conversation_id", q => q.eq("conversation_id", conv._id)).first();
  if (!session || session.agent_status_updated_at !== statusTs || session.user_id !== conv.user_id || session.agent_status_boundary ||
      !["idle", "done", "dormant", "waiting", "hibernated"].includes(session.agent_status ?? "")) return "held";
  if (rowVerifiedWake({ ...conv, open_tasks: session.open_tasks, open_tasks_at: session.open_tasks_at,
    last_heartbeat: session.last_heartbeat }, now)) return "held";
  // Placed as the reading leaves it: unfinished work refutes a done claim, and a machine wait does not.
  const settle_verdict = read === "stalled" ? "needs_input" as const : read;
  const verdict = await deriveConversationVerdict(ctx, { ...conv, settle_verdict, settle_verdict_at: now }, session, now);
  if (verdict.state !== "needs_input" || verdict.activity.isUnresponsive || verdict.awaitingInput ||
      verdict.lastMsg?.tool_calls?.some((call: { name: string }) => call.name === "AskUserQuestion")) return "held";
  for (const status of ["pending", "checking"] as const) {
    if (await ctx.db.query("session_decisions").withIndex("by_conversation_status",
      q => q.eq("conversation_id", conv._id).eq("status", status)).filter(notPriorityCard).first()) return "held";
  }
  const goal = await ctx.db.query("session_goals").withIndex("by_conversation",
    q => q.eq("conversation_id", conv._id)).order("desc").first();
  if (goal && goal.status !== "cleared") return "held";

  // Once per person turn: machine messages do not advance last_person_turn_at,
  // so a session that stalls again after its continuation is its person's.
  const client_id = quietTurnClientId(conv.last_person_turn_at);
  if (await ctx.db.query("pending_messages").withIndex("by_conversation_client_id",
    q => q.eq("conversation_id", conv._id).eq("client_id", client_id)).first()) return "held";
  await enqueuePendingMessage(ctx, conv, conv.user_id, {
    origin: "scheduler",
    client_id,
    content: quietTurnMessage,
  });
  await ctx.db.patch(conv._id, { quiet_turn_continued_at: conv.last_person_turn_at });
  return "continued";
}
