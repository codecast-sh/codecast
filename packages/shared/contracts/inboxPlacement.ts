// Placing an inbox row: the wake and pin inputs of classifyWorkState read off
// the row (rowWakeInputs: the wakes the system can stand behind, with the
// server-seen park rowParkedWakeLive, and whether a turn opened after the
// row's pin, rowPinPredatesTurn), the row's placement (placeProjectableRow),
// the instants that placement can flip (rowLiveDeadlines), and the whole
// projection in one call (projectInbox). placeProjectableRow,
// cast sessions and the needs-input push all take the wake inputs from here,
// so the inbox, the CLI and the push agree.
//
// Imported by path (@codecast/shared/contracts/inboxPlacement), never through
// the contracts barrel: the barrel is on the CLI's boot graph
// (bench/bootGraph.guard.test.ts), and no CLI command places inbox rows.
//
// PURE isomorphic code, like inboxProjection.ts.
import { threadStateAskRow, threadStateRows } from "./threadState";
import { AGENT_IDLE_GRACE_MS, DORMANT_CLAIM_TTL_MS, HEARTBEAT_ALIVE_MS, STATUS_TRUST_TTL_MS } from "./agentStatus";
import { isLoopFresh, LOOP_OVERDUE_GRACE_MS } from "./loopState";
import { openTasksVouchForWaiting } from "./openTasks";
import { isHostedAgentType } from "./agentClients";
import { isClosedRow, isFireAndForgetHidden, type FireAndForgetRow } from "./closedSession";
import { machineWaitEnds, RECORDS_KEPT_NOTE, rowMachineWaitHeld, terminalHoldStallsAt, type MachineWaitRow } from "./machineWait";
import {
  agentAnswersRow,
  childProducingAt,
  computeFold,
  digestProjection,
  emptyInboxTally,
  isSettleVerdictCurrent,
  placeInboxRow,
  rideLeadPlacements,
  rowLastTurnAllowsPark,
  rowHeartbeatAliveAt,
  selectWorkingSet,
  userRestOf,
  type InboxBucket,
  type InboxPlacement,
  type InboxTally,
  type InboxTruncation,
  type LiveFactsRow,
  type ProjectableInboxRow,
  type ViewerRef,
  type WorkingSetWindow,
  type WorkStateInput,
} from "./inboxProjection";
import { SUBAGENT_TOOL_CALL_CAP_MS, rowToolCallOpenAt } from "./subagentProducing";

// How long a server-seen "wait" or "run" (conversations.parked_wake_kind)
// vouches for a quiet session: a wait settles on a webhook or a job that can be
// lost, and a run can hang with a live pid or run out of resumes, so neither
// stamp may park a row forever. A task blocker is exact, so it has no TTL (rowParkedWakeLive).
export const PARKED_WAKE_TTL_MS = 72 * 60 * 60 * 1000;

// Every instant at which one of the row's time terms crosses its threshold
// (design C2): the idle grace on activity and on the status change, the
// heartbeat window (which also ends an open-task vouch), the trust TTL, the
// daemon and production deadlines, and an armed loop going overdue. The server's time flip
// and the replica's recompute scheduler both read this list, so a deadline
// cannot exist on one side only.
export function rowLiveDeadlines(row: LiveFactsRow): Array<number | null> {
  const u = row.updated_at;
  const toolAt = rowToolCallOpenAt(row);
  return [
    u + AGENT_IDLE_GRACE_MS,
    // An open tool call no longer counting as work on a row with no status (isSessionIdle).
    toolAt != null ? toolAt + SUBAGENT_TOOL_CALL_CAP_MS : null,
    u + HEARTBEAT_ALIVE_MS,
    u + STATUS_TRUST_TTL_MS,
    row.agent_status_updated_at != null ? row.agent_status_updated_at + AGENT_IDLE_GRACE_MS : null,
    row.last_heartbeat != null ? row.last_heartbeat + HEARTBEAT_ALIVE_MS : null,
    row.daemon_alive_until ?? null,
    row.producing_until ?? null,
    row.child_asking_until ?? null,
    row.inbox_snoozed_until ?? null,
    row.loop_state?.status === "armed" ? row.loop_state.wakeup_at + LOOP_OVERDUE_GRACE_MS : null,
    // A bare dormant claim outliving its trust (placeProjectableRow).
    u + DORMANT_CLAIM_TTL_MS,
    // A server-seen wake stamp outliving its trust (placeProjectableRow).
    u + PARKED_WAKE_TTL_MS,
    // A pin outliving its hold over a machine that does not serve it (rowMachineWaitHeld).
    machineWaitEnds(row),
    // A message its terminal has not taken becoming the person's (sendHeldReason).
    terminalHoldStallsAt(row),
    // A stop no recovery pass came back to (rowRecoveryWaits).
    row.recovery_until ?? null,
  ];
}

