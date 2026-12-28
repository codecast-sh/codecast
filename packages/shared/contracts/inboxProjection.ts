// The inbox projection: ONE pure placement function, one bucket alphabet and one
// digest, shared by the Convex overlay (sessionsLiveness / teamSessionsLiveness),
// the CLI inbox (inboxForCLI) and every client that renders or verifies the
// inbox. See docs/architecture/sync-convergence.md (C3, C8).
//
// PURE isomorphic code: no Node or DOM APIs, no BigInt, so the Convex runtime,
// the daemon, the browser and React Native all run the same bytes.
import { ACTIVE_AGENT_STATUSES, AGENT_IDLE_GRACE_MS, HEARTBEAT_ALIVE_MS, trustedAgentStatus } from "./agentStatus";
import { SUBAGENT_TOOL_CALL_CAP_MS, rowToolCallOpenAt, toolCallIsWork } from "./subagentProducing";
import { isMachineDeliveredMessage, isSessionMessage } from "./machineMessages";
import { isRecoveryContinueClientId } from "./apiErrorBanner";
import type { LoopState } from "./loopState";
import { openTasksVouchForWaiting } from "./openTasks";
import { isHostedAgentType } from "./agentClients";
import { closeHeldByAsk, closeWakeFields, type ClosedFields } from "./closedSession";
import { doneClaimRefuted, type WorkState } from "./workState";
import { isUnservedSession, type MachineWaitRow } from "./machineWait";
import { runsInParentProcess, type RunsInParentFacts } from "./runsInParent";
import { isNoiseTitle, type InboxRowIdentity, type RunLogIdentity, isRunLog, isNestedIdentity, isOrphanOrSubagent, type RollupRow, rollupParentIdOf, stashRideLeadOf, asksOffStashRide, underOwnersModel, type OwnersModelRow, waitReachedPeople, agentAnswersRow, finishedChild, type FinishedChildFacts } from "./inboxMembership";
// Field ownership (design C1): which channel writes which row field.
export * from "./inboxFields";
// Membership identity (subagents, rollups, stacked asks).
export * from "./inboxMembership";
// The activity line under a session row.
export * from "./activityLine";
export * from "./machineWait";

// ── Buckets ──────────────────────────────────────────────────────────────────

// The mutually exclusive placements. Order here is presentation order for a
// tally, not precedence — precedence is the rule list in placeInboxRow.
export const INBOX_BUCKETS = [
  "questions",
  "pinned",
  "new",
  "needs_input",
  "done",
  "dormant",
  "working",
  "idle",
  "snoozed",
  "stashed",
  "dismissed",
  "hidden",
] as const;

export type InboxBucket = (typeof INBOX_BUCKETS)[number];

export type InboxTally = Record<InboxBucket, number>;

export function emptyInboxTally(): InboxTally {
  const t = {} as InboxTally;
  for (const b of INBOX_BUCKETS) t[b] = 0;
  return t;
}

// Every cap the inbox scan can hit, named so a truncated payload says so
// instead of silently returning a smaller set (design C2).
export const INBOX_TRUNCATION_KINDS = [
  "recent",
  "pinned",
  "dismissed",
  "snoozed",
  "stashed",
  "owned",
  "adopted",
  "nested",
  "escalated",
  "members",
  "member_rows",
  "foreign_scan", "live_pool", "child_probe",
] as const;

export type InboxTruncation = (typeof INBOX_TRUNCATION_KINDS)[number];

// Bumped on ANY behavior change to the shared computation (membership, fold,
// placement, digest). The golden fixtures assert their hash against it, and a
// client compares only when the payload's `v` equals its own constant — a
// deploy skew window becomes silence plus a metric, never a heal storm (C6).
// v2: digest over (id, bucket, below_fold) triples; the shared working-set
// selection and fold; `as_of` removed from the envelope.
// v3: an agent-team teammate rides its present lead's bucket and fold
// (rideLeadPlacements), so the team files as one group everywhere.
// v7: agent_status_boundary and turn_completed_at join the facts — a settle
// produced by a resume, a clear or a manual compact carries no verdict of its
// own, and a settle names the turn it belongs to (ct-49533).
// v8: every placed row carries a sort time inside its bucket, one stamp per
// class plus a creation grace, so order inside a section is the same on the
// server, on web and on mobile (ct-49550).
// v9: a process that exits after the agent declared done files under done,
// not needs_input (isExitAfterDone): the ordinary end of a headless trigger
// run is not a death a human must read.
// v10: assignment decides whose inbox a session is in. The owned window holds
// its seat on the owner row alone (no recency, no status gate), and a session
// whose owner set excludes the viewer leaves the viewer's inbox even though
// their account runs it (isAssignedAwayFromViewer).
// v11: a role's sessions are the role's to triage (org-roles-run-work.md R1).
// A session under a role rides the role's standing session and leaves the
// person's needs input (isUnderRole); the standing session surfaces from
// hidden once something rides it; an escalated session stands alone in needs
// input until it is handed back.
// v12: an escalation reaches the person through the role (org-roles-run-work
// .md R1, revised). A child the role escalated keeps riding the role, and the
// ride lifts the role's standing session into needs input with the child's
// line on it (roleEscalationsOf); only a `direct` escalation, or the person's
// own gesture, makes the child a card of its own.
// v13: a filed row (pinned, dismissed, stashed, snoozed) is not recent
// material; its own window decides its seat (isFiled). A stashed agent keeps
// running, so its activity stamp stays fresh, and on a busy account the
// recent window's 200 seats went to stashed rows: every plain settled row
// older than two days was cut from the set instead of folded, and the show
// old toggle had nothing to show.
// v14: escalation is gone (org-staffing.md S28). A request travels up the
// reporting line as ordinary messages and the role that reports to a person
// raises it in its own standing thread, so a role's card files by its own
// facts like any session: blocked or waiting in needs input, asking in
// questions. A standing session that asks (a `cast decide` in its thread) is
// no longer hidden by the anchor rule. Nothing lifts a lead for its hands.
// v15, v16: a fresh start held NEW for its first half hour (v16: only while
// working). v17 removes it again, so placement equals v14: holding a just
// started session in view is a moment of web presentation, not a placement.
// v18: a dormant row sorts by when it parked, oldest first, not by its wake.
// v19: a hosted conversation settles the moment its engine says so, with no
// idle grace (isSessionIdle), so a finished answer files under done at once.
// v20: a hosted conversation's armed routine never parks it as dormant: each
// run's answer files as done or needs_input like any other turn.
// v21: a child's ask lifts its parent only until child_asking_until: a parent
// whose asking child's heartbeat aged out leaves QUESTIONS on the replica at
// the instant it does on the server.
// v22: a workflow run's own log (isRunLog) is never an inbox member.
// v23: a standing session whose live work is a nested subagent (child_live)
// files by its own state, as one with a hand beside it already did.
// v24: a session imported from history (history_import) holds a recent seat
// only while its last activity is within HISTORY_IMPORT_INBOX_MS.
// v25: a hibernated session files by the verdict it carries (done, a
// structural wake, or the person's move) instead of always parking as dormant.
// v26: a nested session the person talked to (inbox_adopted_at, a flow
// station opened from its decision) stands alone: it is its own member
// through the adopted window, files by its own facts and no longer rides its
// parent.
// v27: a process that exits while a standing trigger or loop owns its next
// wake files under dormant, not needs_input (isExitBeforeArmedWake): a
// trigger-run session ends its turn this way and the trigger resumes it.
// v28: the first row past the fold's gap folds with everything older. It used
// to stay shown, so filing the oldest shown row surfaced the next older one.
// v29: a server-seen wake (parked_wake_kind: a task blocker, exact; a wait,
// for PARKED_WAKE_TTL_MS of quiet; a run, likewise since v41)
// is a verified wake, and a pinned dormant with no daemon status parks while
// one stands, unless a turn opened after the pin; a fresh pin speaks over a
// settled idle.
// v30: the owners model (team feature session_owners), on a row the server
// stamps with owners_model (underOwnersModel). Such a row is a member of exactly
// its owners' inboxes, a nested one included, and rides nothing: no role
// riding, no child_live lift, no teammate ride, no child ask lifting its
// parent. A wait its agent owner answers (agentAnswersRow: its role, or the
// session it works for, until the wait reaches its people) files as
// working, "With <owner>" (dormant since v33). A row without owners_model places exactly as v29.
// v31: a pinned block holds through hibernation (declaredBlockHolds).
// v32: a classifier machine_wait files dormant behind a verified wake, else needs_input.
// v33: a refuted done claim needs input (doneClaimRefuted); an agent-held wait files dormant, a handed one done.
// v34: a pinned block holds over the daemon's waiting (open background work), as over every structural park.
export const INBOX_PROJECTION_VERSION = 55 as const; // v55: a grok with no status stays working on its own heartbeat for 20 minutes, and a pin or settle verdict of this turn ends that hold (sessionQuietHold, ct-120159). v54: a subagent its parent's end released holds no nested seat once finished (finishedChild, ct-120153). v53: a session that was done when an account stop cut off a machine's turn stays done (stoppedAfterDone), and one stopped on a records machine files dormant. v52: a stop codecast continues by itself files dormant (recoveryWait). v51: a resume hint leaves a dormant pin carried while a wake stands. v50: a session with no messages whose start was refused needs input, whatever its queued brief says (ct-117011). v49: a limited automatic tick keeps the verified wake.
// v45: a fire-and-forget session a person closed later is no longer under its birth hide (isFireAndForgetHidden). v44: a standing session with a person's message waiting in its queue is out of hidden before the turn starts (personTurn, ct-117726). v43: a session its machine does not serve keeps its dormant or done pin while only machines wait on it, for 72h from when the wait began (rowMachineWaitHeld, ct-116717). v36: a pinned standing session files under pinned (ct-111003). v37: a fleet worker holding its slot is a wake ("worker"). v38: a machine-opened turn keeps the dormant or done pin before it unless its settle verdict asks (rowPinCarried, ct-112385). v39: the carry no longer compares the pin's server time with the machine-opened turn's machine time (ct-112915). v40: a priority's own session its priority holds asleep is a wake ("priority", exact; ct-112911). v41: a run stamp counts for PARKED_WAKE_TTL_MS of quiet whether or not its session's pane still beats (ct-112910). v42: a priority's sleep files its session dormant over every soft verdict, like a snooze (prioritySleep, ct-113547); an armed --spawn trigger the session created is an exact wake ("spawn"), and a worker pinned dormant on its own wake counts as "worker" (ct-113548).

export type InboxProjection = {
  v: typeof INBOX_PROJECTION_VERSION;
  // The projection's clock — the ONLY time term in the envelope. No raw
  // execution timestamp may join it: two executions inside one minute over the
  // same data must be byte identical so Convex suppresses the push (C2).
  epoch: number;
  user_id: string;
  scope: "mine" | "team";
  team_id: string | null;
  tally: { shown: InboxTally; folded: InboxTally };
  set_digest: string | null;
  truncated: InboxTruncation[];
};

// The projection's clock. Every time term in the server placement compares
// against this minute, never the raw Date.now(), so two executions inside one
// minute over the same data are byte identical (design C2).
export function inboxEpoch(asOf: number): number {
  return Math.floor(asOf / 60_000) * 60_000;
}

// ── Work state ───────────────────────────────────────────────────────────────

// A daemon-reported status that means the agent process is gone. A dead session
// with content still needs a human (to read the result / restart it), so the
// classifier routes it to needs-input rather than working.
export const DEAD_AGENT_STATUSES: ReadonlySet<string> = new Set<string>(["stopped"]);

