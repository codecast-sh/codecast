/**
 * Client-side mirror of the server's migration planning rule
 * (convex/sessionMigrations.ts planMigration): which sessions can go to a
 * chosen destination, and why the rest cannot. The server re-derives this
 * when the batch is created, so this only decides what the list greys out and
 * what the confirm dialog says. Pure, so it is testable.
 */

import { ASKED_TO_START_THERE, isUnstartedStage, ranSince, STILL_STARTING_THERE, WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { tActive, type TranslateFn } from "@codecast/shared/i18n";
import { formatElapsedClock } from "../components/workingStatus";

export type MigrationCandidate = {
  _id: string;
  short_id: string | null;
  title: string | null;
  owner_device_id: string | null;
  agent_type: string | null;
  project_path: string | null;
  worktree_name: string | null;
  worktree_branch: string | null;
  updated_at: number;
  has_pending_messages: boolean;
  migration: { batch_id: string; migration_id: string } | null;
  cloud_placement: string | null;
  inbox_stashed_at: number | null;
  inbox_dismissed_at: number | null;
  /** Why the server will not move it on its own (a workflow step, an in-process subagent). */
  held_reason?: string | null;
};

export type MigrationDevice = {
  device_id: string;
  is_remote: boolean;
  online: boolean;
  label?: string;
};

export type EligibilityReasonCode =
  | "no_target"
  | "held"
  | "migrating"
  | "placing"
  | "not_claude"
  | "same_device"
  | "cloud_to_cloud"
  | "source_offline"
  | "no_online_laptop"
  | "not_on_cloud"
  | "target_offline";

export type Eligibility =
  | { ok: true; direction: "to_cloud" | "to_local" }
  | { ok: false; code: EligibilityReasonCode; reason: string };

const CLAUDE_TYPES = new Set(["claude", "claude_code", "claude-code", ""]);

export function eligibilityFor(
  c: MigrationCandidate,
  target: MigrationDevice | undefined,
  devices: MigrationDevice[],
): Eligibility {
  if (!target) return { ok: false, code: "no_target", reason: "pick a destination" };
  if (c.held_reason) return { ok: false, code: "held", reason: c.held_reason };
  if (c.migration) return { ok: false, code: "migrating", reason: `already migrating (${c.migration.batch_id})` };
  if (c.cloud_placement === "pending") return { ok: false, code: "placing", reason: "still being placed on the cloud host" };
  if (!CLAUDE_TYPES.has((c.agent_type ?? "").toLowerCase())) return { ok: false, code: "not_claude", reason: "only Claude Code sessions can be transferred" };
  if (c.owner_device_id === target.device_id) return { ok: false, code: "same_device", reason: "already here" };
  const owner = devices.find((d) => d.device_id === c.owner_device_id);
  if (target.is_remote) {
    if (owner?.is_remote) return { ok: false, code: "cloud_to_cloud", reason: "cloud-to-cloud moves are not supported" };
    // Only the owner holds the transcript and worktree; it must be up to push them.
    if (owner && !owner.online) return { ok: false, code: "source_offline", reason: `${owner.label ?? "its machine"} is offline` };
    const anyLocalOnline = devices.some((d) => !d.is_remote && d.online);
    if (!anyLocalOnline) return { ok: false, code: "no_online_laptop", reason: "no online laptop can run the transfer" };
    return { ok: true, direction: "to_cloud" };
  }
  if (!owner?.is_remote) return { ok: false, code: "not_on_cloud", reason: "not on a cloud host (use Run on this device instead)" };
  if (!target.online) return { ok: false, code: "target_offline", reason: `${target.label ?? "the destination"} is offline` };
  return { ok: true, direction: "to_local" };
}

export type MigrationRowStatus =
  | "queued" | "waiting_idle" | "quiescing" | "transferring" | "switching" | "resuming" | "done" | "failed" | "cancelled";

export const ROW_STATUS_LABEL: Record<MigrationRowStatus, string> = {
  queued: "queued",
  waiting_idle: "waiting for turn",
  quiescing: "stopping",
  transferring: "transferring",
  switching: "handing off",
  resuming: "resuming",
  done: "done",
  failed: "failed",
  cancelled: "cancelled",
};

export function isRowActive(status: string): boolean {
  return status === "waiting_idle" || status === "quiescing" || status === "transferring" || status === "switching" || status === "resuming";
}

export function isRowTerminal(status: string): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

/** One session in a migration batch, as sessionMigrations.listBatches returns it. */
export type MigrationBatchRow = {
  /** This attempt's runner reads the wait again while it waits; one from before Move now does not. */
  rereads_wait?: boolean;
  /** This attempt gave the session to the destination. */
  handed_off?: boolean;
  migration_id: string;
  conversation_id: string;
  title: string | null;
  short_id: string | null;
  direction: "to_cloud" | "to_local";
  from_device_id: string | null;
  to_device_id: string;
  executor_device_id: string;
  status: MigrationRowStatus;
  stage: string | null;
  error: string | null;
  attempt: number;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
  destination_path: string | null;
  verification: string | null;
  /** Why a queued row may not start yet: one of its machines is switched off. */
  waiting_on?: string | null;
};

export type MigrationBatch = {
  resource_offload?: import("@codecast/shared/contracts/resourceOffloadIntent").ResourceOffloadIntent;
  batch_id: string;
  to_device_id: string;
  created_at: number;
  updated_at: number;
  cancelled_at: number | null;
  wait_for_idle_ms: number;
  interrupt_on_timeout?: boolean;
  /** The attempt a person pressed Move now on; a later attempt waits in full again. */
  move_now_attempt?: number | null;
  concurrency: number;
  executor_device_ids: string[];
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  active: number;
  queued: number;
  state: "running" | "done" | "partial" | "failed" | "cancelled" | "empty";
  rows: MigrationBatchRow[];
};

/** A row of a batch being cancelled reads cancelled while queued, so a stale push cannot flash it back. */
export function effectiveRowStatus(b: { cancelled_at: number | null }, r: { status: MigrationRowStatus }): MigrationRowStatus {
  return b.cancelled_at && r.status === "queued" ? "cancelled" : r.status;
}

/** A just-created batch the server has not echoed yet: its rows still carry the client stub ids. */
export function batchAwaitingEcho(b: { batch_id: string; rows: Array<{ migration_id: string }> }): boolean {
  return b.rows.some((r) => r.migration_id.startsWith(`${b.batch_id}:`));
}

/** Wait-for-idle presets, in ms. 0 = interrupt a running turn immediately. */
export const WAIT_PRESETS: Array<{ value: number; label: string }> = [
  { value: 0, label: "Interrupt right away" },
  { value: 2 * 60_000, label: "Wait up to 2 minutes" },
  { value: 10 * 60_000, label: "Wait up to 10 minutes" },
  { value: 30 * 60_000, label: "Wait up to 30 minutes" },
  { value: 60 * 60_000, label: "Wait up to an hour" },
];

/** Sessions the batch hand-off should mention as mid-turn. */
export const MID_TURN_STATUSES: ReadonlySet<string> = new Set(["working", "thinking", "compacting"]);

/** How long a batch may sit with nothing started before the UI suspects the executor never picked it up. */
export const BATCH_UNCLAIMED_WARN_MS = 45_000;

export function batchLooksUnclaimed(b: { created_at: number; rows: Array<{ status: string; waiting_on?: string | null }> }, now: number): boolean {
  const started = b.rows.some((r) => r.status !== "queued" && r.status !== "cancelled");
  return !started && b.rows.some((r) => r.status === "queued" && !r.waiting_on) && now - b.created_at > BATCH_UNCLAIMED_WARN_MS;
}

/** The newest migration of one conversation in the batch list, with its batch. */
export function conversationMigrationOf(
  batches: MigrationBatch[] | null | undefined,
  conversationId: string | undefined,
): { batch: MigrationBatch; row: MigrationBatchRow } | null {
  if (!batches || !conversationId) return null;
  let best: { batch: MigrationBatch; row: MigrationBatchRow } | null = null;
  for (const batch of batches) {
    const row = batch.rows.find((r) => r.conversation_id === conversationId);
    if (row && (!best || batch.created_at > best.batch.created_at)) best = { batch, row };
  }
  return best;
}

// How long a landed move's green line and a failed move's retry stay up.
export const MIGRATION_DONE_LINGER_MS = 8_000;
export const MIGRATION_FAILED_LINGER_MS = 10 * 60_000;

/** The steps a move passes through, in order, as its banner draws them. */
export const MOVE_STEPS = ["Prepare", "Stop", "Copy", "Start"] as const;
const STEP_OF: Partial<Record<MigrationRowStatus, number>> = { queued: 0, waiting_idle: 0, quiescing: 1, transferring: 2, switching: 3, resuming: 3 };

export type MigrationMoveView =
  | {
      phase: "moving"; status: MigrationRowStatus; label: string; detail: string | null; tone: "active" | "warn"; startedAt: number; cancellable: boolean;
      /** Index into MOVE_STEPS. */
      step: number;
      /** When the wait for the turn runs out; null outside that wait. */
      waitEndsAt: number | null;
      /** Whether the turn is cut when that wait runs out; else the move gives up and the session stays. */
      interrupts: boolean;
      /** The person can end the wait: this move is one session, still waits for its turn, and its runner would notice. */
      canMoveNow: boolean;
      /** Which try this is, for Move now. */
      attempt: number;
      /** The page that acts on all of its sessions, when it is one of several. */
      page: string | null;
    }
  /** Handed over, but the destination has not started the session yet. */
  | { phase: "landed"; label: string }
  | { phase: "done"; label: string }
  /**
   * `recovery` acts on this session alone: run the move again, or, once it was
   * handed over, start it on the destination. `page` is where a move of several,
   * or one that frees a machine, is taken up again.
   */
  | { phase: "failed"; label: string; recovery: "retry" | "start" | null; page: string | null };

/** The page listing every move, where one of several sessions is cancelled or retried whole. */
export const MOVES_PAGE = "/settings/migrate";

/**
 * Handed over, but not known to run there. Its row is done, or failed where a
 * move counts only once the session runs (an offload), with the resume still open.
 */
export function landedUnstarted(row: Pick<MigrationBatchRow, "status" | "stage">): boolean {
  return (row.status === "done" || row.status === "failed") && isUnstartedStage(row.stage);
}

/** What a move that landed without starting the session says, in its banner and in the list of moves. */
export function landedLabel(row: Pick<MigrationBatchRow, "stage">, dest: string, t: TranslateFn = tActive): string {
  if (row.stage === ASKED_TO_START_THERE) return t("Moved to {dest} · asked it to start there", { dest });
  return row.stage?.endsWith(STILL_STARTING_THERE) ? t("Moved to {dest} · still starting there", { dest }) : t("Moved to {dest} · not started there yet, a message starts it", { dest });
}

/** Whether what a failed handoff offers is out of date: the session has run since, or another machine has it now. */
export function startSuperseded(row: MigrationBatchRow, session: { owner_device_id?: string | null; agent_status?: string | null; agent_status_updated_at?: number | null } | undefined): boolean {
  return !!session && ((!!session.owner_device_id && session.owner_device_id !== row.to_device_id) || ranSince(session, settledAtOf(row)));
}

export const settledAtOf = (row: Pick<MigrationBatchRow, "finished_at" | "updated_at">): number => row.finished_at ?? row.updated_at;

/** The clock beside a move: down to the end of the wait for the turn, else how long it has run. Null in its first seconds. */
export function moveClock(m: { startedAt: number | null; waitEndsAt?: number | null; waitInterrupts?: boolean }, now: number, t: TranslateFn = tActive): string | null {
  const words = (seconds: number) => (seconds < 60 ? `${seconds}s` : formatElapsedClock(seconds * 1000));
  if (m.waitEndsAt) {
    const time = words(Math.max(0, Math.ceil((m.waitEndsAt - now) / 1000)));
    return m.waitInterrupts ? t("interrupts it in {time}", { time }) : t("{time} left", { time });
  }
  const elapsed = m.startedAt ? Math.round((now - m.startedAt) / 1000) : 0;
  return elapsed >= 3 ? words(elapsed) : null;
}

/**
 * What a conversation's move between machines says right now, from its
 * migration row: one line of where it stands, or null once it has settled
 * long enough ago that the session's own status speaks again. `dest` and
 * `from` are display names. A row can be cancelled until the runner stops the
 * session. Cancel, Move now and Try again act on the whole batch, so they are
 * here only when this session is all of it. `waiting_idle` covers more than the wait for the turn (a move to the
 * cloud checks the host and rehearses under it), so the clock and Move now
 * follow the stage the runner reports.
 */
export function migrationMoveView(
  m: { batch: MigrationBatch; row: MigrationBatchRow } | null,
  names: { dest: string; from: string; executor: string },
  now: number,
  t: TranslateFn = tActive,
): MigrationMoveView | null {
  const { dest } = names;
  if (!m) return null;
  const status = effectiveRowStatus(m.batch, m.row);
  const settledAt = settledAtOf(m.row);
  const alone = m.batch.rows.length === 1;
  // Landed on a machine that has not started it: that stays up, and never reads as running.
  // An ask that machine never took is dead once its command has expired, and can be made again.
  const unanswered = m.row.stage === ASKED_TO_START_THERE && now - settledAt >= DAEMON_COMMAND_TTL_MS;
  if (landedUnstarted(m.row) && !unanswered) {
    return now - settledAt < MIGRATION_FAILED_LINGER_MS ? {
      phase: "landed",
      label: landedLabel(m.row, dest, t),
    } : null;
  }
  if (status === "done") return now - settledAt < MIGRATION_DONE_LINGER_MS ? { phase: "done", label: t("Now running on {dest}", { dest }) } : null;
  if (status === "cancelled") return null;
  if (status === "failed" && m.row.handed_off) {
    // The session is the destination's now, which refuses the same move again.
    return now - settledAt < MIGRATION_FAILED_LINGER_MS
      ? { phase: "failed", label: `${t("{dest} did not start the session", { dest })}${m.row.error ? ` · ${m.row.error}` : ""}`, recovery: "start", page: null }
      : null;
  }
  if (status === "failed") {
    return now - settledAt < MIGRATION_FAILED_LINGER_MS
      ? { phase: "failed", label: `${t("Move to {dest} failed", { dest })}${m.row.error ? ` · ${m.row.error}` : ""}`,
          // A move that frees a machine is refused a plain retry: its review checks the machines again.
          recovery: alone && !m.batch.resource_offload ? "retry" : null,
          page: m.batch.resource_offload ? `/resources${m.row.from_device_id ? `?offload=${encodeURIComponent(m.row.from_device_id)}` : ""}` : alone ? null : MOVES_PAGE }
      : null;
  }
  // Cancel and Move now show at once; the runner acts on them at its next poll.
  const waiting = status === "waiting_idle";
  const cancelling = waiting && !!m.batch.cancelled_at;
  const forTurn = waiting && !cancelling && !!m.row.stage?.startsWith(WAITING_FOR_TURN);
  const hurried = forTurn && (m.batch.wait_for_idle_ms === 0 || m.batch.move_now_attempt === m.row.attempt);
  const unclaimed = status === "queued" && batchLooksUnclaimed(m.batch, now);
  const held = status === "queued" ? m.row.waiting_on : null;
  const detail: Record<Exclude<MigrationRowStatus, "done" | "failed" | "cancelled">, string> = {
    queued: held ? held : unclaimed ? t("waiting for {machine} to start it", { machine: names.executor }) : t("starting"),
    waiting_idle: cancelling ? t("cancelling") : hurried ? t("interrupting the turn") : forTurn ? t("waiting for this turn") : m.row.stage || t("getting ready"),
    quiescing: t("stopping the agent on {machine}", { machine: names.from }),
    transferring: m.row.stage || t("copying work and transcript"),
    switching: t("handing off"),
    resuming: t("starting on {dest}", { dest }),
  };
  return {
    phase: "moving",
    status,
    label: t("Moving to {dest}", { dest }),
    detail: detail[status],
    tone: held || unclaimed ? "warn" : "active",
    startedAt: m.row.started_at ?? m.batch.created_at,
    cancellable: alone && !cancelling && !hurried && (status === "queued" || waiting),
    step: STEP_OF[status] ?? 0,
    waitEndsAt: forTurn && !hurried ? (m.row.started_at ?? m.batch.created_at) + m.batch.wait_for_idle_ms : null,
    interrupts: m.batch.interrupt_on_timeout !== false,
    attempt: m.row.attempt,
    canMoveNow: forTurn && !hurried && !!m.row.rereads_wait && !m.batch.resource_offload && alone,
    page: alone ? null : MOVES_PAGE,
  };
}