// A server-seen park (parked_wake_kind) still vouched for, by what can go
// wrong with each kind. "blocker", an open task on the held task's
// blocked_by, is recomputed on every task write, so it is exact. "wait" (a PR,
// decision or time wait) rests on a webhook or a job that can be lost, so it
// counts only for PARKED_WAKE_TTL_MS of quiet. "run" executes on whatever
// machine took it, whose daemon resumes its runner, and the run's end resumes
// the spawner whether its pane lives or not, so the session's own heartbeat
// says nothing about the run (a parked pane exits or hibernates, ct-112910);
// a machine that is off holds the run live until it returns.
// Since a hung runner is never resumed and a runner that keeps dying runs out
// of resumes, it counts only for PARKED_WAKE_TTL_MS of quiet. "worker", a fleet worker
// still holding its slot, ends by its own declaration or a drain's at-rest
// check, and a worker whose machine died is seen only at the next drain, so it
// counts for PARKED_WAKE_TTL_MS of quiet, as a wait does. "priority", a
// priority's own session whose priority the person set aside or snoozed, and
// "priority_rest", one whose priority went quiet or is evaluating with a check
// ahead, are recomputed on every write to that sleep and by the scheduled wake
// that ends it, so they are exact, as a blocker is.
// "spawn", an armed `--spawn` trigger the session created, whose runs report to
// it, is recomputed on every write to that trigger, so it is exact too.
// "worker_rest", a worker asleep behind an armed trigger into it, is recomputed
// on every write to that trigger, so it is exact where a held slot is not.
export function rowParkedWakeLive(row: Pick<ProjectableInboxRow, "parked_wake_kind" | "updated_at">, epoch: number): boolean {
  const quiet = epoch - row.updated_at < PARKED_WAKE_TTL_MS;
  switch (row.parked_wake_kind) {
    case "blocker":
    case "priority":
    case "priority_rest":
    case "worker_rest":
    case "spawn": return true;
    case "worker":
    case "wait":
    case "run": return quiet;
    default: return false;
  }
}

/** A park stamp by what it waits on: the "_rest" kinds differ only in how long they are trusted. */
export const parkKindOf = (kind: string | null | undefined) => (kind === "priority_rest" ? "priority" : kind === "worker_rest" ? "worker" : kind);

// How much later than the pin a person's message must be to take the pin down
// (convex lib/userSend personTurnAnswersPinPatch): the message's time is the
// machine's clock and the pin's the server's, and a daemon can sync the message
// the agent answered by pinning after the pin. Taking the pin down is not
// trusting it: the classifier compares strictly (rowPinPredatesTurn).
export const PIN_TURN_SLACK_MS = 10_000;

// A turn opened after the pin was written (WorkStateInput.pinPredatesTurn).
// Strict, as the daemon compares: a send delivered seconds after a done pin
// opened a turn the pin never answered. A row with no last_turn_at (no turn
// since the stamp existed) falls back to pinPredatesUserMessage.
export function rowPinPredatesTurn(row: Pick<ProjectableInboxRow, "last_turn_at" | "thread_state_at" | "pin_predates_user_message"> & { last_user_message_at?: number | null }): boolean {
  if (row.last_turn_at != null) return row.last_turn_at > (row.thread_state_at ?? 0);
  return row.pin_predates_user_message ?? pinPredatesUserMessage(row);
}

