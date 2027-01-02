// A conversation's settle verdict from its row alone. A leaf, so idleSummary
// reads it without loading notifications.ts.
import { type WorkState, deriveSessionActivity, HEARTBEAT_ALIVE_MS, trustedAgentStatus, childProducingNow, classifyWorkState, userRestOf, isSettleVerdictCurrent } from "../inboxFilters";
import { dialogAsks, openTasksVouchForWaiting } from "@codecast/shared/contracts";
import { rowArmedHomes, rowWakeInputs } from "@codecast/shared/contracts/inboxPlacement";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";

// ── The single-row verdict ───────────────────────────────────────────────────
//
// Single-row mirror of enrichInboxSessionRow's derivation: the trusted status,
// the activity read, the open-poll and live-subagent checks, then the same
// classifyWorkState the inbox buckets by. Two consumers read it — the
// needs-input push below and the Lock Screen Live Activity (liveActivity.ts) —
// so a rule added here reaches both, and the phone can never file a session
// differently from the inbox.
export interface ConversationVerdict {
  state: WorkState;
  agentStatus: string | undefined;
  activity: ReturnType<typeof deriveSessionActivity>;
  isIdle: boolean;
  awaitingInput: boolean;
  hasPending: boolean;
  lastMsg: any;
  boundary: boolean;
}

export async function deriveConversationVerdict(
  ctx: any,
  conv: any,
  session: any,
  now: number,
): Promise<ConversationVerdict> {
  const heartbeatFresh = !!session?.last_heartbeat && now - session.last_heartbeat < HEARTBEAT_ALIVE_MS;
  const agentStatus = trustedAgentStatus(
    session?.agent_status, conv.updated_at, now, heartbeatFresh,
    openTasksVouchForWaiting(session?.open_tasks_at, session?.open_tasks?.length ?? 0, heartbeatFresh),
  );
  const daemonAlive = agentStatus === "stopped" ? false : heartbeatFresh;
  const hasPending = !!conv.has_pending_messages;
  // The settle's own fact, alongside the status: it came from a lifecycle
  // event (a resume, a clear, a manual compact), not from a turn ending.
  const boundary = session?.agent_status_boundary === true;

  const lastMsg = await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
    .order("desc")
    .first();

  const activity = deriveSessionActivity({
    agentStatus,
    agentStatusUpdatedAt: session?.agent_status_updated_at,
    lastMessageRole: lastMsg?.role ?? conv.last_message_role,
    lastMessagePreview: lastMsg?.content ?? conv.last_message_preview,
    hasPending,
    status: conv.status,
    updatedAt: conv.updated_at,
    daemonAlive,
    activity: conv.activity,
    agentType: conv.agent_type,
    runsInParent: runsInParentProcess(conv),
    now,
  });
  let isIdle = activity.isIdle;

  // Open AskUserQuestion poll — same derivation as enrichInboxSessionRow: the
  // chronologically-latest message being the poll's tool_use means it is
  // unanswered (an answer would be a later tool_result), overriding the raced
  // agent_status.
  let awaitingInput = false;
  // A terminal dialog outlives the status it raised, until its process stops.
  if ((!isIdle || dialogAsks(conv, agentStatus)) && lastMsg?.role === "assistant" &&
      lastMsg.tool_calls?.some((tc: any) => tc.name === "AskUserQuestion")) {
    awaitingInput = true;
    isIdle = true;
  }

  // An idle parent whose subagent child is still producing is working on its
  // behalf (classifyWorkState's childProducing): don't push mid-orchestration.
  const childProducing = isIdle && !awaitingInput && (await childProducingNow(ctx, conv, now));

  // The row's own armed_trigger_kind and loop_state, read the way the inbox
  // reads them (placeProjectableRow), so the phone files a session where the
  // inbox does. Scanning every armed trigger the owner holds to judge one row
  // read past Convex's 100 MB limit for an owner with many triggers.
  const state = classifyWorkState({
    agentStatus,
    isIdle,
    awaitingInput,
    hasPending,
    isUnresponsive: activity.isUnresponsive,
    messageCount: conv.message_count || 0,
    killed: !!conv.inbox_killed_at,
    userRest: userRestOf(conv),
    ...rowArmedHomes(conv, now),
    childProducing,
    settleVerdict: isSettleVerdictCurrent(conv) ? conv.settle_verdict : null,
    declaredStatus: conv.thread_state_status ?? null,
    ...rowWakeInputs({
      ...conv,
      open_tasks: session?.open_tasks, open_tasks_at: session?.open_tasks_at, last_heartbeat: session?.last_heartbeat, turn_completed_at: session?.turn_completed_at,
    }, { trusted: agentStatus, raw: session?.agent_status }, now, childProducing),
    sessionBoundary: boundary,
  });
  return { state, agentStatus, activity, isIdle, awaitingInput, hasPending, lastMsg, boundary };
}
