// What an inbox row says about a machine that is not serving it, for both apps:
// whether it keeps what it declared (keepsPinAt), what a row waiting on an
// undelivered message says on its card (undeliveredSince), and the sessions
// waiting on each of the viewer's machines (waitingByMachine). The rules are
// the shared contract's (contracts/machineWait.ts); this file hands them a row
// at the reader's own clock.
import { DEAD_AGENT_STATUSES, deriveLiveAt, keepsPinUnserved, machineWaits, machineWaitSince, rowMachineWaitHeld, type MachineWait } from "@codecast/shared/contracts";
import { rowPinStale } from "@codecast/shared/contracts/inboxPlacement";
import { liveFactsOf } from "./liveness";
import { compactAge } from "./threadState";

type LiveRow = Parameters<typeof liveFactsOf>[0];
export type PinRow = LiveRow & {
  thread_state_status?: string | null;
  pin_predates_user_message?: boolean | null;
  last_turn_origin?: "person" | "machine" | null;
  settle_verdict?: string | null;
};
export type WaitRow = PinRow & {
  owner_device_id?: string | null;
  pending_api_error?: boolean | null;
  inbox_killed_at?: number | null;
  start_queue_key?: number | null;
};

/** The row's machine does not serve it and only machines wait on it, so its
 *  dormant or done pin stands: nothing about this row failed. */
export function keepsPinAt(row: PinRow, now: number): boolean {
  if (row.thread_state_status !== "dormant" && row.thread_state_status !== "done") return false;
  const facts = liveFactsOf(row);
  const live = deriveLiveAt(facts, now);
  return keepsPinUnserved({
    agentStatus: live.agent_status ?? undefined,
    declaredStatus: row.thread_state_status,
    hasPending: !!row.has_pending,
    isUnresponsive: live.is_unresponsive,
    settleVerdict: row.settle_verdict ?? null,
    machineWaitHeld: rowMachineWaitHeld({ ...facts, thread_state_status: row.thread_state_status }, rowPinStale({
      last_turn_at: row.last_turn_at ?? null,
      last_turn_origin: row.last_turn_origin ?? null,
      thread_state_at: row.thread_state_at ?? null,
      thread_state_status: row.thread_state_status,
      settle_verdict: row.settle_verdict ?? null,
      pin_predates_user_message: row.pin_predates_user_message ?? null,
    }), now),
  });
}

/** A stopped session takes this long to come back for a message in the slowest
 *  half percent of deliveries (MACHINE_WAIT_SHOWN_MS has the sample); before
 *  it, the message is on its way. */
const DELIVERY_GRACE_MS = 2 * 60_000;

/** When the message a row waits on was sent, if its machine has not taken it
 *  and that is what the row needs the person for: a person's message, or any
 *  message on a row with no pinned state to show instead. */
export function undeliveredSince(row: PinRow, now: number): number | null {
  if (!row.has_pending) return null;
  const since = row.person_waiting_since ?? (row.thread_state_status ? null : row.pending_since ?? row.updated_at ?? null);
  if (since == null || now - since < DELIVERY_GRACE_MS) return null;
  const live = deriveLiveAt(liveFactsOf(row), now);
  return live.is_unresponsive || (!!live.agent_status && DEAD_AGENT_STATUSES.has(live.agent_status)) ? since : null;
}

/** That row's card line: "Message not delivered · 5h". */
export function undeliveredLine(row: PinRow, now: number): string | null {
  const since = undeliveredSince(row, now);
  return since == null ? null : `Message not delivered · ${compactAge(now - since)}`;
}

/** The sessions waiting on each machine in `mine` (the viewer's own roster),
 *  longest wait first; a machine is listed once a wait on it is long enough to
 *  be a problem (MACHINE_WAIT_SHOWN_MS). */
export function waitingByMachine<Row extends WaitRow>(rows: Iterable<Row>, mine: ReadonlySet<string>, now: number): MachineWait<Row>[] {
  return machineWaits(rows, (row) => {
    // Cheap checks first: this walks every row the store holds.
    if (!row.has_pending && !row.last_role_is_user) return null;
    if (!mine.has(row.owner_device_id!)) return null;
    const facts = liveFactsOf(row);
    return machineWaitSince({
      ...facts,
      ...deriveLiveAt(facts, now),
      pending_api_error: row.pending_api_error,
      inbox_killed_at: row.inbox_killed_at,
      start_queue_key: row.start_queue_key,
    });
  }, now);
}

/** The line for one machine: "Studio Mac · 26 waiting · 5h". */
export const machineWaitLine = (name: string, wait: Pick<MachineWait<unknown>, "rows" | "since">, now: number): string =>
  `${name} · ${wait.rows.length} waiting · ${compactAge(now - wait.since)}`;