// A turn a machine opened (a worker's report, a scheduled task, another
// session's message, a background task's completion) that ended with no new
// pin keeps the dormant or done pin: it carries over that turn unless the
// turn's own settle verdict says it asks the person. A person's message takes
// the pin down when it lands (personTurnAnswersPinPatch), so only machine
// turns reach here. The pin's time is the server's clock and the turn's the
// machine's, and a harness notice lands milliseconds after the pin (jx7csbw:
// 84ms), so the carry holds in either order: pin before the turn or after it. A
// legacy row with no last_turn_at carries nothing. A verdict with no stamp is
// a replica row's, which the server ships only while current.
export function rowPinCarried(row: Pick<ProjectableInboxRow, "last_turn_at" | "thread_state_at" | "thread_state_status"> & { last_turn_origin?: string | null; settle_verdict?: string | null; settle_verdict_at?: number | null; updated_at?: number | null }): boolean {
  if (row.last_turn_origin !== "machine" || row.last_turn_at == null) return false;
  if (row.thread_state_status !== "dormant" && row.thread_state_status !== "done") return false;
  const current = row.settle_verdict_at == null || isSettleVerdictCurrent({ settle_verdict_at: row.settle_verdict_at, updated_at: row.updated_at ?? 0 });
  return !(row.settle_verdict === "needs_input" && current);
}

// The pin is not the agent's word on the latest turn: a turn opened after it
// (rowPinPredatesTurn) and the pin did not carry over it (rowPinCarried).
export function rowPinStale(row: Parameters<typeof rowPinPredatesTurn>[0] & Parameters<typeof rowPinCarried>[0]): boolean {
  return rowPinPredatesTurn(row) && !rowPinCarried(row);
}

// The session declared a block on its latest turn. A blocked pin from before a
// later turn (its owner answered, and it took that turn without pinning again)
// is no longer its word, so the wait routes and notices do not re-send it.
export function declaredBlocked(row: DeclaredPin): boolean {
  return declaredStatus(row) === "blocked";
}
type DeclaredPin = { thread_state_status?: string | null; last_turn_at?: number | null; thread_state_at?: number | null; last_user_message_at?: number | null };
/** The status the session pinned on its latest turn; null when the pin is from before it. */
export function declaredStatus(row: DeclaredPin): string | null {
  return rowPinPredatesTurn({ last_turn_at: row.last_turn_at ?? null, thread_state_at: row.thread_state_at ?? null, last_user_message_at: row.last_user_message_at ?? null, pin_predates_user_message: undefined }) ? null : row.thread_state_status ?? null;
}

// The fallback for a row with no last_turn_at: the newest user-role message
// came more than LEGACY_PIN_SLACK_MS after the pin. That timestamp also moves
// on tool results (the pin's own `cast state` result lands milliseconds after
// it), hence the slack. Inbox rows carry the answer
// (pin_predates_user_message, computed in enrichInboxSessionRow), never the
// timestamp, which changes on every tool call; readers of the conversation
// doc (cast sessions, the push, the server placement) compute it here.
export const LEGACY_PIN_SLACK_MS = 60_000;
export function pinPredatesUserMessage(conv: { last_turn_at?: number | null; last_user_message_at?: number | null; thread_state_at?: number | null }): boolean {
  return conv.last_turn_at == null && conv.last_user_message_at != null && conv.last_user_message_at > (conv.thread_state_at ?? 0) + LEGACY_PIN_SLACK_MS;
}