export interface WorkStateInput {
  /** Heartbeat-fresh managed_sessions.agent_status, or undefined when stale/absent. */
  agentStatus?: string;
  isIdle: boolean;
  awaitingInput: boolean;
  hasPending: boolean;
  isUnresponsive: boolean;
  messageCount: number;
  /** conversations.inbox_killed_at — the user retired this row. Outranks everything below. */
  killed?: boolean;
  /** The user's own rest verdict (inbox_rest, current per userRestOf): the row is filed where the user put it until the next activity. */
  userRest?: UserRest | null;
  snoozed?: boolean;
  snoozeDue?: boolean;
  /** The home of an armed recurring/event trigger that injects into it (and whose last run did not fail or flag attention). */
  armedTriggerHome?: boolean;
  /** The session sleeps on a live harness /loop wakeup (loop_state armed, not overdue — see dormancy.isArmedLoopHome). Same standing strength as armedTriggerHome: the machine owns the next move. */
  armedLoopHome?: boolean;
  /** A subagent child of this session is still producing (producing_until ahead): a background Agent, a Workflow's agents. A settled session coordinating them files as working. */
  childProducing?: boolean;
  /** The home of an armed ONCE inject trigger. Weaker than a standing loop: it only demotes a `done` rest to dormant, never needs_input (see dormancy.ArmedTriggerHomes). */
  armedOnceTriggerHome?: boolean;
  /** A park the server sees is live (rowParkedWakeLive): a routine run this session started (a ship flow waiting on CI), an open blocker on the task it holds, or a wait. Like armedOnceTriggerHome it only demotes a `done` rest to dormant: the run's end wakes the session, so nothing waits on the person yet. Computed by rowWakeInputs. */
  parkedWakeLive?: boolean;
  prioritySleep?: boolean; // its priority holds it asleep (parked_wake_kind "priority") and a machine delivered the last turn: the person's own snooze, so a settled row files dormant whatever its soft verdict, and only a hard or pinned block surfaces it (rowWakeInputs)
  /** The settle classifier's verdict for THIS settle (settle_verdict, current per isSettleVerdictCurrent). With no declaration, "done" files the rest as done; "machine_wait" parks it dormant only behind a verifiedWake, since prose cannot supply a wake (idleSummary.SETTLE_VERDICTS); anything else is needs_input. Over a declared `done` it is the check on the claim: "needs_input" (the final words ask, offer or hand the person an item) overrules it (doneClaimRefuted). */
  settleVerdict?: string | null;
  /** The current classifier read a blocked pin with no explicit ask and confirmed a verified wake. */
  verifiedBlockWait?: boolean;
  /** A current, actionable ask after the latest pin. */
  personAsk?: boolean;
  /** conversations.thread_state_status — the agent's declaration ON THE ROW, for rows with no daemon status at all (see the fallback in classifyWorkState). */
  declaredStatus?: string | null;
  /** A wake the system can stand behind will reach the session: an armed trigger into it (any kind, whoever spoke last; not a hosted conversation's routine), a fresh /loop wakeup, a child still producing, daemon-checked open work, or a server-seen park (rowParkedWakeLive: a blocker task, a wait or a run within PARKED_WAKE_TTL_MS of quiet). It keeps a live daemon's declared `dormant` from expiring, and parks a pinned `dormant` with no daemon status or a dead process. Computed by rowWakeInputs. */
  verifiedWake?: boolean;
  /** A turn opened after the row's pin was written and the pin did not carry over it (rowPinStale): the pin is not the agent's word on that turn, so it carries no verdict. A machine-opened turn that ended with no new pin carries a dormant or done pin unless its settle verdict is needs_input (rowPinCarried). */
  pinPredatesTurn?: boolean;
  /** The pin carries the verdict over a decayed `idle` (rowWakeInputs): the daemon's RAW status is "working", the trusted status decayed it to "idle", and the pin answers the latest turn (last_turn_at set, the pin not older). It covers the daemon's pane reconciler writing `working` over a declared pin, and a pin carried over a machine-opened turn (rowPinCarried), where the daemon's idle only says the agent did not re-pin. Any other daemon-reported "idle" wins, since the daemon judges turns from the transcript on its own clock. */
  pinSpeaks?: boolean;
  /** A declared `dormant` with no verifiedWake, quiet past DORMANT_CLAIM_TTL_MS. The claim outlived its trust: the row files needs_input and the inbox shows it as an unverified claim. Computed in placeProjectableRow. */
  dormantClaimExpired?: boolean;
  /** The settled status is a SESSION BOUNDARY — a resume, a clear, or a manual /compact landing at an idle prompt (statusHook's SessionStart / PostCompact, carried as managed_sessions.agent_status_boundary). No turn ended, so the status is evidence that the agent is quiet and never a verdict about work: the row keeps its own declaration instead of the boundary consuming it, and every completion-reactive consumer (the needs-input push, unread) ignores it. */
  sessionBoundary?: boolean;
  ownerHanded?: boolean; // its agent owner (agentAnswersRow) was handed this settle (ownerToldThisEpisode): what is left is the owner's, so done; a declared block holds
  /** conversations.pending_api_error — the latest turn is an unresolved auth / API-error banner; the CLI is parked on the user (or a limit reset). */
  pendingApiError?: boolean;
  limitWait?: boolean; recoveryWait?: boolean; stoppedAfterDone?: boolean; // codecast continues it by itself (rowRecoveryWaits); finished before the stop, which nobody continues
  machineQueued?: boolean;
  sessionError?: boolean;
  startQueued?: boolean;
  /** The pin is dormant or done, answers the latest turn, and only machines wait on the session, within the bound (rowMachineWaitHeld). Its machine not serving it is then the machine's problem (machineWaits), and the row files as declared (keepsPinUnserved). Computed by rowWakeInputs. */
  machineWaitHeld?: boolean;
  /** A queued message is held on a terminal screen nobody has answered (a sign-in, a dialog) and no turn is running: the machine cannot type it in, so the session waits on the person, its first message included. Computed by rowWakeInputs. */
  sendHeld?: boolean;
}

// A single, coarse "who acts next on this session" label for CLI discovery,
// the `cast monitor` dashboard, and the web inbox's sections. Collapses the
// inbox's many derived flags into the WORK_STATES buckets (see workState.ts
// for the meaning of each):
//   - "working":     the agent is actively producing, has deliverable queued
//                    work, the user just sent a message it hasn't picked up,
//                    or a subagent child (a background Agent, a Workflow's
//                    agents) is producing on its behalf: a lead coordinating
//                    them is in motion, not asleep.
//   - "needs_input": the ball is in the user's court to UNBLOCK — an open
//                    question / permission prompt, an unresolved API-error
//                    banner, a dead session with output, or a settled turn
//                    nobody classified.
//   - "done":        settled, and the agent (or the settle classifier) says the
//                    task is delivered.
//   - "dormant":     settled, and a machine wake owns the next move — the agent
//                    declared it, an open background task implies it, the
//                    home of an armed inject trigger, a live workflow run, task blocker or wait
//                    the server sees (parked_wake_kind), or the user parked it. A
//                    bare declaration (no wake the system can verify) holds
//                    for DORMANT_CLAIM_TTL_MS of quiet, then reads
//                    needs_input. A declaration pinned on the row with no
//                    daemon status parks only while a verified wake stands.
//   - "idle":        nothing to act on: blank sessions (no messages yet), and
//                    KILLED sessions — the user retired those, so they never
//                    read as working or needs-input again (see `killed` below).
//
// Precedence among the settled states is the safety order: a hard block (open
// question, permission, error banner, dead agent) beats every rest verdict the
// MACHINE produced; the user's own verdict (a drag into a section, the
// dormant/done/needs-input gesture) is triage, not a claim, and stands until
// the next activity expires it — the same standing as a snooze. Among the
// machine verdicts, dormant beats done (a session that both delivered and parked itself is
// parked — its next move is still a machine's), and every rest verdict beats
// the "settled with content → needs input" fallthrough. An armed ONCE inject
// trigger applies the same "dormant beats done" only to the done verdict:
// delivered + a named wake = parked, but a once reminder never softens
// needs_input. A declared BLOCK (the pin's `--status blocked`) sits with the
// hard blocks, above every structural park: a standing trigger or loop into
// the session keeps firing, but the agent said a human must act, and the card
// must say so where the human looks (declaredBlockHolds).
export function classifyWorkState(input: WorkStateInput): WorkState {
  const { agentStatus, isIdle, awaitingInput, hasPending, isUnresponsive, messageCount, killed } = input;
  const dead = !!agentStatus && DEAD_AGENT_STATUSES.has(agentStatus);
  const canDeliver = !isUnresponsive && !dead;
  const hasMsgs = messageCount > 0;
  // The rest verdicts, resolved once so both settled arms below agree. Sources
  // in trust order: the agent's own declaration (carried as the settle status),
  // structure (an open background task, an armed inject trigger), the user's
  // park gesture, and last the settle classifier — which speaks when no
  // declaration exists or to check a done claim, and only for THIS settle.
  // A declared dormant is a promise about a wake. Verified wakes (an armed
  // trigger or loop, checked open work, a server-seen run, blocker or wait) park in
  // their own right below; a bare promise parks only until
  // DORMANT_CLAIM_TTL_MS of quiet — nothing else can re-derive it, because the
  // re-derivation IS the wake landing.
  //
  // A SESSION BOUNDARY is read for the verdict as if the daemon reported
  // nothing: a resume, a clear or a manual /compact lands the agent at an idle
  // prompt without a turn having ended, so the settle has no verdict of its
  // own and must not consume the row's. Only the verdict arms below use it —
  // the hard blocks, the active set and the dead check keep reading the real
  // status, which is still an honest observation of the process.
  // Why: without this a resume overwrote a declared `done` with the settled
  // fallthrough and filed the session under Needs You (ct-49533).
  //
  // A HIBERNATED session reads the same way: the daemon stopped an idle
  // process to free the machine, and it resumes on the next send. That says
  // nothing about who acts next, so the row files by the verdict it carries
  // (its pinned declaration, the settle classifier, a structural wake).
  // Filing every hibernated row as dormant parked finished sessions and open
  // asks alike behind a wake that does not exist.
  const settledStatus = input.sessionBoundary || agentStatus === "hibernated" ? undefined : agentStatus;
  // A `working` the trust rule decayed to `idle`, under a FRESH pin
  // (pinSpeaks), carries the pin's verdict as if the daemon had reported it:
  // the daemon's pane reconciler can overwrite a declared dormant or done with
  // `working` (jx76sve). An `idle` the daemon reported itself keeps its own
  // verdict, and so does a settle after a turn the agent did not re-pin.
  const pinSpeaks = settledStatus === "idle" && !!input.pinSpeaks && (input.declaredStatus === "dormant" || input.declaredStatus === "done");
  const verdictStatus = pinSpeaks ? input.declaredStatus! : settledStatus;
  // The daemon carries a declaration as the settle status while the session is
  // live. When there is NO daemon status at all (the managed row aged out, the
  // machine is gone, the row predates the feature), the row's own pinned
  // thread_state_status is the best remaining evidence. A `done` there was
  // the agent's last word and nothing can have moved since without a daemon.
  // A pinned `dormant` parks only while a verified wake stands (a trigger, a
  // loop, a blocker, or a wait or run within PARKED_WAKE_TTL_MS); a bare one
  // has no one to deliver its wake, so it stays needs_input (a human must
  // look). The wake counts raw, not through the last-turn park rule: a
  // person's last turn is one the agent answered by pinning dormant. A pin
  // older than the latest turn is not the agent's word on that turn, so it
  // parks nothing, unless a machine opened that turn and its settle verdict
  // does not ask the person (rowPinCarried).
  const declaredDormant =
    (verdictStatus === "dormant" && !input.dormantClaimExpired) ||
    verdictStatus === "waiting" ||
    (!verdictStatus && input.declaredStatus === "dormant" && !!input.verifiedWake && !input.pinPredatesTurn);
  // The same freshness holds for a pinned `done`: one older than the latest
  // turn answered an earlier turn, not the one that ran since; doneClaimRefuted checks the claim.
  const declaredDone = (verdictStatus === "done" || (!verdictStatus && input.declaredStatus === "done" && !input.pinPredatesTurn)) && !doneClaimRefuted(input);
  // A `done` rest with an armed once trigger into the session parks instead:
  // the follow-up names the next actor (the machine fires in N days), and
  // nothing is left for the human to unblock. Only `done` demotes — a once
  // trigger on a needs_input session is a reminder, and a reminder must never
  // hide an open ask.
  // So does a done rest while a park the server sees is live: a session that
  // shipped through a flow waits on that run's CI, and the run's end wakes it
  // (jx70vnz filed Done while its ship run sat in CI).
  const doneRest = (): WorkState => (input.armedOnceTriggerHome || input.parkedWakeLive ? "dormant" : "done");
  const restState = (): WorkState => {
    // Keep the block unless the classifier and the actual wake agree.
    if (declaredBlockHolds(input)) return "needs_input";
    // Its workers are producing: the agent's own process is settled, and its
    // pin may well say dormant, but the work it coordinates is happening now.
    if (input.childProducing) return "working";
    if ((input.pendingApiError && input.limitWait) || input.verifiedBlockWait || input.prioritySleep || declaredDormant || input.armedTriggerHome || input.armedLoopHome) return "dormant";
    if (declaredDone) return doneRest();
    if ((verdictStatus === "idle" || !verdictStatus) && input.settleVerdict === "done") return doneRest();
    if ((verdictStatus === "idle" || !verdictStatus) && input.settleVerdict === "machine_wait" && input.verifiedWake) return "dormant";
    if (input.ownerHanded) return doneRest();
    return "needs_input";
  };

  // A KILLED row is triaged and outranks every signal below it: the user retired
  // it, so nothing about it is actionable and it must never read as "working".
  // Kill now cancels the messages queued before it, but a has_pending flag can
  // still be stale (an in-flight fenced row, an older kill), and an agent_status
  // can come from a worker a daemon bug revived — both used to park the dead row
  // back in the Working bucket. inbox_killed_at is the right signal precisely
  // because ANY new send clears it (pendingMessages.enqueue's wake-up rules), so
  // a genuinely revived session classifies normally again. `status: "completed"`
  // alone deliberately does NOT qualify — an ordinary finished session with a
  // queued message really is about to work on it.
  if (killed) return "idle";
  if (input.snoozed || input.startQueued) return "dormant"; // startQueued: waiting in the work queue, whose drain starts it
  if (input.snoozeDue) return "needs_input";
  // A manual filing wins until the next activity clears it (userRestOf).
  if (input.userRest) return input.userRest;
  if (!input.recoveryWait && !input.stoppedAfterDone && ((input.pendingApiError && !input.limitWait) || (agentStatus === "hibernated" && input.sessionError)) && hasMsgs) return "needs_input"; // only a confirmed automatic wait outlasts a usage limit

  // Blocked on the user right now (open AskUserQuestion poll, or a tool-use
  // awaiting approve/deny) → needs input. A poll/permission on an empty session
  // is just startup noise, so gate on having real content.
  if (awaitingInput && hasMsgs) return "needs_input";
  if (agentStatus === "permission_blocked" && hasMsgs) return "needs_input";
  // Before the active set: a session stuck at its agent's sign-in still reports
  // "starting", and its queued message would read as work in flight below. An
  // empty session counts, since the held message is its content (jx72p2qh sat
  // a day at Antigravity's sign-in reading as working).
  if (input.sendHeld) return "needs_input";
  if (input.stoppedAfterDone && hasMsgs) return doneRest();

  // Actively producing, or carrying deliverable queued work on a live daemon.
  if (agentStatus && ACTIVE_AGENT_STATUSES.has(agentStatus)) return "working";
  // Its start was refused: the queued brief reaches nobody until someone starts it again.
  if (input.sessionError && hasPending && !hasMsgs) return "needs_input";
  if (canDeliver && hasPending && !input.machineQueued) return "working";
  if (input.personAsk && hasMsgs && !input.prioritySleep) return "needs_input";
  if (canDeliver && hasPending) return "working";
  if (agentStatus === "hibernated" && !hasPending) return hasMsgs ? restState() : "idle";

  // Dead or unresponsive with output → a human needs to read/restart it. A
  // dead daemon cannot deliver a wake, so no rest verdict survives this arm —
  // except "done": trustedAgentStatus never coerces it to dead, and a process
  // that reports its own exit after declaring done is the same case
  // (isExitAfterDone). Unresponsive (a hanging user message or queued work on a daemon
  // that is gone) is the same hard block whatever is_idle says: the server
  // keeps is_idle false while work is queued, which used to drop such a row
  // into the "work in flight" arm below and file it WORKING forever (found by
  // the two-replica simulation, 2026-09-01).
  if (isExitAfterDone(input)) return hasMsgs ? doneRest() : "idle";
  if (isExitBeforeArmedWake(input)) return hasMsgs ? "dormant" : "idle";
  if (keepsPinUnserved(input) && hasMsgs) return input.declaredStatus === "done" ? doneRest() : "dormant";
  if (input.recoveryWait && !declaredBlockHolds(input) && hasMsgs) return "dormant"; // the pass restarts it
  if (dead || isUnresponsive) return hasMsgs ? "needs_input" : "idle";

  // Settled with content: who acts next? A rest verdict names a machine (dormant)
  // or nobody (done); otherwise the ball is in the user's court — the web inbox
  // files that under NEEDS YOU, so the CLI matches.
  if (isIdle) return hasMsgs ? restState() : "idle";
  return hasMsgs ? "working" : "idle";
}

