import type { Doc } from "./_generated/dataModel";
// Single source of truth for the "agent is actively producing" set and the
// stale-status trust TTL. Re-exported so existing `from "./inboxFilters"`
// importers (incl. the tests) keep working unchanged.
import { SUBAGENT_PRODUCING_GRACE_MS, SUBAGENT_TOOL_CALL_CAP_MS, openToolCallAt, toolCallIsWork } from "@codecast/shared/contracts/subagentProducing";
import { ACTIVE_AGENT_STATUSES, TRUST_DECAYING_STATUSES, DECLARED_VERDICT_STATUSES, STATUS_TRUST_TTL_MS, AGENT_IDLE_GRACE_MS, HEARTBEAT_ALIVE_MS, WORK_STATES, isSessionIdle, isUnservedSession, trustedAgentStatus, type WorkState } from "@codecast/shared/contracts";

export { ACTIVE_AGENT_STATUSES, STATUS_TRUST_TTL_MS, AGENT_IDLE_GRACE_MS, WORK_STATES, type WorkState };
// The work-state classifier lives in @codecast/shared/contracts/inboxProjection
// (the ONE placement function the liveness overlay, the CLI inbox and every
// client share — sync-convergence C3). Re-exported so existing importers keep
// working unchanged.
export { classifyWorkState, DEAD_AGENT_STATUSES, type WorkStateInput } from "@codecast/shared/contracts";

export type ConversationDoc = Doc<"conversations">;

// The pure inbox visibility rule (subagent/orphan drop, noise titles, killed
// unless pinned, completed-and-blank) lives in
// @codecast/shared/contracts/inboxProjection — ONE implementation serves the
// server scan and every replica's working-set selection (sync-convergence C4).
// Re-exported so existing `from "./inboxFilters"` importers keep working.
export { NOISE_TITLE_PREFIXES, isNoiseTitle, isOrphanOrSubagent, isAdoptedChild, isRunLog, shouldShowInInbox } from "@codecast/shared/contracts";
import { shouldShowInInbox, isCompactionSummaryMessage, isTaskNotificationMessage, isNestedIdentity, isRunLog } from "@codecast/shared/contracts";

// The three DISTINCT ways a session leaves the active inbox. They were reported
// as a single "dismissed" figure back when kill was an event rather than a
// state, which hid the one difference that matters operationally — whether the
// agent is still running:
//   stashed   — hidden from the inbox, agent still ALIVE
//   dismissed — hidden from the inbox, agent TORN DOWN
//   killed    — retired; the authoritative marker, and it outranks both
// Killed takes precedence because the two kill surfaces write different fields:
// applyHideTransition (cast kill, dismiss→kill) stamps inbox_dismissed_at
// ALONGSIDE inbox_killed_at, while the killSession command stamps the marker
// alone. Checking dismissed first would file one user-visible state under two
// different names depending on which surface did the killing.
//
// Dismissed then outranks stashed, matching isSessionStashed in the web's
// inboxStore ("Dismiss wins: a stashed session that later gets dismissed
// renders in the Dismissed bucket, never both"). Dismiss is also the stronger
// claim: it means the agent was torn down, so a stash stamp that survives it is
// stale history, and calling such a row "stashed" would assert a live agent
// there isn't one.
//
// SCOPE OF THAT AGREEMENT — it holds for UNKILLED rows only, and the difference
// is deliberate. The web models this as two ORTHOGONAL axes: a bucket
// (active | dismissed | stashed) plus an independent isSessionKilled flag, so a
// killed row still carries whichever bucket its hide stamps imply. This is a
// SINGLE-AXIS partition, because its job is counting: every row must land in
// exactly one tally or the figures overlap. The two therefore agree on every
// combination with no kill marker and diverge on every one with it — e.g. a
// stashed-then-killed row (killSession stamps the marker alone and never clears
// inbox_stashed_at) is "killed" here and bucket=stashed + killed=true there.
// Same facts, different projection; neither is wrong, and inboxFilters.test.ts
// cross-checks the unkilled rows against the real web helpers so this stays
// true rather than merely asserted.
export type RetirementState = "killed" | "dismissed" | "stashed";

