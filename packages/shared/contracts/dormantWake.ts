// What wakes a Dormant session, and when. A parked session is only safe to
// ignore when the reader can see the wake it waits on, so this names the
// soonest real wake the row knows about (a running workflow or background
// task, a subagent still producing, a trigger or /loop and its countdown, a run
// it started, a task or a wait it waits on, and why the server no longer
// vouches for a run or wait the classifier dropped), or says plainly that
// nothing is scheduled and when the row comes back to the person.
//
// Pure and isomorphic: web, mobile and the server each pass their own trigger
// row shape. The words for a wake stay with each surface (web
// components/inbox/dormantWake.ts dormantWakeLabel).
import { DORMANT_CLAIM_TTL_MS } from "./agentStatus";
import { rowKeptForRecords, rowParkedWakeLive, rowRecoveryWaits } from "./inboxPlacement";
import { MACHINE_WAIT_SHOWN_MS, queueWaitSince } from "./machineWait";
import { threadStateHeadline, threadStateRows } from "./threadState";

/** What a trigger row must carry for the wake to read it. */
export interface DormantTriggerRow {
  task: {
    _id?: string | null;
    status: string;
    run_at?: number | null;
    schedule_type?: string;
    originating_conversation_id?: string | null;
    created_by_conversation_id?: string | null;
    event_filter?: { event_type: string; pr_number?: number | null; repository?: string | null } | null;
  };
}

export type DormantWake<T extends DormantTriggerRow = DormantTriggerRow> =
  /** A workflow run in this session is still going. */
  | { kind: "workflow"; name: string }
  /** Background commands or Monitors the turn ended on. */
  | { kind: "background"; count: number; what: string }
  /** A subagent or worker of this session is still producing. */
  | { kind: "workers" }
  /** The soonest armed trigger or /loop into the session. */
  | { kind: "trigger"; row: T; others: number }
  /** The row says a trigger is armed, but the roster has not loaded it. */
  | { kind: "trigger_unloaded" }
  /** The server sees a live run this session started (parked_wake_kind "run"). */
  | { kind: "run" }
  /** An open task on the held task's blocked_by (parked_wake_kind "blocker"). */
  | { kind: "blocker" }
  /** A `cast spawn --subagent` worker it launched has not ended: queued for a
   *  machine, running, or pinned dormant on a wake of its own (parked_wake_kind
   *  "worker"). Its end or report wakes the session. */
  | { kind: "worker" }
  /** A priority's own session that its priority holds asleep (parked_wake_kind
   *  "priority" or "priority_rest"): set aside, quiet, snoozed, or evaluating with its next check ahead.
   *  A restore, the snooze's end or the check wakes it. */
  | { kind: "priority" }
  /** An armed `--spawn` trigger it created (parked_wake_kind "spawn"): each run
   *  is its worker and reports to it. */
  | { kind: "spawn" }
  /** Stopped by a usage limit or a sign-in, and codecast continues it by
   *  itself (recovery_until), or its machine is `kept` for its records and only
   *  a message wakes it before that ends. `reason` is the stop's kind. */
  | { kind: "recovery"; reason: "limit" | "auth"; kept: boolean }
  /** Only waits stand (parked_wake_kind "wait"): on the held task, or set on
   *  another. The row does not say which wait, nor who set it. */
  | { kind: "wait" }
  /** A wait or run stamp quiet past PARKED_WAKE_TTL_MS: the wake may still
   *  come, but nothing has confirmed it since `since`. */
  | { kind: "unconfirmed"; wake: "wait" | "run"; since: number }
  | { kind: "snoozed"; at: number }
  /** The person filed it here themselves. */
  | { kind: "parked" }
  /** The agent declared dormant and named a wake nothing here can see (another
   *  session's reply, a blocker, mail). It returns to the person at `back`. */
  | { kind: "claim"; what: string | null; back: number }
  /** A message is queued for it, and its machine has not had it long enough to
   *  read as stuck (MACHINE_WAIT_SHOWN_MS). */
  | { kind: "arriving" }
  /** A message queued for it that its machine has not taken: its delivery wakes
   *  the session (machineWait.ts). `machine` is its name, when the caller knows it. */
  | { kind: "undelivered"; machine: string | null; since: number | null }
  /** Waiting in the work queue (start_queue_key): the queue's drain starts it
   *  when a machine has room. `place` is its place (1 = next), when known. */
  | { kind: "queued"; place: number | null };