// ── Placement ────────────────────────────────────────────────────────────────

export interface InboxPlacementInput extends WorkStateInput {
  /** inbox_dismissed_at set. */
  dismissed: boolean;
  /** inbox_stashed_at set. */
  stashed: boolean;
  /** inbox_pinned_at set. */
  pinned: boolean;
  /** The hide is a Close (closedSession isClosedRow). */
  closed?: boolean;
  /** The row is an anchor (a standing agent member); hidden unless hard blocked. */
  isAnchor: boolean;
  /** A person started the latest turn (conversations.last_turn_origin), or has a message waiting to start the next (person_waiting_since). */
  personTurn?: boolean;
  /** Own open ask or permission prompt, a pending `cast decide`, or a child's open ask. */
  asking: boolean;
  /** An agent owner answers its waits (agentAnswersRow): a settled wait files as dormant ("With <owner>"). Its `asking` then counts only a question that reached the viewer. */
  agentAnswers?: boolean;
}

export type InboxPlacement = { bucket: InboxBucket; work_state: WorkState };

// A wake alone never defeats a blocked pin. Without a corroborating verdict,
// idle, waiting (open background work, a park and never a word: jx78b43), hibernated, absent or dead hold it. Read raw.
export function declaredBlockHolds(input: Pick<WorkStateInput, "agentStatus" | "declaredStatus" | "verifiedBlockWait">): boolean {
  if (input.declaredStatus !== "blocked" || input.verifiedBlockWait) return false;
  const s = input.agentStatus;
  return !s || s === "idle" || s === "waiting" || s === "hibernated" || DEAD_AGENT_STATUSES.has(s);
}

// The process exited AFTER the agent declared the work delivered, with nothing
// queued behind it, and no turn opened after that declaration. Nobody is owed anything: the exit is the ordinary end of a
// headless run (every trigger run in a fresh session ends this way, and
// `cast trigger complete` is its declaration), not a death a human must read.
// The declaration is read off the row because the daemon's "stopped" replaced
// the settle status that carried it. Queued work or a hanging message on a
// dead agent still needs a restart, so those keep the dead arm.
export function isExitAfterDone(input: Pick<WorkStateInput, "agentStatus" | "declaredStatus" | "hasPending" | "isUnresponsive" | "pinPredatesTurn" | "settleVerdict">): boolean {
  return (
    !!input.agentStatus &&
    DEAD_AGENT_STATUSES.has(input.agentStatus) &&
    input.declaredStatus === "done" &&
    !input.pinPredatesTurn && !doneClaimRefuted(input) &&
    !input.hasPending &&
    !input.isUnresponsive
  );
}

// The process exited while a standing trigger or a live /loop owns the
// session's next wake, or while it is pinned dormant on a verified wake (a
// trigger, a loop, a blocker or wait; a run only while its session's daemon
// reports), with nothing queued and no declared block. A trigger
// delivers into a stopped session by resuming it, and a blocker's clearing
// wakes it by a message, so the exit ends a run, not the session: the wake the
// system verified stands. The daemon-less arm of classifyWorkState reads the
// same wake set, so a stopped, hibernated or aged-out row files the same. A declared block still claims the human, and queued work
// still needs a restart.
export function isExitBeforeArmedWake(input: Pick<WorkStateInput, "agentStatus" | "declaredStatus" | "hasPending" | "isUnresponsive" | "armedTriggerHome" | "armedLoopHome" | "verifiedWake" | "pinPredatesTurn">): boolean {
  const pinnedPark = input.declaredStatus === "dormant" && !!input.verifiedWake && !input.pinPredatesTurn;
  return (
    !!input.agentStatus &&
    DEAD_AGENT_STATUSES.has(input.agentStatus) &&
    !!(input.armedTriggerHome || input.armedLoopHome || pinnedPark) &&
    !declaredBlockHolds(input) &&
    !input.hasPending &&
    !input.isUnresponsive
  );
}

// A session its machine does not serve (unresponsive, or stopped with work
// queued) that keeps its dormant or done pin: a trigger, a worker's report or
// another session's message waits on it, and no person does. One frozen Mac
// filed 23 parked sessions under Needs You (ct-116717). A done claim the settle
// classifier overruled is not kept.
export function keepsPinUnserved(input: Pick<WorkStateInput, "agentStatus" | "declaredStatus" | "hasPending" | "isUnresponsive" | "machineWaitHeld" | "settleVerdict">): boolean {
  if (!input.machineWaitHeld || (input.declaredStatus === "done" && doneClaimRefuted(input))) return false;
  return input.isUnresponsive || (input.hasPending && !!input.agentStatus && DEAD_AGENT_STATUSES.has(input.agentStatus));
}

// The machine cannot proceed, or is gone: an open ask, a permission prompt, an
// unresolved API-error banner, a dead or unresponsive agent with output, or the
// agent's own declared block. The one condition that surfaces an anchor row out
// of `hidden`, and what keeps a standing trigger's home from collapsing under
// its schedule row.
export function isHardBlocked(input: Pick<WorkStateInput, "personAsk" | "prioritySleep" | "awaitingInput" | "sendHeld" | "limitWait" | "recoveryWait" | "pendingApiError" | "agentStatus" | "messageCount" | "isUnresponsive" | "declaredStatus" | "hasPending" | "armedTriggerHome" | "armedLoopHome" | "verifiedWake" | "pinPredatesTurn" | "machineWaitHeld" | "settleVerdict">): boolean {
  const hasMsgs = input.messageCount > 0;
  if (input.awaitingInput || input.sendHeld || (hasMsgs && input.personAsk && !input.prioritySleep)) return true;
  if (input.pendingApiError && !input.limitWait && hasMsgs) return true;
  if (input.agentStatus === "permission_blocked") return true;
  if (keepsPinUnserved(input) || (input.recoveryWait && !declaredBlockHolds(input))) return false;
  if (!!input.agentStatus && DEAD_AGENT_STATUSES.has(input.agentStatus) && hasMsgs && !isExitAfterDone(input) && !isExitBeforeArmedWake(input)) return true;
  if (declaredBlockHolds(input) && hasMsgs) return true;
  return input.isUnresponsive;
}