export function classifyRetirement(conv: ConversationDoc): RetirementState | null {
  if (conv.inbox_killed_at) return "killed";
  if (conv.inbox_dismissed_at) return "dismissed";
  if (conv.inbox_stashed_at) return "stashed";
  return null;
}

// Bring a stashed or dismissed row back into the active inbox: the one move
// every claim on the human's eyes makes (--needs-attention, a dead loop, a
// stall behind a hide, an orphan run's failure). Killed rows are exempt: kill
// tore the agent down, and a straggling write must not resurrect it.
export async function restoreToInbox(
  ctx: { db: { patch: (id: any, patch: Record<string, unknown>) => Promise<void> } },
  conv: Pick<ConversationDoc, "_id" | "inbox_stashed_at" | "inbox_dismissed_at" | "inbox_killed_at"> & { inbox_stash_hidden?: boolean; inbox_stash_ride?: number },
): Promise<boolean> {
  // A ride on a lead's stash (lib/stashRide) ends here too, so the row stands on its own.
  const ride = conv.inbox_stash_ride != null;
  if (conv.inbox_killed_at || !(conv.inbox_stashed_at || conv.inbox_dismissed_at || ride)) return false;
  await ctx.db.patch(conv._id, {
    inbox_stashed_at: undefined,
    inbox_dismissed_at: undefined,
    ...(conv.inbox_stash_hidden ? { inbox_stash_hidden: undefined } : {}),
    ...(ride ? { inbox_stash_ride: undefined } : {}),
  });
  return true;
}

// A person wrote into a nested session (a subagent, a flow station): put the
// thread they are waiting on in their inbox. Under an ordinary parent the row
// shows only nested there, and only while that parent is itself shown, so a
// stashed or dismissed parent is brought back (a killed parent stays killed).
// A flow station's parent is the run's log, which is never listed, and a
// missing parent shows nothing, so there the session itself is adopted
// (inbox_adopted_at): it stands alone in their inbox from now on.
export async function bringNestedThreadToInbox(
  ctx: { db: { get: (id: any) => Promise<any>; patch: (id: any, patch: Record<string, unknown>) => Promise<void> } },
  conv: Pick<ConversationDoc, "_id" | "parent_conversation_id" | "parent_message_uuid" | "is_subagent" | "is_workflow_sub" | "inbox_adopted_at">,
  now: number = Date.now(),
): Promise<boolean> {
  if (!conv.parent_conversation_id || !isNestedIdentity(conv)) return false;
  const parent = conv.inbox_adopted_at ? null : await ctx.db.get(conv.parent_conversation_id);
  if (parent && !isRunLog(parent)) return restoreToInbox(ctx, parent);
  await ctx.db.patch(conv._id, { inbox_adopted_at: now });
  return true;
}

// Whether `parent` is a conversation an orchestration worker can safely be
// nested under at spawn time. We only stamp a worker's parent_conversation_id
// when this holds, because listInboxSessions surfaces a child *only* under a
// parent that is itself in the inbox and not dismissed (see the `dismissed`
// guard in that query). Linking to a parent that fails this test would make
// the worker vanish entirely instead of nesting. When it returns false the
// caller leaves the worker top-level and the client's plan-grouping fallback
// takes over.
export function isViableInboxParent(
  parent: ConversationDoc | null | undefined,
  userId: string,
): boolean {
  if (!parent) return false;
  if (parent.user_id.toString() !== userId) return false;
  if (parent.inbox_dismissed_at || parent.inbox_stashed_at) return false;
  return shouldShowInInbox(parent);
}

// AGENT_IDLE_GRACE_MS (re-exported above) lives in @codecast/shared/contracts:
// the anti-flicker grace before a finished agent is treated as idle, shared
// with the web client's statusless-row sweep so both sides settle a quiet
// session on the same clock.