// The wakes the system can stand behind (WorkStateInput.verifiedWake). Trigger
// and loop homes are counted raw here (not gated on `park`): a human who spoke
// last starts a turn that re-derives the status anyway, and the question is
// only whether SOMETHING will wake the session. A hosted conversation's
// routine never parks it (rowArmedHomes), so its trigger counts for nothing.
// A child still producing (a --subagent worker the session waits on) is a
// wake too: its result is the next turn. So is a park the server sees
// (parked_wake_kind): a live workflow run the session spawned, an open
// blocker on the task it holds, or a wait (rowParkedWakeLive).
export function rowVerifiedWake(
  row: Pick<ProjectableInboxRow, "armed_trigger_kind" | "agent_type" | "parked_wake_kind" | "updated_at" | "producing_until" | "loop_state" | "open_tasks" | "open_tasks_at" | "last_heartbeat">,
  epoch: number,
): boolean {
  const loop = row.loop_state;
  return (
    (!isHostedAgentType(row.agent_type) && (row.armed_trigger_kind ?? "none") !== "none") ||
    rowParkedWakeLive(row, epoch) ||
    childProducingAt(row, epoch) ||
    (!!loop && loop.status === "armed" && isLoopFresh(loop, epoch)) ||
    openTasksVouchForWaiting(row.open_tasks_at, row.open_tasks?.length ?? 0, rowHeartbeatAliveAt(row, epoch))
  );
}

type StoppedRow = { pending_api_error?: boolean | null; pending_api_error_kind?: string | null; recovery_until?: number | null; session_error?: string | null; last_turn_origin?: string | null };

const accountStopped = (row: StoppedRow) => row.pending_api_error === true && (row.pending_api_error_kind === "limit" || row.pending_api_error_kind === "auth");

/** The pin's "You:" line: what the agent asks of the person. */
export const pinAsksPerson = (row: { thread_state?: string | null }) => !!row.thread_state && !!threadStateAskRow(threadStateRows(`.\n${row.thread_state}`));

/** The pin asks something of the person and only machines have opened turns
 *  since: a blocked pin's ask, or any pin's when the account refused that turn
 *  and the agent never took it. One of those turns can be the answer of the
 *  role that holds the ask (convex lib/roleRouteUp roleWroteSincePin). */
export function pinAskStands(row: StoppedRow & { thread_state?: string | null; thread_state_status?: string | null }): boolean {
  return row.last_turn_origin === "machine" && (row.thread_state_status === "blocked" || accountStopped(row)) && pinAsksPerson(row);
}

/** Its machine is kept for its records, so nothing continues the stop until that ends. */
export const rowKeptForRecords = (row: Pick<StoppedRow, "session_error">): boolean => row.session_error === RECORDS_KEPT_NOTE;

/** Codecast continues this stopped session by itself: the recovery pass wrote
 *  when it looks again (convex lib/recoveryWait.ts), and that time is ahead.
 *  On a machine kept for its records it waits for that to end, unless the
 *  turn that was cut off was a person's. */
export function rowRecoveryWaits(row: StoppedRow, epoch: number): boolean {
  return accountStopped(row) && ((row.recovery_until ?? 0) > epoch || (rowKeptForRecords(row) && row.last_turn_origin === "machine"));
}

// conversations.start_queue_key: set while the session waits in the work queue
// (convex/workQueue.ts). Only the wake inputs read it.
export type QueueRow = { start_queue_key?: number | null };

/** Why the row's queued message waits on the person, or null: a screen only
 *  they can clear, or a settled agent whose terminal has not taken it for so
 *  long that only a restart will (terminalHoldStallsAt). A running turn outranks
 *  both: the screen the hold read has moved on. */
export function sendHeldReason(row: MachineWaitRow, trustedStatus: string | null | undefined, epoch: number): string | null {
  if (!row.has_pending_messages) return null;
  if (!row.send_held) {
    const settled = trustedStatus === "idle" || trustedStatus === "done" || trustedStatus === "dormant";
    return settled && epoch >= (terminalHoldStallsAt(row) ?? Infinity) ? row.pending_hold_reason! : null;
  }
  return trustedStatus === "working" || trustedStatus === "thinking" || trustedStatus === "compacting" ? null : row.send_held;
}

export type WakeInputs = Pick<WorkStateInput, "machineQueued" | "limitWait" | "recoveryWait" | "stoppedAfterDone" | "personAsk" | "verifiedBlockWait" | "verifiedWake" | "parkedWakeLive" | "prioritySleep" | "pinPredatesTurn" | "pinSpeaks" | "dormantClaimExpired" | "startQueued" | "machineWaitHeld" | "sendHeld">;