// The mutually exclusive bucket, first rule wins (design C3). `work_state` is
// still stamped on every row — a pinned row keeps its verdict so the CLI's
// `pinned` and `live` tallies sit next to unchanged work figures.
export function placeInboxRow(input: InboxPlacementInput): InboxPlacement {
  const work_state = classifyWorkState(input);
  // A Close hides a session until it needs you, and one whose agent waits on
  // a prompt needs you now: it files by its own facts while the ask stands.
  const hides = !(input.closed && closeHeldByAsk(input));
  let bucket: InboxBucket;
  if (input.dismissed && hides) bucket = "dismissed";
  else if (input.stashed && hides) bucket = "stashed";
  else if (input.snoozed) bucket = "snoozed";
  else if (input.snoozeDue && !input.killed) bucket = "needs_input";
  // A standing session is hidden while it runs its own machine-driven turns,
  // and surfaces when it needs a person: hard blocked, asking (a `cast decide`
  // in its own thread is how a lead raises a choice, org-staffing.md S28), or
  // answering a turn a person started, whose reply is theirs to read. Pinned, it files under pinned.
  else if (input.isAnchor && !input.pinned && !isHardBlocked(input) && !input.asking && !input.personTurn) bucket = "hidden";
  // A killed row is triaged: its prompt or pending decide has nobody to answer
  // it, so it never files as a question (the replica's asking derivation and
  // the web decision queue already skip killed rows; the two-replica
  // simulation caught the server stamping a killed pinned row `questions`).
  // The user's own verdict files the row in the section they chose, an open
  // ask notwithstanding — they saw the ask and triaged past it (the same
  // standing snooze has above). The next activity expires the verdict and
  // the ask surfaces again.
  else if (input.asking && !input.killed && !input.userRest) bucket = "questions";
  else if (input.pinned) bucket = "pinned";
  else if (input.messageCount === 0 && !input.startQueued && !input.sendHeld) bucket = "new"; // a queued row files as dormant, its card in every window
  // A wait an agent owner answers is the agent's: it files under dormant (nothing
  // produces), "With <owner>", keeping its work state. The person's filing wins.
  else if (input.agentAnswers && work_state === "needs_input" && !input.userRest) bucket = "dormant";
  else bucket = work_state;
  return { bucket, work_state };
}

// ── Sort time inside a bucket (ct-49550) ────────────────────────────────────
//
// The bucket says which group a row is in; this says where it sits inside it.
// The stamp is per class, because "recent" names a different event in each one:
// a needs-input row is ranked by when it started needing you, a done row by
// when its turn ended, a working row by the last time it asked for or got
// attention (so a session that just came back from a settle outranks one that
// has been grinding for an hour), a dormant row by when it parked, and an
// idle row — blank or retired — by plain recency.
//
// Every class but idle reads an EVENT stamp, never conversations.updated_at, so
// a heartbeat or a streamed token can never reorder the inbox. An idle row is
// blank or killed (classifyWorkState), so its updated_at does not churn either.
//
// The stamp is direction free. A list that puts the freshest on top reads
// `key`; a queue the reader clears top-down (Needs You, Done, Dormant) reads `at`
// ascending and keeps its own direction.

// A session created this recently holds the top of a freshest-first list: the
// events the stamps above name have not happened to it yet, so ambient output
// on older rows would push a session the user just started out of sight. Long
// enough to notice the new row, short enough that ordinary order returns (Orca
// smart-sort.ts CREATE_GRACE_MS).
export const INBOX_CREATE_GRACE_MS = 5 * 60_000;

export interface InboxSortTimeInput {
  /** The row's placed verdict — the class whose stamp applies. */
  work_state: WorkState;
  /** managed_sessions.agent_status_updated_at: when the current status began. */
  statusStartedAt?: number | null;
  /** managed_sessions.turn_completed_at: when the turn behind the current status ended (ct-49533). While a row works this still names the PREVIOUS turn's end — its last attention event. */
  turnCompletedAt?: number | null;
  /** conversations.updated_at: the row's last activity. */
  activityAt?: number | null;
  /** conversations.started_at: when the session was created. */
  createdAt?: number | null;
}

export type InboxSortTime = {
  /** The class's own event stamp, direction free. A section the reader clears
   *  top-down (the settled queues and Dormant) orders by this, oldest first. */
  at: number;
  /** The freshest-first comparator key, ASCENDING (a lower key sits higher),
   *  with the creation grace folded in. Every "newest on top" order reads this:
   *  the flat active list, j/k, and the working section.
   *  The grace lives here and not in `at` because a floor that lifts a row to
   *  the top of a freshest-first list would sink it to the bottom of a queue
   *  cleared oldest first — where a brand new row belongs anyway. */
  key: number;
};