// STATUS_TRUST_TTL_MS (imported from @codecast/shared/contracts): how long a
// daemon-reported "active" status is trusted with no new synced activity. When
// the daemon loses a turn's idle transition (a dropped Stop hook, Codex's
// sleep-killed idle timer) it re-asserts the last "working" on every heartbeat,
// and because that heartbeat keeps the managed row "live" the 90s
// heartbeat-staleness coercion never fires — so the session would be pinned in
// the inbox's WORKING bucket indefinitely. Past the TTL we stop trusting it (see
// trustedAgentStatus). AskUserQuestion / permission blocks never reach here as
// "active" (the caller routes them to needs-input first).

// Decides whether a batch of freshly-synced messages should bump
// managed_sessions.agent_status back to "working". Two cases, both meaning the
// agent is actively producing again:
//   - an assistant turn arrives while the session was parked idle by the grace
//   - a user message carrying tool_results arrives while the session is
//     permission_blocked — the agent received its input back (an AskUserQuestion
//     answer, or a permissioned tool that just completed). The "working"
//     PreToolUse hook that normally clears permission_blocked is fire-and-forget
//     and can be lost under load, latching the session in "Needs You" forever
//     even though the transcript shows it resumed; this is the durable,
//     hook-independent clear. Gated on tool_results so a free-form user chat
//     can't clear a genuinely pending prompt (those messages carry none).
// Returns the next status, or null to leave it unchanged.
export function nextAgentStatusOnAddMessages(
  currentStatus: string | undefined,
  hasAssistantMsg: boolean,
  hasToolResultReply: boolean,
): "working" | null {
  if (hasAssistantMsg && currentStatus === "idle") return "working";
  if (hasToolResultReply && currentStatus === "permission_blocked") return "working";
  return null;
}

// Claude Code API/auth/limit-error *banner* detection — the one-liner the CLI
// emits when an Anthropic request fails (expired OAuth token, overload, bad
// key, usage/session limit). These are transient TUI state, not real
// conversation turns: when the CLI's next attempt succeeds it rewinds the
// banner out of its transcript and replays the turn for real. The daemon's
// file-watcher, however, has usually already synced the banner to a durable
// message — and append-only sync never un-syncs it, leaving a stale "Please
// run /login" card on a session that actually recovered. We detect these so
// the server can supersede them once a genuine turn follows. The classifier
// lives in @codecast/shared/contracts as the single source of truth shared
// with the web client's ApiErrorCard rendering.
export { isApiErrorBanner, classifyApiErrorBanner, CLIENT_ERROR_BANNER_PREFIX, blockedContinueClientId, BLOCKED_BANNER_KINDS, CONTINUE_BANNER_KINDS } from "@codecast/shared/contracts";
import { isApiErrorBanner as isApiErrorBannerFn, classifyApiErrorBanner, isLocalCommandLine, isNoResponseStub } from "@codecast/shared/contracts";

// Decides what an addMessages batch should do about stale API-error banners.
//   - "supersede": a real turn arrived; delete banner(s) that precede it and
//     clear the pending flag. Triggered when the conversation was flagged
//     pending OR this very batch also carries a banner (recovery landing in one
//     batch). The actual deletion is timestamp-scoped by the caller so a banner
//     that is itself the newest message is never removed.
//   - "mark_pending": a banner-only batch (agent is mid-error) — remember it so
//     a later real turn can clear it.
//   - "none": ordinary traffic; no banner involved, no DB scan (keeps the write
//     hot path free of an extra read).
export type ApiErrorBatchAction = "supersede" | "mark_pending" | "none";

export function apiErrorBatchAction(input: {
  batchHasRealTurn: boolean;
  batchHasBanner: boolean;
  conversationPending: boolean;
}): ApiErrorBatchAction {
  const { batchHasRealTurn, batchHasBanner, conversationPending } = input;
  if (batchHasRealTurn && (conversationPending || batchHasBanner)) return "supersede";
  if (batchHasBanner && !batchHasRealTurn) return "mark_pending";
  return "none";
}

