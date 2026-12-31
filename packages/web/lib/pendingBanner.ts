// Decides what status a still-pending (optimistic) user message should surface
// beneath its bubble. Pulled out of ConversationView so the policy is unit-testable
// without rendering the monolith.
//
// The core insight: a message sitting "pending" is NOT proof it was lost. While the
// agent is mid-turn the daemon deliberately defers injection (ensureTmuxReady won't
// paste into a busy pane) and delivers the moment the turn ends — so "kill & restart"
// there would interrupt and discard live work. Only when the agent is genuinely idle
// (or gone) and STILL hasn't taken the message is a restart the right escalation.

import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/shared/contracts";
import { MID_TURN_AGENT_STATUSES, isRecoveryContinueClientId, isSessionMessage } from "@codecast/shared/contracts";

export type LiveAgentStatus =
  | "working"
  | "idle"
  | "permission_blocked"
  | "compacting"
  | "thinking"
  | "connected"
  | "starting"
  | "resuming"
  | "waiting"
  | "dormant"
  | "done";

// Agent states that prove the session is alive and processing — a message queued
// behind any of these will deliver when the turn ends. Mirrors MessageInput's
// isAgentActive so the per-message banner and the composer banner agree.
export const isActiveAgentStatus = (s?: LiveAgentStatus): boolean =>
  MID_TURN_AGENT_STATUSES.has(s ?? "");

// Agent states that mean the session is alive but hasn't begun this turn yet: it's
// launching ("starting"), reattaching after a resume ("resuming"), or up with the
// prompt visible and about to inject the pending message ("connected"). The daemon
// flips these to "working" once it pastes the message into the idle pane, so a
// message sitting behind them is NOT lost — a cold boot or resume just legitimately
// takes far longer than a turn. Distinct from "idle"/absent, which mean a turn
// already ended (or the session is gone) without taking the message — the genuine
// born-dead / dropped-delivery case that warrants a kill & restart.
export const isBootingAgentStatus = (s?: LiveAgentStatus): boolean =>
  s === "starting" || s === "resuming" || s === "connected";

// Settle verdicts from the daemon's classifier: the session's pane is alive and
// heartbeating, just parked between turns ("dormant" = a machine wakes it,
// "waiting" = open background tasks, "done" = declared delivered). A pending
// message to such a session is the ORDINARY case — the daemon injects it within
// seconds — so these must never be read as "idle/gone" and escalated on the
// short idle grace. They get the same calm "queued" treatment (and the same
// generous budget) as a booting session. This was the root of the false
// "Message hasn't reached the agent" alarms: a dormant-but-live session fell
// through to the idle branch, the web auto-fired a resume ~20s after send, and
// that resume interrupted the delivery already in flight.
export const isAliveIdleStatus = (s?: LiveAgentStatus): boolean =>
  s === "waiting" || s === "dormant" || s === "done";

// "waiting_to_start": the session waits in the work queue (start_queue_key) and
// has no agent yet; the message goes in when the queue starts it.
export type PendingBannerState = "none" | "queued" | "in_turn" | "stuck" | "waiting_to_start";