// A stamp the comparator can trust. A missing, zero or non-finite value reads
// as "no such event" — an Infinity off a corrupted row would otherwise pin the
// session to the top of its group forever (Orca mostRecentAttentionInHistory).
function sortStamp(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

// The floor a brand new session keeps for INBOX_CREATE_GRACE_MS. Bounded by the
// window on purpose: a session created days ago and never touched must not keep
// ranking as if its last event were five minutes after its creation.
function withCreateGrace(at: number, createdAt: number, now: number): number {
  if (createdAt <= 0 || now >= createdAt + INBOX_CREATE_GRACE_MS) return at;
  return Math.max(at, createdAt + INBOX_CREATE_GRACE_MS);
}

// One row's position inside its bucket, from stamps every replica holds.
export function inboxSortTime(input: InboxSortTimeInput, now: number): InboxSortTime {
  const status = sortStamp(input.statusStartedAt);
  const turn = sortStamp(input.turnCompletedAt);
  const activity = sortStamp(input.activityAt);
  if (input.work_state === "dormant") {
    // When the row parked, oldest first: the longest parked sits at the top of
    // Dormant. The key keeps that direction too (positive, so a dormant row
    // files after every freshest-first row in a mixed list), and the creation
    // grace does not apply to a section read oldest first.
    const parked = status || activity;
    return { at: parked, key: parked };
  }
  let at: number;
  switch (input.work_state) {
    // When the state started. Freshly blocked first.
    case "needs_input":
      at = status || activity;
      break;
    // done: when the turn ended. The stamp outlives later status writes, so it
    // names the delivery even for a session the harness keeps alive afterwards.
    // working: the most recent PRIOR attention event — turn_completed_at still
    // holds the last turn's end while this one runs, so a session that just
    // came back outranks one that has produced nothing for an hour. One
    // expression for both: the newest turn boundary the row can name.
    case "done":
    case "working":
      at = turn || status || activity;
      break;
    // Blank or retired: plain recency.
    default:
      at = activity;
      break;
  }
  // Newest first, as an ascending key; the grace floors the KEY only. A row
  // with no event at all keeps a plain 0 — never the -0 a bare negation makes,
  // which reads as a different value to every equality check.
  const floored = withCreateGrace(at, sortStamp(input.createdAt), now);
  return { at, key: floored ? -floored : 0 };
}

// Exactly the fields the sort reads, so a caller can hand over the row it
// already holds (a conversation doc, a replica's session row) instead of
// building a projectable row for a comparator.
export type InboxSortRow = Pick<
  ProjectableInboxRow,
  "updated_at" | "started_at" | "agent_status_updated_at" | "turn_completed_at"
>;

// The row adapter, the twin of placeProjectableRow: every replica reads the
// same stamps off the same replicated fields, so web, mobile and the server
// order a bucket identically.
export function inboxSortTimeOfRow(
  row: InboxSortRow,
  work_state: WorkState,
  now: number,
): InboxSortTime {
  return inboxSortTime(
    {
      work_state,
      statusStartedAt: row.agent_status_updated_at ?? null,
      turnCompletedAt: row.turn_completed_at ?? null,
      activityAt: row.updated_at,
      createdAt: row.started_at ?? null,
    },
    now,
  );
}

// ── Time flip ────────────────────────────────────────────────────────────────

export type InboxBucketStale = { bucket_stale_at: number | null; stale_bucket: InboxBucket | null };

// Convex re-executes a subscription only when a document in its read set
// changes, so a stamped bucket can outlive the thresholds it was computed with.
// Given the row's time-term deadlines (absolute ms: the trust TTL, the idle
// grace, the heartbeat windows, a child's producing grace…) and a pure
// `placeAt(now)` over identical inputs, find the earliest deadline after `from`
// (the clock the current placement used) whose passing changes the bucket. The
// client renders `stale_bucket` once its coarse clock passes the stamp; the
// overlay probe treats a passed stamp as staleness and fetches a fresh
// execution (design C2).
export function computeBucketStale(
  input: {
    deadlines: Iterable<number | null | undefined>;
    placeAt: (now: number) => InboxPlacement;
    current: InboxBucket;
  },
  from: number,
): InboxBucketStale {
  const seen = new Set<number>();
  const sorted: number[] = [];
  for (const d of input.deadlines) {
    if (typeof d !== "number" || !Number.isFinite(d) || d <= from || seen.has(d)) continue;
    seen.add(d);
    sorted.push(d);
  }
  sorted.sort((a, b) => a - b);
  for (const d of sorted) {
    const next = input.placeAt(d + 1).bucket;
    if (next !== input.current) return { bucket_stale_at: d, stale_bucket: next };
  }
  return { bucket_stale_at: null, stale_bucket: null };
}

// ── Digest ───────────────────────────────────────────────────────────────────

// FNV-1a 32 over the string's UTF-16 code units. Ids and bucket names are
// ASCII, so this equals the byte form; defined over code units so every runtime
// hashes identically without an encoder.
export const FNV1A32_OFFSET = 0x811c9dc5;

// One step of the hash: fold `s` into a running state `h`. Callers that hash a
// stream of tags (the store's deadline signature) use this instead of
// concatenating a whole-set string.
export function fnv1a32Update(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function fnv1a32(s: string): number {
  return fnv1a32Update(FNV1A32_OFFSET, s);
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, "0");
}

// Order-independent digest over (id, bucket, below_fold) triples: per entry
// h = fnv1a32(`id:bucket:fold`), folded into two 32-bit lanes (a plain sum and
// a sum of imul(h, h|1)), rendered as 16 lowercase hex characters. No sorting,
// no BigInt, no whole-set string. Fold is in the digest on purpose: with show
// old off the headline count is the shown tally, so two replicas that agree on
// every bucket but cut the fold differently are diverged, and the digest must
// say so.
export function digestProjection(entries: Iterable<readonly [string, string, boolean]>): string {
  let laneA = 0;
  let laneB = 0;
  for (const [id, bucket, fold] of entries) {
    const h = fnv1a32(`${id}:${bucket}:${fold ? "1" : "0"}`);
    laneA = (laneA + h) >>> 0;
    laneB = (laneB + Math.imul(h, h | 1)) >>> 0;
  }
  return hex8(laneA) + hex8(laneB);
}

// ── Riding the lead ─────────────────────────────────────────────────────────
//
// A member whose state rolls up to another member (rollupParentIdOf: an
// agent-team teammate under its lead) never stands alone in the inbox. It
// stays a member — it holds its seat, it lists, and its own verdict is what an
// orchestrator watches to see a worker finish — but it takes its lead's BUCKET
// and FOLD, so the team files as one group under the lead card on every
// replica and on the server, and a section's count is the rows nested inside
// it. The lead is who acts on a teammate; a finished worker under a working
// lead is the lead's to collect, not a card for the human to answer.
//
// Riding stops at a deliberate act on the row itself: a teammate the viewer
// pinned, stashed or dismissed on its own keeps that place (RIDE_KEEPS_OWN),
// and a fold-exempt row (a pin, a stash, queued work) never folds through its
// lead. Chains ride to their root; a cycle rides nowhere. A rider whose lead is
// not present keeps its own placement and renders where it stands.
//
// `settleRiders` is the one traversal: it visits every rider after its lead
// has settled, so a caller reads the lead's FINAL state. Callers hand it the
// rows to decide presence and the ride step to apply.
export function settleRiders(
  ids: Iterable<string>,
  rowOf: (id: string) => RollupRow | undefined,
  ride: (riderId: string, leadId: string) => void,
  keepsOwn: (id: string) => boolean = () => false,
): void {
  const all = [...ids];
  const roleLeads = roleLeadIdsOf(all, rowOf);
  const settled = new Set<string>();
  // Settles `id` and everything above it; false when the chain above closes
  // on itself, in which case nothing on it rides.
  const settle = (id: string, trail: Set<string>): boolean => {
    if (settled.has(id)) return true;
    if (trail.has(id)) return false;
    const row = rowOf(id);
    const leadId = row && !keepsOwn(id) ? rollupParentIdOf(row) ?? stashRideLeadOf(row, rowOf) ?? (isUnderRole(row) ? roleLeads.get(String(row.org_role_id)) ?? null : null) : null;
    if (leadId && leadId !== id && rowOf(leadId)) {
      trail.add(id);
      const acyclic = settle(leadId, trail);
      trail.delete(id);
      if (!acyclic) return false;
      ride(id, leadId);
    }
    settled.add(id);
    return true;
  };
  for (const id of all) settle(id, new Set());
}

// ── A role's sessions ride the role (org-roles-run-work.md R1) ──────────────
//
// A session that reports to a role is the role's to triage: it rides the
// role's standing session the way a teammate rides its lead, so it files in
// the role's section, nests under the role's card and never counts toward the
// person's needs input. A role's own standing session reports to what the
// role reports to (org-staffing.md S28): under a role it carries that role's
// id and rides the same way, so only a role that reports to a person reaches
// that person. One thing ends the ride: the lead's standing session is not
// on the list, which leaves nobody triaging it, so the row stands where its
// own facts put it. What a session needs from a person travels up the
// reporting line as messages; nothing on the row lifts it out from under
// its role.
//
// This is a RIDE rule only, deliberately absent from rollupParentIdOf: a
// child's open ask lifts its parent into QUESTIONS, and a role's session
// asking a question must not reach the person until the role says so.
export function isUnderRole(row: RollupRow): boolean {
  return !!row.org_role_id && !underOwnersModel(row);
}

// role id → the id of the row that is that role's standing session, over the
// rows present. Read off the rows themselves (standing_role_id), so every
// channel resolves the same lead with no extra read.
export function roleLeadIdsOf(ids: Iterable<string>, rowOf: (id: string) => RollupRow | undefined): Map<string, string> {
  const leads = new Map<string, string>();
  for (const id of ids) {
    const role = rowOf(id)?.standing_role_id;
    if (role) leads.set(String(role), id);
  }
  return leads;
}

export const RIDE_KEEPS_OWN: ReadonlySet<InboxBucket> = new Set<InboxBucket>(["dismissed", "stashed", "snoozed", "pinned"]);

// The bucket ride over an id → placement map, in place: a rider takes its
// present lead's bucket. The fold rides inside computeFold (the one fold
// computation every channel reads), never by copying a flag — an exempt rider
// must stay above the fold whatever its lead does. Shared by projectInbox, the
// server overlay, the CLI stamping and the web chokepoint, so a teammate can
// never nest on one side and float on another. `copy` lets a caller carry more
// of the lead's stamp (the server's time-flip fields) with the bucket.
export function rideLeadPlacements<P extends { bucket: InboxBucket }>(
  placements: Map<string, P>,
  rowOf: (id: string) => RollupRow | undefined,
  copy: (rider: P, lead: P) => void = () => {},
): void {
  // A role's standing session whose work is a nested subagent has no rider
  // here (children are never members), so the child_live fact stands in for
  // one. A workspace anchor (no role) stays in its own space.
  for (const [id, lead] of placements) {
    const row = rowOf(id);
    if (lead.bucket !== "hidden" || !row?.child_live || !row.standing_role_id || underOwnersModel(row)) continue;
    const state = (lead as { work_state?: WorkState }).work_state;
    if (state && state !== "idle") lead.bucket = state;
  }
  settleRiders(
    placements.keys(),
    (id) => (placements.has(id) ? rowOf(id) : undefined),
    (riderId, leadId) => {
      const rider = placements.get(riderId)!;
      const lead = placements.get(leadId)!;
      if (isUnderRole(rowOf(riderId)!)) {
        // A retired role triages nothing: its sessions are the person's again.
        if (lead.bucket === "dismissed") return;
        // A standing session is hidden until it needs a person (isAnchor). One
        // with sessions under it is where they render, so it files by its own
        // state instead; a role with nothing under it stays out of the inbox.
        // A blank standing session (idle) has no section to file in, so it
        // stays hidden and its sessions stand on their own facts.
        const state = (lead as { work_state?: WorkState }).work_state;
        if (lead.bucket === "hidden" && state && state !== "idle") lead.bucket = state;
        if (lead.bucket === "hidden") return;
      }
      rider.bucket = lead.bucket;
      copy(rider, lead);
    },
    (id) => RIDE_KEEPS_OWN.has(placements.get(id)!.bucket) || (placements.get(id)!.bucket === "questions" && asksOffStashRide(rowOf(id))),
  );
}

export interface InboxVisibilityRow extends InboxRowIdentity, RunLogIdentity {
  status?: string;
  message_count?: number | null;
  title?: string | null;
  inbox_killed_at?: number | null;
  inbox_pinned_at?: number | null;
}

// A stash that survives machine wakes: only an ask (blocked declaration,
// needs-attention run, a stall) or a person's own send brings it back. Every
// stash today writes it; a stash without it predates that and any send clears
// it. Honored only while the stash stamp is set.
export function isStashHidden(
  row: { inbox_stashed_at?: number | null; inbox_stash_hidden?: boolean | null },
): boolean {
  return !!row.inbox_stashed_at && !!row.inbox_stash_hidden;
}

/** A send that wakes a session unwatched: a trigger firing, a quiet handover, another session's
 *  message no person typed (`cast send`, a session-wrapper notice), or account recovery's
 *  "continue" after a switch. Every other send counts as someone acting and shows the session. */
export function isMachineWake(m: { origin?: string | null; quiet?: boolean | null; human?: boolean | null; content?: string | null; client_id?: string | null }): boolean {
  return m.origin === "scheduler" || !!m.quiet || (m.human !== true && isSessionMessage(m.content)) || isRecoveryContinueClientId(m.client_id);
}

/** The hide fields a send into a session writes (pendingMessages enqueuePendingMessage
 *  and its risk-resend twin in executionBindings). A dismissal and a kill always clear.
 *  A plain stash clears; a hidden one, and a ride on a lead's stash, survive a machine
 *  wake (isMachineWake). A closed session becomes a hidden stash on such a wake, stamped
 *  with its close (isClosedHidden): the agent runs out of sight until its turn pins blocked,
 *  or done when it is an ordinary session (closeReturnsOnDone; conversations performSetThreadState). */
export function wakeHideFields(
  row: ClosedFields & { inbox_stashed_at?: number | null; inbox_stash_hidden?: boolean | null; inbox_stash_ride?: number | null },
  wake: { machine: boolean },
): { inbox_dismissed_at?: undefined; inbox_killed_at?: undefined; inbox_stashed_at?: number | undefined; inbox_stash_hidden?: true | undefined; inbox_stash_ride?: undefined } {
  const out: ReturnType<typeof wakeHideFields> = {};
  if (row.inbox_dismissed_at) out.inbox_dismissed_at = undefined;
  if (row.inbox_killed_at) out.inbox_killed_at = undefined;
  if (row.inbox_stash_ride != null && !wake.machine) out.inbox_stash_ride = undefined;
  const closed = wake.machine ? closeWakeFields(row) : null;
  if (closed) {
    out.inbox_stashed_at = closed.inbox_stashed_at;
    out.inbox_stash_hidden = true;
  } else if (row.inbox_stashed_at && !(wake.machine && isStashHidden(row))) {
    out.inbox_stashed_at = undefined;
    if (row.inbox_stash_hidden) out.inbox_stash_hidden = undefined;
  }
  return out;
}

// THE COMMAND RULE: who may send a session's daemon commands (its runner or
// second-party owner). requireSessionCommandTarget and the inbox both read it.
export function commandsSession(
  row: {
    user_id?: string | { toString(): string } | null;
    owner_user_id?: string | { toString(): string } | null;
  },
  userId: string | { toString(): string } | null | undefined,
): boolean {
  if (userId == null) return false;
  const me = userId.toString();
  if (!me) return false;
  return (row.user_id != null && row.user_id.toString() === me) ||
    (row.owner_user_id != null && row.owner_user_id.toString() === me);
}

// THE ASSIGNMENT RULE, in one place: a session whose owner set excludes the
// viewer belongs to its owners, not to the account that runs it. It leaves the
// runner's inbox, takes its open questions with it, and stops ringing them.
// An unowned session (empty set) stays with the runner — the implicit starter.
//
// Two callers, two shapes of the same fact. This one reads the owner SET, for
// paths that already hold it (notification delivery).
export function isAssignedAwayFromOwnerSet(
  ownerIds: ReadonlyArray<string | { toString(): string }>,
  viewerId: string | null | undefined,
): boolean {
  if (!viewerId) return false;
  if (ownerIds.length === 0) return false;
  const me = viewerId.toString();
  return !ownerIds.some((id) => id.toString() === me);
}

// The row shape, for paths that hold a projected row instead: `owner_user_id`
// is the primary-owner cache and `owned_by_me` is membership in the full set,
// so the pair answers the same question with no extra read.
export function isAssignedAwayFromViewer(
  row: {
    owner_user_id?: string | { toString(): string } | null;
    owned_by_me?: boolean | null;
  },
  viewerId: string | null | undefined,
): boolean {
  if (row.owned_by_me) return false;
  const owner = row.owner_user_id;
  if (owner == null || owner === "") return false;
  return isAssignedAwayFromOwnerSet([owner], viewerId);
}

// The state a person reads for a placed row: its work state, except a wait an
// agent owner answers, which reads dormant whatever section holds it (a pin
// too); the work state stays raw for agents. A question that reached the
// person, and the person's own filing, stay theirs. Every person-facing
// surface reads this: the card, counts, plan groups, the palette, the chime.
export function personWorkState(
  row: OwnersModelRow & { inbox_rest?: string | null; inbox_rest_at?: number | null; updated_at?: number },
  placement: { bucket: InboxBucket; work_state: WorkState },
): WorkState {
  return personStateOf(row, placement.bucket, placement.work_state);
}

/** personWorkState with the placement's parts as arguments, for render code,
 *  which never names a projection stamp field (inboxProjectionGuards). */
export function personStateOf(
  row: OwnersModelRow & { inbox_rest?: string | null; inbox_rest_at?: number | null; updated_at?: number },
  bucket: InboxBucket,
  state: WorkState,
): WorkState {
  if (state !== "needs_input" || bucket === "questions" || !agentAnswersRow(row)) return state;
  const ownRest = row.user_rest ?? (row.inbox_rest ? userRestOf({ ...row, updated_at: row.updated_at ?? 0 }) : null);
  return ownRest ? state : "dormant";
}

// `inbox_dismissed_at` is an absolute flag: a truthy value means dismissed until
// a user action clears it. Never compare it against `updated_at`. Dismissed
// conversations are still part of the inbox — they place in their own bucket.
// Drops subagent/orphan rows, run logs, completed rows with zero messages,
// noise titles, and killed rows unless pinned.
export function shouldShowInInbox(conv: InboxVisibilityRow): boolean {
  if (isOrphanOrSubagent(conv)) return false;
  if (isRunLog(conv)) return false;
  if (conv.status === "completed" && (conv.message_count ?? 0) === 0) return false;
  if (isNoiseTitle(conv.title)) return false;
  if (conv.inbox_killed_at && !conv.inbox_pinned_at) return false;
  return true;
}

// ── Stamp currency (user rest verdict, settle verdict) ──────────────────────

// The user's rest verdict: where THEY filed the row — Needs You, Done or
// Dormant — by gesture or by dragging it into that section.
export type UserRest = "needs_input" | "done" | "dormant";
export const USER_RESTS: readonly UserRest[] = ["needs_input", "done", "dormant"];

// The effective stamp: the inbox_rest / inbox_rest_at pair, or the legacy
// dormant-only inbox_dormant_at from before the pair existed — whichever is
// newer, so a row parked back then keeps its verdict. The server ships THIS
// pair as the row's raw stamp (enrichment), so every replica re-checks the
// same two numbers against updated_at and can never disagree with it.
export function userRestStampOf(
  conv: { inbox_rest?: string | null; inbox_rest_at?: number | null; inbox_dormant_at?: number | null },
): { rest: UserRest; at: number } | null {
  const legacyAt = conv.inbox_dormant_at ?? 0;
  const at = conv.inbox_rest_at ?? 0;
  if (conv.inbox_rest && at && at >= legacyAt && (USER_RESTS as readonly string[]).includes(conv.inbox_rest)) {
    return { rest: conv.inbox_rest as UserRest, at };
  }
  if (legacyAt) return { rest: "dormant", at: legacyAt };
  return null;
}

// The verdict is a stamp that any later activity silently expires: honored
// while newer than the row's last activity, dead the moment a wake, a message,
// or a new turn bumps updated_at. No write un-files; the row simply moves on.
export function userRestOf(
  conv: { inbox_rest?: string | null; inbox_rest_at?: number | null; inbox_dormant_at?: number | null; updated_at: number },
): UserRest | null {
  const stamp = userRestStampOf(conv);
  return stamp && stamp.at >= conv.updated_at ? stamp.rest : null;
}

// The settle classifier writes its verdict AFTER the settle it describes, so a
// current verdict is always newer than the row's last activity. The next turn
// bumps updated_at past it and the verdict is stale until the next settle —
// during which the active arms of classifyWorkState win anyway. Same contract
// as userRestOf, deliberately.
export function isSettleVerdictCurrent(
  conv: { settle_verdict_at?: number | null; updated_at: number },
): boolean {
  return !!conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at;
}

// ── The working set (design C4) ─────────────────────────────────────────────

// The five capped windows the server scan reads and an honest replica must
// select identically. Single source: convex derives INBOX_WINDOW_CAP and
// INBOX_PINNED_CAP from this map.
export const INBOX_WINDOW_CAPS = {
  recent: 200,
  pinned: 100,
  dismissed: 200,
  stashed: 200,
  snoozed: 200,
  owned: 200,
  adopted: 100,
  // The owners model's two windows. Each reads only rows that are the
  // viewer's (nestedSeat, escalatedSeat), so a cap counts members. A nested
  // row pays the scan's full enrichment, and the flag-on CLI read sits
  // closest to Convex's budget (conversations.inboxReadBudget.test.ts), so
  // its window is small; an escalated row costs the scan no reads.
  nested: 25,
  escalated: 200,
} as const;

export type WorkingSetWindow = keyof typeof INBOX_WINDOW_CAPS;

export const WORKING_SET_WINDOWS = Object.keys(INBOX_WINDOW_CAPS) as readonly WorkingSetWindow[];

// Is this truncation flag one of the five windows (as opposed to a member or
// scan cap)? The compare drops a row whose every window overflowed.
export function isWorkingSetWindow(t: InboxTruncation): t is WorkingSetWindow {
  return (WORKING_SET_WINDOWS as readonly string[]).includes(t);
}

// How far back a row's stamp may be and still hold its window seat.
export const WORKING_SET_RECENCY_MS = 30 * 24 * 60 * 60 * 1000;
// A session that arrived from history (a newly linked machine's old
// transcripts, decision sd-2537): the server stamps history_import when its
// start predates its upload by more than this, and the inbox shows it only
// while its last activity is this recent. Search and history always have it;
// resuming it makes its activity current and it lands like any session.
export const HISTORY_IMPORT_INBOX_MS = 7 * 24 * 60 * 60 * 1000;

/** True for a history import too old to take a recent seat. */
export function isStaleHistoryImport(row: { history_import?: boolean | null; updated_at: number }, epoch: number): boolean {
  return !!row.history_import && row.updated_at < epoch - HISTORY_IMPORT_INBOX_MS;
}
// The fold: a clean gap this wide in the recent members' activity hides
// everything older behind the show-old toggle.
export const INBOX_FOLD_GAP_MS = 12 * 60 * 60 * 1000;

// The row fields membership and fold read. Facts (updated_at) ride the
// overlay, so the selection input is fresh for every covered row.
export interface WorkingSetRow extends InboxVisibilityRow, RollupRow, FinishedChildFacts {
  _id: string | { toString(): string };
  updated_at: number;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
  inbox_snoozed_until?: number | null;
  has_pending_messages?: boolean | null;
  /** Membership in the viewer's session_owners set, stamped by the caller. */
  owned_by_me?: boolean | null;
  /** The account that runs it. */
  user_id?: string | { toString(): string } | null;
  /** Under the owners model: when a person released it from its parent (the nested seat). */
  parent_released_at?: number | null;
  implicit_owner?: string | null;
  wait_up_at?: number | null;
  wait_up_count?: number | null;
  wait_up_person?: string | null;
  /** Arrived from history (HISTORY_IMPORT_INBOX_MS). */
  history_import?: boolean | null;
}

// A row someone filed on purpose: a pin, a dismiss, a stash or a snooze STAMP
// (the same stamps placement reads). ONE predicate for the recent window's
// eligibility and the fold's exemption, and the server's recent index pins
// the same four fields to absent (schema by_user_plain_updated), so the scan
// and the replica cut the recent window over the same rows.
// An adoption stamp files the row too: it holds its seat through the adopted
// window, and the server's recent index never reads a nested row at all.
export function isFiled(row: Pick<WorkingSetRow, "inbox_pinned_at" | "inbox_dismissed_at" | "inbox_stashed_at" | "inbox_snoozed_until" | "inbox_adopted_at">): boolean {
  return !!(row.inbox_pinned_at || row.inbox_dismissed_at || row.inbox_stashed_at || row.inbox_snoozed_until || row.inbox_adopted_at);
}

// Window eligibility BEFORE caps ([] = nonmember). Top-level rows only, after
// shouldShowInInbox — both checks live here so a caller cannot forget them.
// `viewer` is the person whose inbox this is: the owners model's two seats
// are theirs alone (nestedSeat, escalatedSeat).
export function inWorkingSet(row: WorkingSetRow, epoch: number, viewer?: ViewerRef): WorkingSetWindow[] {
  if (!shouldShowInInbox(row)) return [];
  const windows: WorkingSetWindow[] = [];
  const horizon = epoch - WORKING_SET_RECENCY_MS;
  // The recent window is for rows nobody filed. A filed row holds its seat
  // through its own window, or loses it there, never through activity: its
  // agent may still be running (a stash keeps it alive), and fresh activity
  // stamps on filed rows would crowd the plain rows out of the recent cap.
  const recentEligible =
    !isFiled(row) && (row.status === "active" || row.status === "completed") && row.updated_at >= horizon && !isStaleHistoryImport(row, epoch);
  // Under the owners model a subagent takes no recent seat (the server's
  // recent index reads top-level rows only, and a busy account's subagents
  // must not crowd its sessions out of the recent cap). One the viewer
  // released and owns takes the nested seat instead.
  if (recentEligible) {
    if (!(underOwnersModel(row) && row.is_subagent === true)) windows.push("recent");
    else if (nestedSeat(row, viewer)) windows.push("nested");
  }
  if (row.inbox_pinned_at) windows.push("pinned");
  if (row.inbox_adopted_at && row.inbox_adopted_at >= horizon) windows.push("adopted");
  // The server reads the hide windows over top-level rows only (is_subagent
  // pinned at the index), so an adopted child holds its seat through the
  // adopted window alone and files under its hide stamp by placement.
  // Under the owners model a nested row the viewer owns is a member like any
  // other, and the server's hide windows read every row but a subagent.
  const topLevel = underOwnersModel(row) ? row.is_subagent !== true : !isNestedIdentity(row);
  if (!row.inbox_killed_at && topLevel) {
    if (row.inbox_dismissed_at && row.inbox_dismissed_at >= horizon) windows.push("dismissed");
    if (row.inbox_stashed_at && row.inbox_stashed_at >= horizon) windows.push("stashed");
    if (row.inbox_snoozed_until) windows.push("snoozed");
  }
  // The owner seat alone — no recency, no status gate. Assignment means the
  // session is in that person's inbox until they act on it, whatever state it
  // is in (the server scan admits owned rows on the same terms).
  if (row.owned_by_me) windows.push("owned");
  // The escalated seat: a wait that reached the viewer holds its place while
  // it stands, whoever runs the session, like an owner seat.
  if (escalatedSeat(row, viewer, epoch)) windows.push("escalated");
  return windows;
}

const WINDOW_SORT_KEY: Record<Exclude<WorkingSetWindow, "owned">, (row: WorkingSetRow) => number> = {
  recent: (r) => r.updated_at,
  pinned: (r) => r.inbox_pinned_at ?? 0,
  dismissed: (r) => r.inbox_dismissed_at ?? 0,
  stashed: (r) => r.inbox_stashed_at ?? 0,
  snoozed: (r) => r.inbox_snoozed_until ?? 0,
  adopted: (r) => r.inbox_adopted_at ?? 0,
  // The server's by_user_subagent_released index reads newest release first.
  nested: (r) => r.parent_released_at ?? 0,
  // The server's by_wait_up_person index reads newest escalation first.
  escalated: (r) => r.wait_up_at ?? 0,
};

export type WorkingSetMember<Row extends WorkingSetRow = WorkingSetRow> = {
  row: Row;
  /** ELIGIBILITY windows (before caps): what the row's own stamps claim. */
  windows: WorkingSetWindow[];
};

// The shared selection, caps included: the union of the per-window top K over
// eligible rows. When a window overflows it names itself in `truncated` and the
// compare drops that window's rows on both sides — a capped window is dark to
// the proof. The owned window has no replicated order (server owner-row order),
// so under overflow it keeps an arbitrary K and relies on the flag.
export function selectWorkingSet<Row extends WorkingSetRow>(
  rows: Iterable<Row>,
  epoch: number,
  viewer?: ViewerRef,
): { members: Map<string, WorkingSetMember<Row>>; truncated: InboxTruncation[] } {
  const eligible: Array<{ id: string; member: WorkingSetMember<Row> }> = [];
  for (const row of rows) {
    const windows = inWorkingSet(row, epoch, viewer);
    if (windows.length === 0) continue;
    eligible.push({ id: String(row._id), member: { row, windows } });
  }
  const truncated = new Set<InboxTruncation>();
  const members = new Map<string, WorkingSetMember<Row>>();
  for (const w of WORKING_SET_WINDOWS) {
    const cap = INBOX_WINDOW_CAPS[w];
    let inWindow = eligible.filter((e) => e.member.windows.includes(w));
    if (inWindow.length > cap) {
      truncated.add(w);
      if (w !== "owned") {
        const key = WINDOW_SORT_KEY[w];
        inWindow = [...inWindow].sort((a, b) => key(b.member.row) - key(a.member.row));
      }
      inWindow = inWindow.slice(0, cap);
    }
    for (const e of inWindow) if (!members.has(e.id)) members.set(e.id, e.member);
  }
  return { members, truncated: INBOX_TRUNCATION_KINDS.filter((k) => truncated.has(k)) };
}

// ── The fold (design C4) ────────────────────────────────────────────────────

// A row someone filed on purpose is never fold material: a pin, a dismiss or a
// stash STAMP (the same stamps placement reads — a dismissed row sits in the
// dismissed bucket whether or not its stamp still holds a window seat), or an
// owner seat. ONE rule for the shared fold and the server's per-row flag
// (convex belowFoldFor); a parallel predicate keyed on window membership
// instead of the stamp diverged exactly at the 30-day stamp horizon (found by
// the generated-world property test, 2026-09-01).
export function isFoldExempt(row: WorkingSetRow, viewer?: ViewerRef): boolean {
  return isFiled(row) || !!row.owned_by_me || escalatedToViewer(row, viewer);
}

/** The person a selection is for: the viewer's user id, or null for none. */
export type ViewerRef = string | { toString(): string } | null | undefined;

/** The viewer is the person a standing wait reached whom no owner row names
 *  (wait_up_person), and no message has followed. Read off the row, so the
 *  next message or a hand-on ends it at once on every replica. */
export function escalatedToViewer(row: Pick<WorkingSetRow, "owners_model" | "wait_up_person" | "wait_up_count" | "message_count">, viewer: ViewerRef): boolean {
  return !!viewer && underOwnersModel(row) && String(row.wait_up_person ?? "") === viewer.toString() && waitReachedPeople(row);
}

/** The escalated window's seat: a wait that reached the viewer
 *  (escalatedToViewer) inside the same 30 days the server's
 *  by_wait_up_person range reads. */
export function escalatedSeat(row: WorkingSetRow, viewer: ViewerRef, epoch: number): boolean {
  return escalatedToViewer(row, viewer) && (row.wait_up_at ?? 0) >= epoch - WORKING_SET_RECENCY_MS;
}

/** The nested window's seat: a subagent the viewer owns as its implicit starter, released from its parent by a person or
 *  by its parent's end (by_user_subagent_released), until it is finished (finishedChild). An unreleased one escalates. */
export function nestedSeat(row: WorkingSetRow, viewer: ViewerRef): boolean {
  if (!viewer || !underOwnersModel(row) || row.is_subagent !== true || row.parent_released_at == null) return false;
  if (finishedChild(row)) return false;
  const me = viewer.toString();
  return String(row.user_id ?? "") === me && String(row.implicit_owner ?? "") === me;
}

// The per-row half of the fold, given the cut: exempt rows never fold, queued
// work (has_pending_messages) is about to move so it never folds either, and
// everything else folds when its activity is at or under the cut, the newest
// activity on the old side of the gap. A cutoff of 0 means no fold. The
// shared loop below and the server's per-row flag (convex belowFoldFor) both
// call this, so the two cannot diverge.
export function isBelowFoldAt(row: WorkingSetRow, cutoff: number, viewer?: ViewerRef): boolean {
  if (cutoff <= 0) return false;
  if (isFoldExempt(row, viewer)) return false;
  if (row.has_pending_messages) return false;
  return row.updated_at <= cutoff;
}

// Deterministic 12h gap cut by updated_at over members NOT filed on purpose
// (isFoldExempt): pinned, dismissed, stashed and owned rows are someone's
// explicit act and never fold (nor bridge a gap that should hide the caller's
// cruft). Rows outside the selection (CLI label extras, foreign channels) are
// fold exempt on every channel — they are simply not in `members`. Queued work
// (has_pending_messages) is about to move, so it never folds either, though
// it still counts toward the gap. Fold never changes membership; it splits
// the tally and the default rendering.
export function computeFold(
  members: ReadonlyMap<string, WorkingSetMember>,
  viewer?: ViewerRef,
): { belowFold: Set<string>; cutoff: number } {
  const candidates: Array<{ id: string; row: WorkingSetRow }> = [];
  for (const [id, m] of members) {
    if (isFoldExempt(m.row, viewer)) continue;
    candidates.push({ id, row: m.row });
  }
  candidates.sort((a, b) => b.row.updated_at - a.row.updated_at);
  let cutoff = 0;
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i - 1].row.updated_at - candidates[i].row.updated_at > INBOX_FOLD_GAP_MS) {
      cutoff = candidates[i].row.updated_at;
      break;
    }
  }
  const belowFold = new Set<string>();
  for (const c of candidates) {
    if (isBelowFoldAt(c.row, cutoff, viewer)) belowFold.add(c.id);
  }
  // A candidate folds with its present lead (see settleRiders): a finished
  // teammate older than the cut stays visible under a lead above it, and one
  // fresher than the cut folds away with a lead below it. Exempt rows are not
  // candidates and never fold, so a rider under a pinned lead stays shown.
  const candidateIds = new Set(candidates.map((c) => c.id));
  settleRiders(
    candidateIds,
    (id) => members.get(id)?.row,
    (riderId, leadId) => {
      if (belowFold.has(leadId)) belowFold.add(riderId);
      else belowFold.delete(riderId);
    },
    (id) => !candidateIds.has(id),
  );
  return { belowFold, cutoff };
}