// The turn shape the park flag reasons over — an incoming addMessages row or
// a stored messages doc, whichever the caller holds.
export interface TurnShape {
  role: string;
  content?: string | null;
  tool_calls?: readonly unknown[] | null;
  tool_results?: readonly unknown[] | null;
  images?: readonly unknown[] | null;
}

// A Claude Code API-error banner turn (see apiErrorBanner.ts).
export function isBannerTurn(m: TurnShape): boolean {
  return m.role === "assistant" && isApiErrorBannerFn(m.content);
}

// A genuine turn: assistant text or a tool call, user text, a tool result or
// an image. A banner is not one, and neither is a system notice, an empty
// meta row, a local slash command's rows (isLocalCommandLine), or the CLI's
// synthetic "No response requested." stub — those say
// nothing about whether a block lifted. The stub follows every limit banner
// the resume hook pokes: counting it as a turn cleared the flag and painted a
// still-parked session "resolved".
export function isRealTurn(m: TurnShape): boolean {
  if (isBannerTurn(m)) return false;
  if (m.role === "assistant") {
    if ((m.tool_calls?.length ?? 0) > 0) return true;
    return !!m.content?.trim() && !isNoResponseStub(m.content);
  }
  if (m.role === "user") {
    if ((m.tool_results?.length ?? 0) > 0 || (m.images?.length ?? 0) > 0) return true;
    return !!m.content?.trim() && !isLocalCommandLine(m.content);
  }
  return false;
}

// The row the park flag keys on is the newest BANNER-OR-REAL-TURN in the
// batch, never the newest row outright. Claude Code writes a system notice
// ("Remote Control disconnected") right after a limit banner when the account
// switches, and the daemon's retry flush ships both in one addMessages call.
// The notice is newer by timestamp but says nothing about the block; judging
// it "newest" left the banner unflagged, so the session rendered resolved
// while still parked. Ties keep the later row, like the reduce it replaces.
export function newestSignificantMessage<T extends TurnShape & { timestamp?: number }>(
  msgs: readonly T[],
  parkedKind?: string | null,
): T | undefined {
  return parkWalk(msgs, parkedKind).newest;
}

// A full context is not lifted by a user row: a message queued into a session
// whose window is full is written to the transcript, yet the window is as
// full as before. Only the agent answering or a compaction that worked (its
// summary row) proves it lifted. Counting queued messages as lifting deleted
// the banner and cleared the park, so nothing recovered the session.
//
// No park is lifted by the harness's notice that a background command ended:
// it arrives by itself, also in a session whose process has stopped. Counting
// it as a turn hid that a reviewer had stopped on its usage limit (jx7bmej3).
// When the notice does start a turn that works, the agent's answer lifts it.
export function liftsPark(m: TurnShape, parkedKind: string | null | undefined): boolean {
  if (!isRealTurn(m)) return false;
  if (m.role === "user" && !m.tool_results?.length && isTaskNotificationMessage(m.content)) return false;
  if (parkedKind !== "context" || m.role === "assistant") return true;
  return isCompactionSummaryMessage(m.content);
}

/** The batch read in time order against the park it starts under: the newest
 *  banner-or-lifting turn, and the newest turn that lifts a park. Ties keep
 *  the later row. */
export function parkWalk<T extends TurnShape & { timestamp?: number }>(
  msgs: readonly T[],
  parkedKind?: string | null,
): { newest: T | undefined; liftedAt: number } {
  const ordered = msgs.map((m, i) => [m, i] as const)
    .sort(([a, i], [b, j]) => (a.timestamp || 0) - (b.timestamp || 0) || i - j);
  let newest: T | undefined;
  let liftedAt = 0;
  let parked = parkedKind ?? undefined;
  for (const [m] of ordered) {
    if (isBannerTurn(m)) {
      newest = m;
      parked = classifyApiErrorBanner(m.content) ?? undefined;
    } else if (liftsPark(m, parked)) {
      newest = m;
      parked = undefined;
      liftedAt = Math.max(liftedAt, m.timestamp || 0);
    }
  }
  return { newest, liftedAt };
}

