// A session waiting on a machine that does not serve it: when that is so
// (isUnservedSession), whether it still files by what it declared
// (rowMachineWaitHeld), and the one line per machine that says so
// (machineWaits), which the inbox shows in place of a card per session.
//
// A leaf: inboxProjection.ts imports it, so it imports nothing back.
//
// PURE isomorphic code, like inboxProjection.ts.
import { ACTIVE_AGENT_STATUSES, DORMANT_CLAIM_TTL_MS } from "./agentStatus";
import { isHostedAgentType } from "./agentClients";
import { isTerminalHold } from "./deliveryHoldWords";

/** A session waiting on something nothing serves: active, no live daemon,
 *  and a trailing user turn or queued input gone quiet. A hosted conversation
 *  (agent_type "codecast") runs in codecast's backend, so a missing daemon is
 *  never why it waits. A subagent inside its parent's process (runsInParentProcess)
 *  never has a daemon of its own and its transcript ends on a tool result, so
 *  only queued input makes it wait: with none it is finished. One rule for the
 *  server's enrichment and the replica's overlay. */
export function isUnservedSession(input: {
  status: string;
  agentType: string | null | undefined;
  runsInParent: boolean;
  daemonAlive: boolean;
  lastRoleIsUser: boolean;
  hasPending: boolean;
  recentlyUpdated: boolean;
}): boolean {
  return input.status === "active" && !input.daemonAlive && !isHostedAgentType(input.agentType) &&
    (input.hasPending || (input.lastRoleIsUser && !input.runsInParent)) && !input.recentlyUpdated;
}

/** What a stopped session showed as session_error while a machine kept for its records still held its sessions back. Nothing writes it now; it is known here so a row that carries it is cleaned (convex withoutKeptNote). */
export const RECORDS_KEPT_NOTE =
  "Its machine is kept for its records, so nothing wakes this session by itself. Once that ends, a stop of the last 8 days is picked up again. A message to it gets through at any time.";

/** How long a session behind an undelivered machine message keeps what it
 *  declared. Measured from when the wait began, never from updated_at: each
 *  message queued behind a frozen machine moves that, so a bound on it never
 *  ends for a session that keeps receiving them. */
export const MACHINE_WAIT_TTL_MS = 72 * 60 * 60 * 1000;

/** The facts of a wait, as the conversation doc and the inbox row carry them. */
export type MachineWaitRow = {
  has_pending_messages?: boolean | null;
  /** Since when its machine has had a message to deliver (convex lib/queueWait.ts). Unset with none queued, and on a queue older than the field. */
  pending_since?: number | null;
  /** The same for the oldest one a person wrote. */
  person_waiting_since?: number | null;
  /** Why a queued message is held on a screen only a person can clear (convex lib/queueWait.ts). Unset while none is. */
  send_held?: string | null;
  /** Why one is held for any other cause its machine named. Never set beside send_held. */
  pending_hold_reason?: string | null;
  thread_state_at?: number | null;
  thread_state_status?: string | null;
  last_turn_at?: number | null;
  /** When the turn behind its current status ended (managed_sessions.turn_completed_at). */
  turn_completed_at?: number | null;
};

/** When a session stops keeping what it declared over a wait: 72 hours after
 *  its queue started waiting, or, with nothing queued and only a delivered
 *  turn unanswered, as long as a bare dormant claim. Null when nothing says
 *  when the wait began. */
export function machineWaitEnds(row: MachineWaitRow): number | null {
  const served = Math.max(row.thread_state_at ?? 0, row.last_turn_at ?? 0) || null;
  if (row.has_pending_messages) {
    const since = row.pending_since ?? served;
    return since == null ? null : since + MACHINE_WAIT_TTL_MS;
  }
  return served == null ? null : served + DORMANT_CLAIM_TTL_MS;
}

/** Only machines wait on this session, and not for too long: its dormant or
 *  done pin still says who acts next, whatever its machine is doing
 *  (WorkStateInput.machineWaitHeld). `pinStale` is rowPinStale. */
export function rowMachineWaitHeld(row: MachineWaitRow, pinStale: boolean, now: number): boolean {
  if (row.thread_state_status !== "dormant" && row.thread_state_status !== "done") return false;
  if (pinStale || row.person_waiting_since != null) return false;
  const ends = machineWaitEnds(row);
  return ends != null && now < ends;
}

/** Why a session's queued message is held, and whether a screen waits for the person's answer. */
export function heldMessageOf(row: Pick<MachineWaitRow, "send_held" | "pending_hold_reason">): { reason: string; onScreen: boolean } | null {
  if (row.send_held) return { reason: row.send_held, onScreen: true };
  return row.pending_hold_reason ? { reason: row.pending_hold_reason, onScreen: false } : null;
}

// ── The line per machine ────────────────────────────────────────────────────

/** How long a message waits before any line says its machine isn't responding:
 *  the machine's own, and a sleeping session's (queueWait). Of 12,690
 *  deliveries on one host over 60 days (to 2026-12-22), 99% took under a
 *  minute and 34 took more than 15; 33 of those took over an hour. A session
 *  restarting or a cloud host booting is well inside it. */
export const MACHINE_WAIT_SHOWN_MS = 15 * 60 * 1000;

/** How long a person's own message counts as on its way, before its card says
 *  it is not delivered. In the same sample 99.5% arrived within 131 seconds. */
export const DELIVERY_GRACE_MS = 2 * 60 * 1000;