export interface DormantWakeSession {
  agent_status?: string | null;
  agent_task_id?: string | null;
  start_queue_key?: number | null;
  has_pending?: boolean | null;
  /** The queue's clock and what holds it (queueWaitSince). */
  pending_since?: number | null;
  thread_state_at?: number | null;
  last_turn_at?: number | null;
  turn_completed_at?: number | null;
  cloud_placement?: string | null;
  migration_batch_id?: string | null;
  updated_at?: number;
  user_rest?: string | null;
  inbox_snoozed_until?: number | null;
  producing_until?: number | null;
  armed_trigger_kind?: string | null;
  parked_wake_kind?: string | null;
  pending_api_error?: boolean | null;
  pending_api_error_kind?: string | null;
  recovery_until?: number | null;
  session_error?: string | null;
  last_turn_origin?: string | null;
  /** The pane's heartbeat, which vouches for the daemon's open-task report (sessionActivity). */
  last_heartbeat?: number | null;
  workflow_run_id?: string | null;
  workflow_run_status?: string | null;
  workflow_run_name?: string | null;
  is_workflow_sub?: boolean;
  thread_state?: string | null;
  /** The daemon's checked report of the work the turn ended on. Watch rows
   *  draw shells and Monitors; a Workflow run or background Agent appears only
   *  here. */
  open_tasks?: Array<{ kind: string; description?: string; command?: string }> | null;
  /** When the daemon last published that report: with its heartbeat, whether it still vouches for it (openTasksVouchForWaiting). */
  open_tasks_at?: number | null;
}

/** A background shell or Monitor a surface watches live (web useLiveWatchRows). */
export type DormantWatch = { kind?: string; description?: string; command?: string };

const ARMED = new Set(["scheduled", "running"]);

export const isArmedTrigger = (row: DormantTriggerRow): boolean => ARMED.has(row.task.status);

/** True when a trigger spawns fresh child sessions (`--spawn`) rather than
 *  firing into this session: no originating home, attached only through
 *  created_by_conversation_id or the run's own agent_task_id. Clean recurring
 *  runs stay silent and only failures, unreported exits, or `--needs-attention`
 *  wake the creator, so its `run_at` countdown is never this session's
 *  scheduled wake. */
export const isSpawnOnlyTrigger = (
  row: DormantTriggerRow,
  session?: Pick<DormantWakeSession, "agent_task_id">,
): boolean =>
  !row.task.originating_conversation_id &&
  (!!row.task.created_by_conversation_id || (!!session?.agent_task_id && row.task._id === session.agent_task_id));

// The soonest wake first: a running trigger, then the earliest run_at. An event
// trigger has no time and sorts after every timed one.
function soonest<T extends DormantTriggerRow>(rows: T[]): T | null {
  let best: T | null = null;
  const key = (r: T) => (r.task.status === "running" ? -Infinity : r.task.run_at ?? Infinity);
  for (const r of rows) if (!best || key(r) < key(best)) best = r;
  return best;
}