export function pendingMessageCanRetry(content: string): boolean {
  return !/^(?:\[Request (?:interrupted|cancelled)|<turn_aborted>)/.test(content.trimStart());
}

export function pendingRetryClientId(messageId: string): string | undefined {
  return messageId.startsWith("serverpending_") ? undefined : messageId;
}

// hold_screen: the terminal rows the daemon read when it held the message for a dialog.
// deliverable_at: when a row that was held became deliverable; absent when it always was.
export type ServerPendingRow = { message_id: string; client_id?: string; created_at: number; delivered_at?: number; deliverable_at?: number; status: string; content: string; hold_reason?: string; hold_screen?: string; queued?: boolean; from_user_id?: string };
// getConversationPendingMessage: the primary row (oldest in flight, else the
// newest settled) plus `inflight`, every undelivered row, and `delivered`, the
// recently delivered rows. Older servers send neither list.
export type ServerPendingStatus = ServerPendingRow & { inflight?: ServerPendingRow[]; delivered?: ServerPendingRow[] };

// Every undelivered server row, or the settled primary when nothing is in flight.
export function serverPendingRows(pending?: ServerPendingStatus | null): ServerPendingRow[] {
  if (!pending) return [];
  return pending.inflight?.length ? pending.inflight : [pending];
}

// Every server row that may need a bubble: the undelivered ones, then each
// recently delivered one, whose echo may not have reached this window yet.
function serverBubbleRows(pending?: ServerPendingStatus | null): ServerPendingRow[] {
  const rows = serverPendingRows(pending);
  const ids = new Set(rows.map((r) => r.message_id));
  return [...rows, ...(pending?.delivered ?? []).filter((r) => !ids.has(r.message_id))];
}

/** The messages a session holds that have not reached it, from its server pending rows (whichever window sent them), oldest first. */
function heldSends(pending: ServerPendingStatus | null | undefined): ServerPendingRow[] {
  return serverPendingRows(pending).filter((r) => r.status === "pending" && !!r.content);
}

/** A conversation's held sends, read from the store's server pending rows (a selector). */
export function heldSendsOf(s: { pendingMessageStatus?: Record<string, unknown> }, conversationId: string | undefined): ServerPendingRow[] {
  return conversationId ? heldSends(s.pendingMessageStatus?.[conversationId] as ServerPendingStatus | undefined) : [];
}

type PendingRowRef = { message_id: string; client_id?: string; status?: string; deliverable_at?: number; queued?: boolean; hold_reason?: string; hold_screen?: string };
type PendingLookup = PendingRowRef & { inflight?: PendingRowRef[] };

// The server row behind a bubble: `serverpending_<id>` or the sender's client id.
export function serverPendingRowFor<T extends PendingRowRef>(messageId: string, pending?: (T & { inflight?: T[] }) | null): T | undefined {
  return [pending, ...(pending?.inflight ?? [])].find((row): row is T & { inflight?: T[] } =>
    !!row && (messageId === `serverpending_${row.message_id}` || messageId === row.client_id || messageId === row.message_id));
}

/** The server's id for the message behind a bubble: a queued one is drawn under its row's id with a prefix. */
export const serverMessageId = (messageId: string): string => messageId.replace(/^serverpending_/, "");

// Identity the cancel dispatch can look the row up with. A local optimistic
// bubble is keyed by its client id; a bubble synthesized from the conversation's
// pending_messages row uses the `serverpending_` prefix. When the conversation
// pending row matches this bubble, pass both so the server can find it either way.
export function pendingCancelRef(
  messageId: string,
  pending?: PendingLookup | null,
): { messageId?: string; clientId?: string } {
  if (messageId.startsWith("serverpending_")) {
    return { messageId: messageId.slice("serverpending_".length) };
  }
  const row = serverPendingRowFor(messageId, pending);
  if (row) return { messageId: row.message_id, clientId: row.client_id };
  return { clientId: messageId };
}

// How far apart a send and its echo can be stamped: the transcript carries the
// agent machine's clock, the pending row the server's.
export const ECHO_SKEW_MS = 120_000;

// Whether the conversation's server pending row still needs its own bubble
// (the caller has already ruled out text that is on screen). In flight:
// always. Delivered: only at the live tail, while this window's transcript has
// not passed the moment the row reached the session. The echo is written
// then, so a transcript past it holds the echo or never will. The send time
// is not that moment: a message queued for the end of a turn is sent mid-turn
// and goes in when the turn ends. Cancelled: never.
export function serverPendingBubbleVisible(
  pending: { status: string; created_at: number; delivered_at?: number },
  window: { newestServerTs: number; atLiveTail: boolean },
): boolean {
  if (pending.status === "cancelled") return false;
  if (pending.status !== "delivered") return true;
  return window.atLiveTail && window.newestServerTs < (pending.delivered_at ?? pending.created_at) + ECHO_SKEW_MS;
}

/** Whether a user message on screen can stand for a send by its words alone. One that carries a client id is the echo of the send that id names, and never of another. */
export function echoesByWords(message: { role?: string; content?: string; client_id?: string }): boolean {
  return message.role === "user" && !!message.content && !message.client_id;
}

// The bubbles the timeline adds for server pending rows: every waiting message,
// whichever device or CLI sent it, for every viewer. A row already on screen
// (a synced message or a local optimistic copy, by client id or by content)
// adds nothing, but two queued rows with the same text are two sends and both
// render; the real JSONL echo fills `seenContent` with the same
// normalized key, which is what drops the bubble. A delivered row renders as a
// plain message while serverPendingBubbleVisible says its echo is still coming.
export function serverPendingBubbles(
  pending: ServerPendingStatus | null | undefined,
  timeline: {
    seen: Set<string>;
    /** Each user text on screen that names no send of its own (echoesByWords), normalized, with the newest time it was said. */
    seenContent: Map<string, number>;
    local: Array<{ _id: string; _clientId?: string }>;
    newestServerTs: number;
    atLiveTail: boolean;
    normalize: (content: string) => string;
  },
) {
  const bubbles = [];
  for (const row of serverBubbleRows(pending)) {
    // Another session's message enters the transcript when the session takes
    // it, like any turn; until then it is nothing for the reader to act on.
    if (row.status !== "delivered" && isSessionMessage(row.content)) continue;
    if (!serverPendingBubbleVisible(row, timeline)) continue;
    const id = row.client_id;
    if (id && (timeline.seen.has(id) || timeline.local.some((m) => m._id === id || m._clientId === id))) continue;
    const norm = timeline.normalize(row.content);
    if (!norm) continue;
    // The same words said earlier are another message, not this one's echo. A
    // held row has no echo at all, and a released one none from before its
    // release. Other rows count from the send: a retry restarts deliverable_at,
    // and the first try's echo may already be on screen.
    const saidAt = row.status === "held" ? undefined : timeline.seenContent.get(norm);
    if (saidAt !== undefined && saidAt >= (row.queued ? deliverableAt(row) : row.created_at) - ECHO_SKEW_MS) continue;
    bubbles.push({
      _id: `serverpending_${row.message_id}`,
      role: "user" as const,
      content: row.content,
      timestamp: row.created_at,
      // Whoever sent it, so a teammate's queued message is not drawn as the viewer's.
      ...(row.from_user_id ? { from_user_id: row.from_user_id } : {}),
      ...(row.status === "delivered" ? {} : { _isOptimistic: true }),
      _serverPendingStatus: row.status,
      _recoveryContinue: isRecoveryContinueClientId(row.client_id),
    });
  }
  return bubbles;
}

// The conversation's pending row as the composer's delivery tracker sees it.
// getConversationPendingMessage falls back to the newest SETTLED row
// (delivered/cancelled) so a lagging transcript keeps its bubble; to the
// tracker that row is nothing in flight. Reading it as in flight raised
// "Disconnected · Cancel" (and an auto-resume) after every delivered message.
export function inFlightPending<T extends { status?: string; hold_reason?: string }>(pending: T | null | undefined): T | null {
  // No status: a viewer with only others' queued rows (no primary of their
  // own). Held: waiting on purpose (Stop and send, until the turn has stopped), nothing to deliver yet.
  // Unconfirmed: typed in and never seen to arrive, so it waits for a person's
  // resend on its bubble; nothing is in flight to recover by resuming.
  if (!pending || !pending.status || pending.status === "delivered" || pending.status === "cancelled" || pending.status === "held") return null;
  if (pending.status === "failed" && pending.hold_reason === UNCONFIRMED_DELIVERY_REASON) return null;
  return pending;
}

/** Why the daemon is holding this message back, when it said (retryMessage holdReason): a key to add, a dialog to answer. */
export function pendingMessageHoldReason(messageId: string, pending?: PendingLookup | null): string | undefined {
  return pendingRowHoldReason(serverPendingRowFor(messageId, pending));
}

/** The terminal rows a dialog hold was decided on, while the hold stands. */
export function pendingMessageHoldScreen(messageId: string, pending?: PendingLookup | null): string | undefined {
  const row = serverPendingRowFor(messageId, pending);
  return pendingRowHoldReason(row) ? row?.hold_screen : undefined;
}

/** A pending row's hold reason: set while the daemon holds it back on purpose, rather than working on it. */
export function pendingRowHoldReason(row: { status?: string; hold_reason?: string | null } | null | undefined): string | undefined {
  return row?.status === "pending" && row.hold_reason ? row.hold_reason : undefined;
}

export function pendingMessageReachedSession(messageId: string, pending?: PendingLookup | null): boolean {
  const row = serverPendingRowFor(messageId, pending);
  return !!row && (row.status === "injected" || row.status === "delivered");
}

/** Stop and send: the server holds this message until the turn it stops has ended. No machine has it to deliver before then. */
export function pendingMessageHeldForStop(messageId: string, pending?: PendingLookup | null): boolean {
  const row = serverPendingRowFor(messageId, pending);
  return row?.status === "held" && !!row.queued;
}

/** When a message could first be delivered: its send, or its release for one that was held. Every "late" clock, the bubble's and the composer's, starts here. */
export function deliverableAt(row: { created_at: number; deliverable_at?: number }): number {
  return Math.max(row.created_at, row.deliverable_at ?? row.created_at);
}

/** The same for a bubble, which knows its message's id and send time. */
export function pendingMessageDeliverableAt(messageId: string, sentAt: number, pending?: PendingLookup | null): number {
  return deliverableAt({ created_at: sentAt, deliverable_at: serverPendingRowFor(messageId, pending)?.deliverable_at });
}

/** Whether the server marked this submitted message unconfirmed (no echo arrived, or a later send bypassed it). */
export function pendingMessageUnconfirmed(messageId: string, pending?: PendingLookup | null): boolean {
  const row = serverPendingRowFor(messageId, pending);
  return !!row && row.status === "failed" && row.hold_reason === UNCONFIRMED_DELIVERY_REASON;
}

// - "queued":  the session is booting/resuming/connecting, parked, or idle and simply
//              hasn't taken the message yet → calm reassurance.
// - "in_turn": the agent is mid-turn (or a Stop and send is still stopping it), so the message waits for its next step (Claude
//              Code takes a typed-ahead message with the next tool result, or when the
//              turn ends). The bubble draws no line for it; the state exists so an
//              offline or struggling daemon can still say so (withDaemonHealth).
// - "stuck":   agent idle/gone past a grace and still hasn't taken the message, or a
//              booting session still not processing past a generous boot budget, OR a
//              kill & restart is already in flight → show the restart bar.
// - "none":    the message already reached an agent that is not mid-turn (durable
//              delivery proof), or is still within a grace window → show nothing.
export function pendingBannerState(
  agentStatus: LiveAgentStatus | undefined,
  opts: { retryEligible: boolean; restartInFlight: boolean; idleGraceElapsed: boolean; bootGraceElapsed: boolean; messageReachedSession: boolean; unconfirmed?: boolean; cloudPlacing?: boolean; queuedToStart?: boolean; heldForStop?: boolean },
): PendingBannerState {
  // Durable, server-persisted proof the message physically landed in the session's pane
  // (pending_messages → "injected"/"delivered"; the daemon resets it to "pending" if the
  // session dies, so it's only set while a live session genuinely holds the message). This
  // is authoritative even when the live agent_status is UNKNOWN — a disconnected session, a
  // non-"active" conversation, or an older CLI that doesn't report agent_status all surface
  // as undefined, which would otherwise escalate straight to the alarming kill & restart.
  // Delivery proof trumps a missing heartbeat: never alarm about a message we know arrived.
  const midTurn = isActiveAgentStatus(agentStatus);
  if (opts.messageReachedSession) return midTurn ? "in_turn" : "none";
  // Waiting in the work queue: no agent exists, so nothing is late and nothing
  // is delivering, and a restart would start it past the queue. However long it
  // waits, the message goes in when the queue starts the session.
  if (opts.queuedToStart) return "waiting_to_start";
  if (opts.restartInFlight) return "stuck";
  // Stop and send, before the stop has landed: held on purpose, so never late
  // and never a restart, whatever the agent's status reads.
  if (opts.heldForStop) return "in_turn";
  // The server already confirmed this submitted send never echoed (or was
  // bypassed by a later send): surface it loudly with Resend right away, even
  // while another turn is running, instead of mislabeling it as queued.
  if (opts.unconfirmed) return "stuck";
  // Agent alive and mid-turn: the daemon pastes the message into Claude Code's
  // type-ahead box and the agent takes it at its next step. Never a kill &
  // restart (that would discard live work).
  if (midTurn) return "in_turn";
  if (!opts.retryEligible) return "none";
  // The session has no agent yet: a laptop is still preparing its cloud host,
  // and the placement strip above names the host, the step and the time. No
  // agent exists to kill and restart, and the message starts with it.
  if (opts.cloudPlacing) return "none";
  // A live-but-still-booting session reassures rather than alarms: the daemon injects
  // the pending message and flips to "working" once the pane is ready. Only a session
  // still not processing well past a generous boot budget is genuinely stuck.
  if (isBootingAgentStatus(agentStatus)) return opts.bootGraceElapsed ? "stuck" : "queued";
  // Alive-but-parked (dormant/waiting/done): the pane heartbeats, delivery is a
  // normal daemon pass away. Reassure, and only alarm past the boot budget.
  if (isAliveIdleStatus(agentStatus)) return opts.bootGraceElapsed ? "stuck" : "queued";
  // Idle, or no live status at all (disconnected session, non-"active" conversation,
  // older CLI). This is the only branch with real evidence of a problem, but the
  // evidence is weak — an idle pane is also the ordinary state a message is delivered
  // into. So it reassures first, exactly like the booting and parked branches, and
  // alarms only once the grace has passed with the message still unclaimed.
  return opts.idleGraceElapsed ? "stuck" : "queued";
}

// Layered on top of pendingBannerState by the bubble. pendingBannerState judges
// the SESSION (booting, busy, idle, gone); this judges the DAEMON that carries
// the message. When the daemon is offline, quiet, freshly restarted, under load
// or behind on sync, a pending message is late because of the daemon — so say
// that, instead of "hasn't reached the agent" plus a kill & restart that would
// itself have to travel through the struggling daemon. A restart the user has
// already clicked keeps its progress UI: the daemon note must not paper over an
// action in flight.
export type PendingDeliveryState = PendingBannerState | "daemon";

export function withDaemonHealth(
  state: PendingBannerState,
  opts: { daemonDegraded: boolean; restartInFlight: boolean },
): PendingDeliveryState {
  if (state === "none" || state === "waiting_to_start" || opts.restartInFlight) return state;
  return opts.daemonDegraded ? "daemon" : state;
}