// The next value of conversations.pending_api_error after a write. A banner as
// the newest message parks the session; a real turn (assistant text/tool call,
// user text/tool result/image) releases it. Anything else — a system notice
// such as "Remote Control disconnected", an empty meta row — says nothing about
// whether the block lifted, so the flag keeps its current value. Clearing it
// on such traffic made a still-parked session render "resolved".
export function nextPendingApiError(input: {
  newestIsBanner: boolean;
  batchHasRealTurn: boolean;
  conversationPending: boolean;
}): boolean {
  const { newestIsBanner, batchHasRealTurn, conversationPending } = input;
  if (newestIsBanner) return true;
  if (batchHasRealTurn) return false;
  return conversationPending;
}

export interface SessionActivityInput {
  agentStatus?: string;
  agentStatusUpdatedAt?: number;
  /** conv.last_message_role, as synced. */
  lastMessageRole?: string;
  /** conv.last_message_preview — used only to spot an interrupt marker. */
  lastMessagePreview?: string | null;
  hasPending: boolean;
  /** conv.status ("active" | "completed"). */
  status: string;
  /** conv.updated_at. */
  updatedAt: number;
  /** Caller computes liveness from its own source (inbox maps vs a single managed row). */
  daemonAlive: boolean;
  /** This row's own heartbeat is inside HEARTBEAT_ALIVE_MS. Not another daemon's. */
  ownHeartbeatAlive?: boolean;
  /** conv.activity, whose stamp says whether the newest message is a tool call still open (openToolCallAt). */
  activity?: { at: number } | null;
  /** conv.agent_type: a hosted conversation is never unresponsive for want of a daemon. */
  agentType?: string;
  /** runsInParentProcess(conv): a subagent inside its parent's process has no daemon of its own. */
  runsInParent: boolean;
  now: number;
  /** Pin and settle facts for the quiet hold. Required, so a caller cannot leave them off. An older pin does not end it. */
  declaredStatus: string | null;
  threadStateAt: number | null;
  lastTurnAt: number | null;
  pinPredatesUserMessage: boolean | null;
  settleVerdict: string | null;
  settleVerdictAt: number | null;
  /** The lead was told and an agent owner answers the row. Ends the quiet hold. */
  ownerHanded?: boolean | null;
}

export interface SessionActivity {
  isIdle: boolean;
  isUnresponsive: boolean;
  lastRoleIsUser: boolean;
  recentlyUpdated: boolean;
}

// The composite "is this session waiting on the user / stuck" derivation shared
// by the inbox enrichment and the CLI feed. Extracted verbatim from
// enrichInboxSessionRow so the two callers can never drift on what "idle" or
// "unresponsive" means; the only per-caller difference is how `daemonAlive` is
// sourced, which is passed in.
// The newest message is a real user turn: a non-interrupt user message. One
// rule for the enrichment, the notifier and the overlay's replicated
// `last_role_is_user` fact (ct-47609).
export function lastRoleIsUserOf(lastMessageRole: string | undefined, lastMessagePreview: string | null | undefined): boolean {
  const isInterruptMsg = !!lastMessagePreview && (
    lastMessagePreview.startsWith("[Request interrupted") ||
    lastMessagePreview.startsWith("[Request cancelled")
  );
  return lastMessageRole === "user" && !isInterruptMsg;
}