/** What a row says of its queue beyond the clock. */
type QueueWaitRow = Pick<MachineWaitRow, "pending_since" | "thread_state_at" | "last_turn_at" | "turn_completed_at"> & {
  updated_at?: number;
  start_queue_key?: number | null;
  cloud_placement?: string | null;
  migration_batch_id?: string | null;
};

/** Since when a session's queue has waited on its machine, or null while the
 *  server keeps the queue from it (waiting to start, being placed, moving).
 *  Never before the session was last served: one busy with a turn, or at a
 *  prompt, holds its own queue until it is done. */
export function queueWaitSince(row: QueueWaitRow): number | null {
  if (row.start_queue_key != null || row.cloud_placement === "pending" || row.migration_batch_id) return null;
  const queued = row.pending_since ?? row.updated_at;
  return queued == null ? null : Math.max(queued, row.thread_state_at ?? 0, row.last_turn_at ?? 0, row.turn_completed_at ?? 0);
}

/** The session closed its latest turn by its own word: it pinned done, dormant
 *  or blocked after that turn began. "working" says the turn goes on. */
const closedItsTurn = (row: MachineWaitRow): boolean =>
  row.thread_state_status != null && row.thread_state_status !== "working" &&
  row.last_turn_at != null && (row.thread_state_at ?? 0) >= row.last_turn_at;

/** When a message the terminal has not taken stops being on its way: the hold
 *  has lasted MACHINE_WAIT_SHOWN_MS since the session was last served, its
 *  latest turn's end included: a long turn holds its own queue. Null for
 *  any other hold, or none. Two sessions sat a night under Working behind one,
 *  until someone restarted them (jx78kyqv, jx794f6w, 2026-12-30). */
export function terminalHoldStallsAt(row: MachineWaitRow): number | null {
  if (!row.has_pending_messages || row.pending_since == null || !isTerminalHold(row.pending_hold_reason)) return null;
  return Math.max(row.pending_since, row.thread_state_at ?? 0, row.last_turn_at ?? 0, row.turn_completed_at ?? 0) + MACHINE_WAIT_SHOWN_MS;
}

export type MachineWait<Row> = {
  deviceId: string;
  /** The sessions waiting on it, longest wait first. */
  rows: Array<{ row: Row; since: number }>;
  /** When the longest wait began. */
  since: number;
};

/** Since when a session waits on its machine, or null. A queued message counts
 *  from queueWaitSince whatever its machine's heartbeat says, and a
 *  delivered turn nobody answered from when the session was last heard from,
 *  so the line holds steady while a loaded machine comes and goes. A session
 *  with nothing queued that closed that turn itself waits on nothing: its
 *  process can end before the last transcript line syncs, which leaves
 *  last_role_is_user true for good. Nor does one a person stashed: they put it
 *  away without an answer, and only a message queued since is owed. A session
 *  mid turn, at a prompt or parked on an account banner holds its own queue,
 *  and one with a session error says so itself: neither is a machine's delay,
 *  unless its daemon holds the message (pending_hold_reason), a cause the
 *  reader names. `agent_status` is the trusted status
 *  (deriveLiveAt). */
export function machineWaitSince(row: MachineWaitRow & QueueWaitRow & {
  status?: string | null;
  agent_type?: string | null;
  agent_status?: string | null;
  is_unresponsive?: boolean | null;
  awaiting_input?: boolean | null;
  pending_api_error?: boolean | null;
  session_error?: string | null;
  last_heartbeat?: number | null;
  inbox_killed_at?: number | null;
  inbox_dismissed_at?: number | null;
  inbox_stashed_at?: number | null;
}): number | null {
  if (row.inbox_killed_at || row.inbox_dismissed_at || row.start_queue_key != null || isHostedAgentType(row.agent_type)) return null;
  if (row.awaiting_input || row.pending_api_error || (row.session_error && !row.pending_hold_reason) || row.agent_status === "permission_blocked") return null;
  if (row.agent_status && ACTIVE_AGENT_STATUSES.has(row.agent_status)) return null;
  if (row.has_pending_messages) return queueWaitSince(row);
  if (row.inbox_stashed_at || !row.is_unresponsive || closedItsTurn(row)) return null;
  return Math.max(row.last_turn_at ?? row.updated_at ?? 0, row.last_heartbeat ?? 0) || null;
}

/** The sessions waiting on each machine, for the machines where one has waited
 *  MACHINE_WAIT_SHOWN_MS. Only sessions that waited that long are listed: the
 *  line offers to move or kill them, and a message sent seconds ago is on its
 *  way. `waitOf` answers machineWaitSince for a row, null for one that should
 *  not count. */
export function machineWaits<Row extends { owner_device_id?: string | null }>(
  rows: Iterable<Row>,
  waitOf: (row: Row) => number | null,
  now: number,
): MachineWait<Row>[] {
  const byDevice = new Map<string, MachineWait<Row>["rows"]>();
  for (const row of rows) {
    if (!row.owner_device_id) continue;
    const since = waitOf(row);
    if (since == null || now - since < MACHINE_WAIT_SHOWN_MS) continue;
    const list = byDevice.get(row.owner_device_id);
    if (list) list.push({ row, since });
    else byDevice.set(row.owner_device_id, [{ row, since }]);
  }
  return [...byDevice]
    .map(([deviceId, list]) => {
      list.sort((a, b) => a.since - b.since);
      return { deviceId, rows: list, since: list[0].since };
    })
    .sort((a, b) => a.since - b.since);
}