// The wake and pin inputs of classifyWorkState, from the row. Every caller
// (placeProjectableRow, cast sessions, the needs-input push) takes them from
// here, so the inbox, the CLI and the push agree. `agentStatus` is the
// trusted status; `childProducing` is a caller's own read of a producing
// child (the inbox reads it off the row). dormantClaimExpired: a live dormant
// claim (the daemon's, or a fresh dormant pin speaking over a settled idle)
// with no verified wake, quiet past DORMANT_CLAIM_TTL_MS.
export function rowWakeInputs(
  row: Parameters<typeof rowVerifiedWake>[0] & Pick<ProjectableInboxRow, "last_turn_at" | "thread_state_at" | "thread_state_status">
    & Partial<Pick<ProjectableInboxRow, "pin_predates_user_message" | "pending_api_error" | "pending_api_error_kind" | "recovery_until" | "session_error" | "settle_ask" | "thread_state" | "last_turn_allows_park" | "last_message_preview" | "last_user_message" | "last_turn_origin" | "settle_verdict" | "settle_verdict_at">> & QueueRow & MachineWaitRow,
  status: { trusted: string | null | undefined; raw: string | null | undefined },
  epoch: number,
  childProducing = false,
): WakeInputs {
  const current = isSettleVerdictCurrent(row) && (row.settle_verdict_at ?? 0) >= (row.thread_state_at ?? 0);
  const verifiedWake = childProducing || rowVerifiedWake(row, epoch);
  const pinAsks = () => pinAsksPerson(row);
  const machineQueued = row.pending_since != null && row.person_waiting_since == null;
  // The classifier said the agent stopped with its own work left. A verified
  // wake resumes that work, so the hint leaves a dormant pin carried. An ask
  // that only lacks its need may be a real question, so it does not.
  const resumeHint = current && row.settle_verdict === "needs_input" && !!row.settle_ask?.stalled && !row.settle_ask.need;
  const carried = rowPinCarried(row) ||
    (resumeHint && verifiedWake && row.thread_state_status === "dormant" && !pinAsks() && rowPinCarried({ ...row, settle_verdict: null }));
  const pinPredatesTurn = rowPinPredatesTurn(row) && !carried;
  // A carried pin speaks over the daemon's idle too: the daemon reports idle
  // after any turn the agent did not re-pin, and that turn was a machine's.
  const pinSpeaks = status.trusted === "idle" && (carried || (status.raw === "working" && row.last_turn_at != null && !pinPredatesTurn));
  const personAsk = (current && row.settle_verdict === "needs_input" && !!row.settle_ask?.need) ||
    (machineQueued && !pinPredatesTurn && row.thread_state_status === "blocked" && pinAsks());
  // An ask the person has not answered outlasts the stop: a machine's turn since the pin is no answer.
  // Finished, then a machine's message opened a turn the account refused, and nobody continues it.
  const stoppedAfterDone = accountStopped(row) && !((row.recovery_until ?? 0) > epoch) && row.thread_state_status === "done" && carried && !personAsk && !pinAsks();
  const recoveryWait = !stoppedAfterDone && rowRecoveryWaits(row, epoch) && !personAsk && !((!pinPredatesTurn || row.last_turn_origin === "machine") && pinAsks());
  const claim = status.trusted === "dormant" || (pinSpeaks && row.thread_state_status === "dormant");
  return {
    verifiedWake,
    machineQueued,
    // An automatic tick can itself hit the limit. Its untyped resume hint
    // doesn't cancel the wake. A person's turn or a real question still wins.
    recoveryWait,
    stoppedAfterDone,
    limitWait: recoveryWait || (row.pending_api_error_kind === "limit" && verifiedWake &&
      (!pinPredatesTurn || (row.last_turn_origin === "machine" && !row.pin_predates_user_message &&
        current && !!row.settle_ask && !row.settle_ask.need)) &&
      row.thread_state_status === "dormant" && !pinAsks()) ||
      // Never pinned (jx70msm6): a machine's turn hit the limit and the check
      // found nothing for the person, so the wake that stands runs it again.
      (row.pending_api_error_kind === "limit" && verifiedWake && !row.thread_state_status &&
        row.last_turn_origin === "machine" && current && row.settle_verdict === "machine_wait"),
    // A stalled verdict may also file as needs_input but has no human need.
    personAsk,
    verifiedBlockWait: verifiedWake && row.thread_state_status === "blocked" &&
      !!row.thread_state && !!row.thread_state_at && row.settle_verdict === "machine_wait" &&
      // Judged after the pin and told whose answer each card waits for, so a "You:" line that names a colleague's card does not hold it.
      current,
    // Like every structural park, only while the machine delivered the last
    // turn: a person who spoke last reads the answer under Done.
    // A worker at rest does not reopen what the agent declared done.
    parkedWakeLive: rowParkedWakeLive(row, epoch) && rowLastTurnAllowsPark(row) &&
      !(parkKindOf(row.parked_wake_kind) === "worker" && row.thread_state_status === "done" && !pinPredatesTurn),
    // The person put the session's priority to sleep: a snooze of their own,
    // which a person's turn ends as a send ends a snooze. A priority resting on
    // the system's word ("priority_rest") is only a wake: an ask still surfaces.
    prioritySleep: row.parked_wake_kind === "priority" && rowLastTurnAllowsPark(row),
    pinPredatesTurn,
    pinSpeaks,
    dormantClaimExpired: claim && !verifiedWake && epoch - row.updated_at >= DORMANT_CLAIM_TTL_MS,
    // Waiting in the work queue: no process yet, and the queue's drain starts it.
    startQueued: row.start_queue_key != null,
    machineWaitHeld: rowMachineWaitHeld(row, pinPredatesTurn, epoch),
    sendHeld: sendHeldReason(row, status.trusted, epoch) !== null,
  };
}