// The wake the agent named in its pinned state: a `Next:` or `Waiting:` line
// when it wrote one, else the headline.
function namedWake(state: string | null | undefined): string | null {
  const text = state?.trim();
  if (!text) return null;
  const row = threadStateRows(text).find((r) => r.label === "Next" || r.label === "Waiting" || r.label === "Wakes");
  return (row?.text ?? threadStateHeadline(text)).replace(/`/g, "") || null;
}

/** The row's own workflow run, when one is still going in this session. */
export function runningWorkflowName(session: DormantWakeSession): string | null {
  if (!session.workflow_run_id || session.is_workflow_sub) return null;
  if (session.workflow_run_status !== "running" && session.workflow_run_status !== "pending") return null;
  return session.workflow_run_name || "workflow";
}

export function dormantWakeOf<T extends DormantTriggerRow>(
  session: DormantWakeSession,
  triggers: T[],
  watches: DormantWatch[],
  now: number,
  queuePlace: number | null = null,
): DormantWake<T> {
  if (session.user_rest === "dormant") return { kind: "parked" };
  if (session.inbox_snoozed_until && session.inbox_snoozed_until > now) return { kind: "snoozed", at: session.inbox_snoozed_until };
  const workflowName = runningWorkflowName(session);
  if (workflowName) return { kind: "workflow", name: workflowName };
  if (watches.length > 0) {
    const first = watches[0];
    const what = (first.description || first.command?.split("\n").find((l) => l.trim()) || "").trim();
    return { kind: "background", count: watches.length, what };
  }
  const open = session.open_tasks ?? [];
  const workflow = open.find((t) => t.kind === "workflow");
  if (workflow) return { kind: "workflow", name: workflow.description || "workflow run" };
  if (open.some((t) => t.kind === "agent") || (session.producing_until != null && now < session.producing_until)) return { kind: "workers" };
  if (open.length > 0) {
    const first = open[0];
    return { kind: "background", count: open.length, what: (first.description || first.command || "").trim() };
  }
  return sleepingWakeOf(session, triggers, now, queuePlace);
}

type ParkWake = Extract<DormantWake<never>, { kind: "run" | "blocker" | "worker" | "priority" | "spawn" | "wait" | "unconfirmed" }>;
export type SleepingWake<T extends DormantTriggerRow> = Extract<DormantWake<T>, { kind: "trigger" | "trigger_unloaded" | "claim" | "recovery" | "arriving" | "undelivered" | "queued" }> | ParkWake;

/** The wake of a row with no work of its own running: its start in the work
 *  queue (`queuePlace` from the queue's places), a trigger, a server-seen park,
 *  or the agent's unverified claim. */
export function sleepingWakeOf<T extends DormantTriggerRow>(session: DormantWakeSession, triggers: T[], now: number, queuePlace: number | null = null): SleepingWake<T> {
  if (session.start_queue_key != null) return { kind: "queued", place: queuePlace };
  if (rowRecoveryWaits(session, now)) return { kind: "recovery", reason: session.pending_api_error_kind === "auth" ? "auth" : "limit", kept: rowKeptForRecords(session) };
  const armed = triggers.filter((r) => isArmedTrigger(r) && !isSpawnOnlyTrigger(r, session));
  const next = soonest(armed);
  if (next) return { kind: "trigger", row: next, others: armed.length - 1 };
  if ((session.armed_trigger_kind ?? "none") !== "none") return { kind: "trigger_unloaded" };
  // A creator with an armed --spawn trigger is already stamped parked_wake_kind
  // "spawn" by the server (hasArmedSpawnTrigger); a dormant RUN of that trigger
  // has "none" and must not borrow a spawn wake it does not own.
  const park = serverParkOf(session, now);
  if (park) return park;
  if (session.has_pending) {
    const since = queueWaitSince(session);
    if (since == null || now - since < MACHINE_WAIT_SHOWN_MS) return { kind: "arriving" };
    // On a queue older than the field, updated_at is the newest message's, not the wait's.
    return { kind: "undelivered", machine: null, since: session.pending_since == null ? null : since };
  }
  return { kind: "claim", what: namedWake(session.thread_state), back: (session.updated_at ?? now) + DORMANT_CLAIM_TTL_MS };
}

/** The server-seen park on the row (parked_wake_kind), judged by the
 *  classifier's own rule (rowParkedWakeLive): a live one is named as a wake,
 *  one it dropped (quiet past its trust) is named unconfirmed rather than hidden. */
export function serverParkOf(session: Pick<DormantWakeSession, "parked_wake_kind" | "updated_at">, now: number): ParkWake | null {
  const kind = session.parked_wake_kind === "priority_rest" ? "priority" : session.parked_wake_kind;
  if (kind !== "run" && kind !== "blocker" && kind !== "worker" && kind !== "priority" && kind !== "spawn" && kind !== "wait") return null;
  const row = { parked_wake_kind: kind, updated_at: session.updated_at ?? now };
  if (rowParkedWakeLive(row, now)) return { kind };
  return { kind: "unconfirmed", wake: kind === "run" ? "run" : "wait", since: row.updated_at };
}

/** A park the classifier counts as a wake right now. */
export const isLivePark = (wake: DormantWake<any> | null): boolean => wake?.kind === "run" || wake?.kind === "blocker" || wake?.kind === "worker" || wake?.kind === "priority" || wake?.kind === "spawn" || wake?.kind === "wait";