export function deriveSessionActivity(input: SessionActivityInput): SessionActivity {
  const lastRoleIsUser = lastRoleIsUserOf(input.lastMessageRole, input.lastMessagePreview);
  const recentlyUpdated = (input.now - input.updatedAt) < AGENT_IDLE_GRACE_MS;

  const isUnresponsive = isUnservedSession({
    status: input.status,
    agentType: input.agentType,
    runsInParent: input.runsInParent,
    daemonAlive: input.daemonAlive,
    lastRoleIsUser,
    hasPending: input.hasPending,
    recentlyUpdated,
  });

  const idleInput = {
    agentStatus: input.agentStatus,
    agentStatusUpdatedAt: input.agentStatusUpdatedAt,
    hasPending: input.hasPending,
    lastRoleIsUser,
    recentlyUpdated,
    daemonAlive: input.daemonAlive, ownHeartbeatAlive: input.ownHeartbeatAlive,
    now: input.now, updatedAt: input.updatedAt,
    toolCallOpenAt: openToolCallAt({ last_message_role: input.lastMessageRole, activity: input.activity, updated_at: input.updatedAt }),
    agentType: input.agentType,
    declaredStatus: input.declaredStatus ?? null, threadStateAt: input.threadStateAt ?? null, lastTurnAt: input.lastTurnAt ?? null,
    pinPredatesUserMessage: input.pinPredatesUserMessage ?? null, settleVerdict: input.settleVerdict ?? null, settleVerdictAt: input.settleVerdictAt ?? null,
    ownerHanded: input.ownerHanded,
  };
  const isIdle = isSessionIdle(idleInput);

  return { isIdle, isUnresponsive, lastRoleIsUser, recentlyUpdated };
}

export { SUBAGENT_PRODUCING_GRACE_MS, SUBAGENT_TOOL_CALL_CAP_MS, openToolCallAt };

// Whether a subagent child is still PRODUCING, and so files its settled parent
// as working: a background Agent or a Workflow's agents, doing the work the
// parent coordinates (classifyWorkState's childProducing).
// The trap this guards against: "alive" is not "working". `convStatus` is the
// conversation status — "active" for nearly every non-completed conversation,
// never the agent status — and a managed session keeps heartbeating (so the
// caller's `isLive` stays true) for hours after its agent has gone idle, e.g. a
// forked subagent that finished but whose daemon is still up. Either signal
// alone would hold a long-finished parent in "working" forever. So a child with
// a session that reported settling is never producing, and otherwise we accept
// three proofs of real work:
//   - recent output: the child synced something within the grace window. This
//     stands alone and covers Agent-tool subagents that have no managed session
//     of their own (no agent_status to read), so liveness can't be checked.
//   - an open tool call (openToolCallAt) younger than SUBAGENT_TOOL_CALL_CAP_MS:
//     a child inside one long call syncs nothing until it returns.
//   - a live session whose agent_status is genuinely active. The caller passes
//     the child's agent_status already coerced for heartbeat staleness (so a
//     re-asserted-stale "working" on a long-quiet child reads as not-active).
export function subagentIsProducing(input: {
  isSubagent: boolean;
  convStatus: string;
  updatedAt: number;
  /** openToolCallAt of the child: a call it made that has no result yet. */
  toolCallOpenAt?: number | null;
  /** The status the child's daemon reported, before the trust decay. */
  reportedStatus?: string;
  isLive: boolean;
  agentStatus: string | undefined;
  now: number;
}): boolean {
  if (!input.isSubagent || input.convStatus !== "active") return false;
  // A child with a session of its own that reported settling (idle, dormant,
  // done) is not producing, whatever it synced a minute ago, and stays so when
  // its heartbeat later lapses. Its reported word, not the trusted one: a
  // quiet "working" decays to idle while a long tool call runs, and that child
  // is still at work.
  if (input.reportedStatus && !ACTIVE_AGENT_STATUSES.has(input.reportedStatus)) return false;
  if (input.now - input.updatedAt < SUBAGENT_PRODUCING_GRACE_MS) return true;
  if (toolCallIsWork(input.toolCallOpenAt, input.now)) return true;
  return input.isLive && ACTIVE_AGENT_STATUSES.has(input.agentStatus ?? "");
}