// The structural parks a row's facts stand behind: a standing or once trigger
// that injects into it, or a fresh /loop wakeup. Each holds only while the
// machine delivered the last turn, and a hosted conversation's routine never
// parks it (its answers file like any turn).
export function rowArmedHomes(
  row: Pick<ProjectableInboxRow, "armed_trigger_kind" | "loop_state" | "agent_type" | "last_turn_allows_park" | "last_message_preview" | "last_user_message">,
  epoch: number,
): { armedTriggerHome: boolean; armedOnceTriggerHome: boolean; armedLoopHome: boolean } {
  const park = rowLastTurnAllowsPark(row);
  const kind = row.armed_trigger_kind ?? "none";
  const hosted = isHostedAgentType(row.agent_type);
  const loop = row.loop_state;
  return {
    armedTriggerHome: kind === "standing" && park && !hosted,
    armedOnceTriggerHome: kind === "once" && park && !hosted,
    armedLoopHome: !!loop && loop.status === "armed" && isLoopFresh(loop, epoch) && park,
  };
}

// The one row → placement adapter: builds the InboxPlacementInput from
// replicated fields and runs the shared placeInboxRow. The server's
// placeConversationRow and every replica surface delegate here, so a rule can
// never exist on one side only.
export function placeProjectableRow(
  row: ProjectableInboxRow & QueueRow & FireAndForgetRow,
  asking: boolean,
  epoch: number,
): InboxPlacement {
  const placed = placeInboxRow({
    agentStatus: row.agent_status ?? undefined,
    isIdle: !!row.is_idle,
    awaitingInput: !!row.awaiting_input,
    hasPending: !!row.has_pending_messages,
    isUnresponsive: !!row.is_unresponsive,
    messageCount: row.message_count ?? 0,
    killed: !!row.inbox_killed_at,
    snoozed: !!row.inbox_snoozed_until && row.inbox_snoozed_until > epoch,
    snoozeDue: !!row.inbox_snoozed_until && row.inbox_snoozed_until <= epoch,
    userRest: userRestOf(row),
    ...rowArmedHomes(row, epoch),
    childProducing: childProducingAt(row, epoch),
    settleVerdict: isSettleVerdictCurrent(row as { settle_verdict_at?: number | null; updated_at: number }) ? (row.settle_verdict ?? null) : null,
    declaredStatus: row.thread_state_status ?? null,
    ...rowWakeInputs(row, { trusted: row.agent_status, raw: row.raw_agent_status ?? row.agent_status }, epoch),
    sessionBoundary: row.agent_status_boundary === true,
    pendingApiError: row.pending_api_error === true,
    sessionError: !!row.session_error,
    dismissed: !!row.inbox_dismissed_at,
    stashed: !!row.inbox_stashed_at,
    pinned: !!row.inbox_pinned_at,
    closed: isClosedRow(row),
    isAnchor: !!row.anchor_id,
    // A person's send still in the queue counts already: the turn's own stamp
    // waits for the transcript, since it names who the running turn acts for.
    personTurn: row.last_turn_origin === "person" || row.person_waiting_since != null,
    asking,
    agentAnswers: agentAnswersRow(row),
    ownerHanded: agentAnswersRow(row) && row.owner_told === true,
  });
  // Fire and forget: a session under its birth hide that would sit on a shelf
  // (stashed, or retired once live) is in no list at all (fireAndForget.ts).
  return isFireAndForgetHidden(row) && (placed.bucket === "stashed" || placed.bucket === "dismissed") ? { ...placed, bucket: "hidden" } : placed;
}