// ── Row placement from replicated fields (design C3/C5) ─────────────────────

// Everything projectInbox needs on a row: the conversation's own semantic
// fields plus the overlay-owned facts. All optional except updated_at — a
// classifier must read an absent fact as unknown and fall back honestly.
export interface ProjectableInboxRow extends WorkingSetRow, Omit<OwnersModelRow, "updated_at">, MachineWaitRow {
  inbox_rest?: string | null;
  inbox_rest_at?: number | null;
  /** The Close marker (closedSession isClosedRow). */
  inbox_closed_at?: number | null;
  inbox_stash_hidden?: boolean | null;
  inbox_dimmed_at?: number | null; // Dim (inboxDim isDimmed)
  /** Legacy dormant-only stamp; userRestOf still honors it. */
  inbox_dormant_at?: number | null;
  anchor_id?: unknown;
  /** conversations.last_turn_origin: who started the latest turn. */
  last_turn_origin?: "person" | "machine" | null;
  armed_trigger_kind?: string | null;
  /** conversations.parked_wake_kind: a wake the server sees for this session — "run" (a live workflow run it spawned, on whatever machine), "blocker" (an open task on the held task's blocked_by), "worker" (a fleet worker it launched still holds its slot), "priority" (a priority's own session its priority holds asleep), "spawn" (an armed --spawn trigger it created) or "wait" (only waits stand: on the held task, or set elsewhere and still owed); "none" or absent otherwise. */
  parked_wake_kind?: string | null;
  /** The daemon's own status before any trust rule, when the row's agent_status carries the trusted one (the server's placeConversationRow, the web replica). Absent: agent_status is the raw status too. Read only by the pin backstop (WorkStateInput.pinSpeaks). */
  raw_agent_status?: string | null;
  /** pinPredatesUserMessage over the conversation, computed by the server (enrichInboxSessionRow) so the row carries a bit that flips at most once per pin rather than last_user_message_at, which moves on every tool call. rowPinPredatesTurn's fallback for a row with no last_turn_at. */
  pin_predates_user_message?: boolean | null;
  /** conversations.last_turn_at: when the latest turn of any origin opened (rowPinPredatesTurn). */
  last_turn_at?: number | null;
  /** conversations.thread_state_at: when the pin (thread_state_status) was written. */
  thread_state_at?: number | null;
  /** conversations.agent_type: a hosted conversation's routine never parks it. */
  agent_type?: string | null;
  // The pull request this session shepherds (prShepherd.refreshConversationPrStatus).
  // Presentation only: no bucket or work-state rule reads it.
  pr_status?: {
    pr_id: string;
    repository: string;
    number: number;
    title?: string;
    state: string;
    at: number;
  } | null;
  loop_state?: Pick<LoopState, "status" | "wakeup_at" | "fired_at" | "event_at"> | null;
  settle_verdict?: string | null;
  settle_verdict_at?: number | null;
  thread_state_status?: string | null;
  thread_state?: string | null;
  settle_ask?: { need?: string | null; stalled?: boolean; text: string } | null;
  owner_told?: boolean | null; // the settle reached its lead (ownerToldThisEpisode), answered by the server
  pending_api_error?: boolean | null;
  pending_api_error_kind?: string | null; recovery_until?: number | null;
  session_error?: string | null;
  /** conversations.started_at — when the session was created. The creation grace in inboxSortTimeOfRow is its only reader. */
  started_at?: number | null;
  /** The last USER message (conversations.last_message_preview / last_user_message). */
  last_message_preview?: string | null;
  last_user_message?: string | null;
  // Overlay-owned facts (INBOX_FACT_FIELDS).
  /** The daemon's own status (managed_sessions.agent_status), before any trust rule: a reader derives the verdict at its own clock (deriveLiveAt). */
  agent_status?: string | null;
  is_idle?: boolean | null;
  is_unresponsive?: boolean | null;
  awaiting_input?: boolean | null;
  last_turn_allows_park?: boolean | null;
  agent_status_updated_at?: number | null;
  /** The current agent_status is a session boundary, not a turn ending (managed_sessions.agent_status_boundary). */
  agent_status_boundary?: boolean | null;
  /** When the lead turn behind the current status ended (managed_sessions.turn_completed_at). Presentation and completion-dedupe only: no bucket or work-state rule reads it. */
  turn_completed_at?: number | null;
  hibernated_at?: number | null;
  last_heartbeat?: number | null;
  last_role_is_user?: boolean | null;
  auq_open?: boolean | null;
  daemon_alive_until?: number | null;
  producing_until?: number | null;
  child_asking?: boolean | null;
  child_asking_until?: number | null;
  child_live?: boolean | null;
  open_tasks?: unknown[] | null;
  open_tasks_at?: number | null;
}

