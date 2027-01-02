import { recoveryFor, type LiveCheck } from "./parkCheck";
import { isDeviceOnline } from "../ccAccountsShared";
import { isReservedDevice, stripPastedContent } from "@codecast/shared/contracts";
import { rowVerifiedWake } from "@codecast/shared/contracts/inboxPlacement";
import { userRestOf } from "../inboxFilters";
import { deriveConversationVerdict } from "./conversationVerdict";
import { enqueuePendingMessage } from "../pendingMessages";
import { RESUME_TEXT } from "../pendingMessageWrites";
import { quietTurnClientId } from "./cancelMessages";
import { notPriorityCard } from "./priorityCardAccess";
import type { MutationCtx } from "../functions";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

// The switch and its exclusions are one atomic setting. Only an explicit
// enable with a valid list of device IDs permits a send.
async function canResumeHere(ctx: MutationCtx, conv: Doc<"conversations">, now: number): Promise<boolean> {
  const owner = conv.owner_device_id;
  if (!owner) return false;
  const excluded = await recoveryFor(ctx, conv.user_id);
  if (!excluded || excluded.includes(owner)) return false;
  const device = await ctx.db.query("devices")
    .withIndex("by_user_device", q => q.eq("user_id", conv.user_id).eq("device_id", owner)).unique();
  return !!device && isDeviceOnline(device, now) && !isReservedDevice(device);
}

// Re-read delivery and consent in the same transaction as enqueue. A model
// reply may arrive after a person or a real wake has resumed the session.
// Anything else keeps the original inbox behavior.
export async function recoverQuietTurn(ctx: MutationCtx, conv: Doc<"conversations">, statusTs: number, read: "stalled" | "machine_wait"): Promise<boolean> {
  const now = Date.now();
  if (!await canResumeHere(ctx, conv, now)) return false;
  if (conv.quiet_turn_stopped_at || !conv.last_person_turn_at || conv.quiet_turn_continued_at === conv.last_person_turn_at || conv.pending_api_error || conv.is_subagent || conv.is_workflow_sub ||
      conv.inbox_stashed_at || conv.inbox_dismissed_at || conv.inbox_snoozed_until ||
      conv.inbox_killed_at || conv.thread_state_status === "blocked" || userRestOf(conv) ||
      conv.start_queue_key != null || conv.has_pending_messages || conv.ended_at) return false;

  const session = await ctx.db.query("managed_sessions")
    .withIndex("by_conversation_id", q => q.eq("conversation_id", conv._id)).first();
  if (!session || session.agent_status_updated_at !== statusTs || session.user_id !== conv.user_id || session.agent_status_boundary ||
      !["idle", "done", "dormant", "waiting", "hibernated"].includes(session.agent_status ?? "")) return false;
  if (rowVerifiedWake({ ...conv, open_tasks: session.open_tasks, open_tasks_at: session.open_tasks_at,
    last_heartbeat: session.last_heartbeat }, now)) return false;
  // Placed as the reading leaves it: unfinished work refutes a done claim, and a machine wait does not.
  const settle_verdict = read === "stalled" ? "needs_input" as const : read;
  const verdict = await deriveConversationVerdict(ctx, { ...conv, settle_verdict, settle_verdict_at: now }, session, now);
  if (verdict.state !== "needs_input" || verdict.activity.isUnresponsive || verdict.awaitingInput ||
      verdict.lastMsg?.tool_calls?.some((call: { name: string }) => call.name === "AskUserQuestion")) return false;
  for (const status of ["pending", "checking"] as const) {
    if (await ctx.db.query("session_decisions").withIndex("by_conversation_status",
      q => q.eq("conversation_id", conv._id).eq("status", status)).filter(notPriorityCard).first()) return false;
  }
  const goal = await ctx.db.query("session_goals").withIndex("by_conversation",
    q => q.eq("conversation_id", conv._id)).order("desc").first();
  if (goal && goal.status !== "cleared") return false;

  // Once per person turn: machine messages do not advance last_person_turn_at,
  // so a session that stalls again after its continuation is its person's.
  const client_id = quietTurnClientId(conv.last_person_turn_at);
  if (await ctx.db.query("pending_messages").withIndex("by_conversation_client_id",
    q => q.eq("conversation_id", conv._id).eq("client_id", client_id)).first()) return false;
  // What the person's turn says. An interrupt typed at the terminal is a Stop. A "continue" is theirs, or an echo of this
  // one that lost its delivery stamp: whoever sent it, a session that stalls again after it is not sent another.
  const opener = await ctx.db.query("messages").withIndex("by_conversation_role_timestamp",
    q => q.eq("conversation_id", conv._id).eq("role", "user").eq("timestamp", conv.last_person_turn_at!)).first();
  const words = stripPastedContent(opener?.content ?? "").trim().toLowerCase();
  if (words === RESUME_TEXT || words.startsWith("[request interrupted")) return false;
  await enqueuePendingMessage(ctx, conv, conv.user_id, {
    origin: "scheduler",
    client_id,
    content: RESUME_TEXT,
    // Codecast's own words: its echo is a machine turn, so it never counts as the person writing again.
    recovery: true,
    codecast_resume: true,
  });
  await ctx.db.patch(conv._id, { quiet_turn_continued_at: conv.last_person_turn_at });
  return true;
}

// A delayed check can cross a rollout change while queued or while the model
// answers. Check both boundaries so switching off leaves a parked row alone.
export async function liveCheckStillApplies(ctx: any, conv: Doc<"conversations">, statusTs: number): Promise<boolean> {
  const session = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).first();
  return session?.agent_status_updated_at === statusTs && (session.agent_status !== "hibernated" || !!await recoveryFor(ctx, conv.user_id));
}

/** Whether this reading started the session's own work again. Only a live status change owns a wake: summary refreshes and
 *  backfills never restart old conversations. The idle push competes in the same transaction, so once it has rung nothing is sent. */
export async function continuedQuietTurn(ctx: any, conv: Doc<"conversations">, args: { status_ts: number; idle_push_id?: Id<"_scheduled_functions">; settle_verdict?: string; settle_stalled?: boolean; silent?: boolean }): Promise<boolean> {
  const pushPending = !!args.idle_push_id && (await ctx.db.system.get(args.idle_push_id))?.state.kind === "pending";
  const read = args.settle_verdict === "needs_input" && args.settle_stalled ? "stalled" : args.settle_verdict === "machine_wait" ? "machine_wait" : null;
  const continued = !!read && !args.silent && (!args.idle_push_id || pushPending) && (await recoverQuietTurn(ctx, conv, args.status_ts, read));
  if (pushPending) {
    await ctx.scheduler.cancel(args.idle_push_id);
    if (!continued) await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id, status_ts: args.status_ts });
  }
  return continued;
}

/** What a live check leaves to record: null when its status has passed. Continued, the turn waits on its own agent, so nobody is asked for anything. */
export async function readingAfterContinue<T extends LiveCheck & { settle_verdict?: string; settle_stalled?: boolean; silent?: boolean }>(ctx: any, conv: Doc<"conversations">, args: T): Promise<T | null> {
  const { status_ts } = args;
  if (status_ts === undefined) return args;
  if (!await liveCheckStillApplies(ctx, conv, status_ts)) return null;
  return await continuedQuietTurn(ctx, conv, { ...args, status_ts }) ? { ...args, settle_verdict: "machine_wait", settle_stalled: undefined } : args;
}