// ── The whole projection in one call (design C5/C6) ─────────────────────────

// Inputs a replica derives outside the row (never stored on it): the asking
// flag — own open prompt, pending `cast decide`, or a child's open ask.
export type InboxProjectionInputs = {
  asking?: (id: string) => boolean;
  /** Whose inbox: the owners model's nested and escalated seats are theirs alone. */
  viewer?: ViewerRef;
};

// Membership, fold, placement, tallies and digest over a replica's rows at one
// epoch. The show-old view key does not enter the computation — it names which
// tally is the headline (`shown` vs `shown + folded`); both are always
// returned so a toggle costs no recompute. Hidden-bucket rows enter `entries`
// and the digest but never the tallies.
export function projectInbox<Row extends ProjectableInboxRow>(
  rows: Iterable<Row>,
  epoch: number,
  overlays?: InboxProjectionInputs,
): {
  entries: Array<readonly [string, InboxBucket, boolean]>;
  placements: Map<string, InboxPlacement & { below_fold: boolean }>;
  tally: { shown: InboxTally; folded: InboxTally };
  set_digest: string;
  truncated: InboxTruncation[];
  /** Each member's windows — the compare drops a member whose every window
   *  overflowed (C6), so it needs the selection's view of the row. */
  windows: Map<string, WorkingSetWindow[]>;
} {
  const { members, truncated } = selectWorkingSet(rows, epoch, overlays?.viewer);
  const { belowFold } = computeFold(members, overlays?.viewer);
  const entries: Array<readonly [string, InboxBucket, boolean]> = [];
  const placements = new Map<string, InboxPlacement & { below_fold: boolean }>();
  const windows = new Map<string, WorkingSetWindow[]>();
  const tally = { shown: emptyInboxTally(), folded: emptyInboxTally() };
  for (const [id, m] of members) {
    const asking = overlays?.asking?.(id) ?? false;
    placements.set(id, { ...placeProjectableRow(m.row as ProjectableInboxRow, asking, epoch), below_fold: belowFold.has(id) });
    windows.set(id, m.windows);
  }
  // Every member placed on its own facts first, then riders take their lead's
  // place (rideLeadPlacements); the entries and the tally read the final map.
  rideLeadPlacements(placements, (id) => members.get(id)?.row);
  for (const [id, p] of placements) {
    entries.push([id, p.bucket, p.below_fold]);
    if (p.bucket !== "hidden") (p.below_fold ? tally.folded : tally.shown)[p.bucket]++;
  }
  return { entries, placements, tally, set_digest: digestProjection(entries), truncated, windows };
}