// ── Live facts (design C1/C2) ────────────────────────────────────────────────
// The server derives a row's is_idle from inputs a replica never held: when
// the daemon last changed status, whether the newest message is a user turn,
// when the daemon's liveness lapses, and until when a child keeps the parent
// producing. Those now replicate as facts, and THIS function is the one idle
// rule: the overlay runs it at its epoch to stamp the row, the replica runs it
// at its own clock to render, and the time flip (computeBucketStale) runs it
// at each deadline on both sides. Every term is monotone in `t` for fixed
// facts (a grace passes, a heartbeat lapses, a status decays, production
// ends), so it only ever moves a row toward settled, never back. The status
// it trusts is the daemon's raw one, which is what a row ships: a verdict
// coerced at one instant does not replay at a later one.

export interface SessionIdleInput {
  /** managed_sessions.agent_status, coerced for heartbeat staleness by the caller. */
  agentStatus?: string;
  /** managed_sessions.agent_status_updated_at — when the daemon last *changed* the status. */
  agentStatusUpdatedAt?: number;
  hasPending: boolean;
  /** Last message (by sync order) is a non-interrupt user turn. */
  lastRoleIsUser: boolean;
  /** (now - conv.updated_at) < AGENT_IDLE_GRACE_MS. */
  recentlyUpdated: boolean;
  daemonAlive: boolean;
  now: number;
  /** Own heartbeat inside HEARTBEAT_ALIVE_MS, and conv.updated_at for the quiet cap. */
  ownHeartbeatAlive?: boolean;
  updatedAt?: number;
  /** openToolCallAt: when the newest message is a tool call still waiting on its result. */
  toolCallOpenAt?: number | null;
  /** conversations.agent_type. A hosted turn settles at once. */
  agentType?: string | null;
  /** Pin and settle facts. Required, so a caller cannot leave them off. A pin or verdict of this turn ends the quiet hold; an older pin does not. */
  declaredStatus: string | null;
  threadStateAt: number | null;
  lastTurnAt: number | null;
  /** Row's pin_predates_user_message, the no-last_turn_at fallback of rowPinPredatesTurn. */
  pinPredatesUserMessage: boolean | null;
  settleVerdict: string | null;
  settleVerdictAt: number | null;
  /** The lead was told and an agent owner answers the row. Ends the quiet hold (is_idle) for a statusless grok. Placement keeps the row's own owner fields. */
  ownerHanded?: boolean | null;
}