// Whether a subagent child of `conv` is producing now, read with its managed
// session (a live child's own settled report outranks its recent output). A
// settled parent whose child produces files as working (classifyWorkState's
// childProducing). The
// needs-input push and the CLI surfaces read it here; the inbox carries it on
// the row (producing_until).
export async function childProducingNow(ctx: { db: any }, conv: { _id: any }, now: number): Promise<boolean> {
  const children = await ctx.db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", conv._id))
    .take(20);
  for (const c of children) {
    if (!c.is_subagent || c.status !== "active") continue;
    const childSession = await ctx.db
      .query("managed_sessions")
      .withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", c._id))
      .first();
    const childAlive = !!childSession?.last_heartbeat && now - childSession.last_heartbeat < HEARTBEAT_ALIVE_MS;
    if (subagentIsProducing({
      isSubagent: true, convStatus: c.status, updatedAt: c.updated_at, toolCallOpenAt: openToolCallAt(c),
      isLive: childAlive, reportedStatus: childSession?.agent_status,
      agentStatus: childAlive ? trustedAgentStatus(childSession?.agent_status, c.updated_at, now) : undefined, now,
    })) return true;
  }
  return false;
}

// The stamp-currency rules (the user's dormant gesture, the settle verdict)
// live in @codecast/shared/contracts/inboxProjection — the shared row placement
// needs them, and one rule must decide "does this stamp still describe the row"
// on every surface. Re-exported for existing importers.
export { userRestOf, userRestStampOf, isSettleVerdictCurrent } from "@codecast/shared/contracts";

// The `--state` filter vocabulary lives in shared/contracts/workState.ts so the
// CLI rejects a value the server would ignore. Re-exported for existing importers.
export { normalizeWorkStateFilter, WORK_STATE_FILTERS, type WorkStateFilter } from "@codecast/shared/contracts";

// The "waiting" flavor behind a needs_input verdict — the server mirror of the
// web's waitingSoundKey kind (useSyncInboxSessions), so the needs-input push
// and the client idle sound describe the same transition. Combined with
// message_count it forms the notification dedupe key: a new turn (count grew)
// or a different flavor notifies again; a re-assertion of the same waiting
// episode does not.
export function needsInputKind(input: {
  awaitingInput: boolean;
  agentStatus?: string;
  isUnresponsive: boolean;
}): string {
  if (input.awaitingInput) return "awaiting_input";
  if (input.agentStatus === "permission_blocked") return "permission_blocked";
  return input.agentStatus || (input.isUnresponsive ? "unresponsive" : "idle");
}

// Scheduling delays for the needs-input push re-check (notifications.checkNeedsInput).
//
// Idle: isSessionIdle only settles AGENT_IDLE_GRACE_MS after the status change
// (the same grace that keeps the web from flickering to "needs input" the
// instant a turn ends), so the check fires just past it — the first moment the
// verdict can be true, and the same moment the client sound fires.
export const NEEDS_INPUT_IDLE_CHECK_DELAY_MS = AGENT_IDLE_GRACE_MS + 5_000;
// Permission blocks are needs_input immediately, but the daemon creates its
// pending_permissions record (with its own push) asynchronously right after
// the status write — wait for it so the record-existence dedupe is reliable.
export const NEEDS_INPUT_PERMISSION_CHECK_DELAY_MS = 10_000;
// AskUserQuestion arrival: the poll is authoritative in the messages table the
// moment it syncs; the small delay just lets the same batch's conversation
// patch (message_count) settle before the dedupe key is computed.
export const NEEDS_INPUT_AUQ_CHECK_DELAY_MS = 2_000;
// How long a session under a role may sit on a permission prompt or a stopped
// process before its role is woken. Most of these clear on their own within a
// minute (a prompt answered, a process resumed), and each wake costs the role a
// whole turn over its thread; an open question still wakes it at once.
export const ROUTE_UP_STALL_GRACE_MS = 2 * 60_000;

// The daemon liveness window, the status trust rule and the idle rule live in
// the shared contracts now (sync-convergence ct-47609: a replica re-derives
// is_idle from replicated facts at any instant, so the rule has ONE home).
// Re-exported so existing `from "./inboxFilters"` importers keep working.
export { HEARTBEAT_ALIVE_MS, trustedAgentStatus, isSessionIdle, type SessionIdleInput } from "@codecast/shared/contracts";