/** The same facts on a row. Required on deriveLiveAt, so a caller cannot leave them off. */
export interface PinVerdictFacts {
  thread_state_status: string | null;
  thread_state_at: number | null;
  last_turn_at: number | null;
  pin_predates_user_message: boolean | null;
  settle_verdict: string | null;
  settle_verdict_at: number | null;
}

// Direct last_turn_at against thread_state_at (rowPinPredatesTurn), not the carried bit: a machine-opened turn does not keep an old pin.
function pinOlderThanTurn(i: SessionIdleInput): boolean {
  if (i.lastTurnAt != null) return i.lastTurnAt > (i.threadStateAt ?? 0);
  return i.pinPredatesUserMessage === true;
}

/** The lead was told and an agent owner answers the row. A caller that already decided passes owner_handed. */
export function ownerHandedOf(row: { owner_handed?: boolean | null; owner_told?: boolean | null } & Partial<OwnersModelRow>): boolean {
  if (typeof row.owner_handed === "boolean") return row.owner_handed;
  return agentAnswersRow(row) && row.owner_told === true;
}

function turnVerdictEndsHold(i: SessionIdleInput): boolean {
  if (i.ownerHanded === true) return true;
  const status = i.declaredStatus;
  if ((status === "blocked" || status === "dormant" || status === "done") && !pinOlderThanTurn(i)) return true;
  return isSettleVerdictCurrent({ settle_verdict_at: i.settleVerdictAt, updated_at: i.updatedAt ?? 0 })
    && (i.settleVerdict === "needs_input" || i.settleVerdict === "done" || i.settleVerdict === "machine_wait");
}

export function sessionQuietHold(i: SessionIdleInput): boolean {
  // A statusless grok stays working on its own heartbeat for 20 minutes, unless a pin or settle verdict of this turn says otherwise.
  if (i.agentStatus || i.agentType !== "grok" || !i.ownHeartbeatAlive || i.updatedAt == null || i.now - i.updatedAt >= SUBAGENT_TOOL_CALL_CAP_MS || (i.daemonAlive && toolCallIsWork(i.toolCallOpenAt, i.now)) || turnVerdictEndsHold(i)) return false;
  return i.daemonAlive ? !i.hasPending && !i.lastRoleIsUser && !i.recentlyUpdated : !i.recentlyUpdated;
}

// Whether a top-level session is idle (agent finished its turn, ball in the
// user's court). The subtle part is the grace window that avoids flickering to
// "needs input" the instant an assistant turn ends.
//
// When the daemon reports a definite status, the grace is measured from
// `agentStatusUpdatedAt` (the moment the Stop hook flipped the agent to
// idle/stopped) — NOT from `conv.updated_at`. The conversation's updated_at is
// bumped by every synced message, so a large message backlog draining in after
// a turn ends keeps `recentlyUpdated` true for minutes and would otherwise pin a
// finished agent in "working" long past the grace. Once the status has settled
// past the grace, the agent is genuinely waiting on the user, so we ignore both
// the updated_at churn and a lagging last_message_role (the final assistant turn
// may not have synced yet). When the status timestamp is absent (legacy
// sessions), fall back to the conv.updated_at recency gate.
export function isSessionIdle(input: SessionIdleInput): boolean {
  const {
    agentStatus,
    agentStatusUpdatedAt,
    hasPending,
    lastRoleIsUser,
    recentlyUpdated,
    daemonAlive,
    now,
  } = input;

  if (agentStatus) {
    if (ACTIVE_AGENT_STATUSES.has(agentStatus)) return false;
    if (hasPending) return false; // queued work — agent isn't waiting on the user
    if (agentStatus === "hibernated") return true;
    // A hosted turn's settle is the engine's own word, written as the turn
    // ends; there is no hook between tool calls to flicker, so no grace. A
    // finished answer stopped reading as "Working on it" for 45 seconds.
    if (isHostedAgentType(input.agentType)) return true;
    const settled =
      agentStatusUpdatedAt !== undefined &&
      now - agentStatusUpdatedAt >= AGENT_IDLE_GRACE_MS;
    if (settled) return true;
    // Within the grace (or no status timestamp): stay conservative.
    return !lastRoleIsUser && !recentlyUpdated;
  }

  // An open tool call is work: a run closed a session mid-check (ct-116837).
  if (daemonAlive && toolCallIsWork(input.toolCallOpenAt, now)) return false;
  if (sessionQuietHold(input)) return false;
  return daemonAlive ? !hasPending && !lastRoleIsUser && !recentlyUpdated : !recentlyUpdated;
}

export interface LiveFactsRow extends MachineWaitRow, RunsInParentFacts {
  status?: string | null;
  agent_type?: string | null;
  updated_at: number;
  message_count?: number | null;
  has_pending_messages?: boolean | null;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
  inbox_snoozed_until?: number | null;
  /** The daemon's own status before any trust rule (managed_sessions.agent_status). */
  agent_status?: string | null;
  agent_status_updated_at?: number | null;
  last_heartbeat?: number | null;
  daemon_alive_until?: number | null;
  producing_until?: number | null;
  child_asking_until?: number | null; recovery_until?: number | null;
  last_role_is_user?: boolean | null;
  auq_open?: boolean | null;
  awaiting_input?: boolean | null;
  open_tasks?: unknown[] | null;
  open_tasks_at?: number | null;
  loop_state?: Pick<LoopState, "status" | "wakeup_at"> | null;
  /** conversations.activity: with last_role_is_user, whether a tool call is still open (openToolCallAt). */
  activity?: { at: number } | null;
  settle_verdict?: string | null;
  settle_verdict_at?: number | null;
  pin_predates_user_message?: boolean | null;
  /** Set by a caller that already decided (server stamp). Else derived from owner_told and the owners fields. */
  owner_handed?: boolean | null;
  owner_told?: boolean | null;
  owners_model?: boolean | null;
  org_role_id?: unknown;
  owner_session_id?: unknown;
  wait_up_count?: number | null;
}

export type LiveFacts = {
  agent_status: string | null;
  is_idle: boolean;
  is_unresponsive: boolean;
  awaiting_input: boolean;
  daemon_alive: boolean;
};

// The row's own heartbeat is inside the liveness window at instant `t`.
export function rowHeartbeatAliveAt(row: { last_heartbeat?: number | null }, t: number): boolean {
  return row.last_heartbeat != null && t - row.last_heartbeat < HEARTBEAT_ALIVE_MS;
}

// The status a row's facts are trusted to say at `t`: the trust rules over the
// daemon's raw status, the only status a row carries. A verdict does not
// replay, since working decays to idle past the trust TTL while the heartbeat
// lives and to stopped once it lapses, but idle stays idle (ct-56054). Every
// reader that shows or branches on what the agent is doing reads this, never
// the raw field.
export function trustedStatusAt(
  row: Pick<LiveFactsRow, "agent_status" | "updated_at" | "last_heartbeat" | "open_tasks" | "open_tasks_at">,
  t: number,
): string | undefined {
  // isLiveAt: the row's own heartbeat inside the window (the liveness set and
  // the heartbeat map are populated together, so this IS membership).
  const heartbeatAlive = rowHeartbeatAliveAt(row, t);
  const verifiedWaiting = openTasksVouchForWaiting(row.open_tasks_at, row.open_tasks?.length ?? 0, heartbeatAlive);
  return trustedAgentStatus(row.agent_status ?? undefined, row.updated_at, t, heartbeatAlive, verifiedWaiting);
}

export function deriveLiveAt(row: LiveFactsRow & PinVerdictFacts, t: number): LiveFacts {
  const msgs = row.message_count ?? 0;
  const hasPending = !!row.has_pending_messages;
  const agentStatus = trustedStatusAt(row, t);
  // A stopped agent is never connected, whatever the user's other daemons say.
  const daemonAlive = agentStatus !== "stopped" && row.daemon_alive_until != null && t < row.daemon_alive_until;
  const recentlyUpdated = t - row.updated_at < AGENT_IDLE_GRACE_MS;
  const lastRoleIsUser = !!row.last_role_is_user;
  const isUnresponsive = (agentStatus !== "hibernated" || hasPending) && isUnservedSession({
    status: row.status ?? "active", agentType: row.agent_type, runsInParent: runsInParentProcess(row), daemonAlive, lastRoleIsUser, hasPending, recentlyUpdated,
  });
  const idleInput: SessionIdleInput = {
    agentStatus,
    agentStatusUpdatedAt: row.agent_status_updated_at ?? undefined,
    hasPending,
    lastRoleIsUser,
    recentlyUpdated,
    daemonAlive, ownHeartbeatAlive: rowHeartbeatAliveAt(row, t),
    now: t, updatedAt: row.updated_at,
    toolCallOpenAt: rowToolCallOpenAt(row),
    agentType: row.agent_type,
    declaredStatus: row.thread_state_status, threadStateAt: row.thread_state_at, lastTurnAt: row.last_turn_at,
    pinPredatesUserMessage: row.pin_predates_user_message, settleVerdict: row.settle_verdict, settleVerdictAt: row.settle_verdict_at,
    ownerHanded: ownerHandedOf(row),
  };
  let isIdle = isSessionIdle(idleInput);
  // An open AskUserQuestion poll is the agent blocking on the user: needs
  // input, never working. The poll fact is the probe's answer; a row from an
  // older channel carries only the epoch's awaiting_input, which is the same
  // answer already gated on not-idle.
  let awaitingInput = false;
  if ((!isIdle || agentStatus === "hibernated") && msgs > 0 && (row.auq_open ?? row.awaiting_input ?? false)) {
    awaitingInput = true;
    isIdle = true;
  }
  return { agent_status: agentStatus ?? null, is_idle: isIdle, is_unresponsive: isUnresponsive, awaiting_input: awaitingInput, daemon_alive: daemonAlive };
}

// The machine-delivered-last-turn rule behind every structural park: an armed
// trigger/loop home parks only while the machine delivered the last user turn
// (or there is none) — a human who spoke last is triaging the session. Prefers
// the replicated `last_turn_allows_park` fact (the server computed it from the
// newest message, including the probed fallback the preview lacks); falls back
// to the preview fields for rows the overlay has not covered.
export function rowLastTurnAllowsPark(row: Pick<ProjectableInboxRow, "last_turn_allows_park" | "last_message_preview" | "last_user_message">): boolean {
  if (typeof row.last_turn_allows_park === "boolean") return row.last_turn_allows_park;
  const preview = row.last_message_preview ?? row.last_user_message ?? null;
  return !preview || isMachineDeliveredMessage(preview);
}

// A subagent child of the row is still producing at instant `t`.
export function childProducingAt(row: { producing_until?: number | null }, t: number): boolean {
  return row.producing_until != null && t < row.producing_until;
}

// A child of this row is asking at instant t: the child_asking fact, bounded by
// child_asking_until. The server's placement and the replica's both read it.
export function childAskingAt(row: { child_asking?: boolean | null; child_asking_until?: number | null }, t: number): boolean {
  return !!row.child_asking && (row.child_asking_until == null || t < row.child_asking_until);
}
