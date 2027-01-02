// What an inbox row says about a machine that is not serving it, for both apps:
// whether it keeps what it declared (keepsPinAt), what a row waiting on an
// undelivered message says on its card (undeliveredSince), and the sessions
// waiting on each of the viewer's machines (waitingByMachine). The rules are
// the shared contract's (contracts/machineWait.ts); this file hands them a row
// at the reader's own clock.
import { tActive } from "@codecast/shared/i18n";
import { DEAD_AGENT_STATUSES, DELIVERY_GRACE_MS, deriveLiveAt, describeHold, heldMessageOf, keepsPinUnserved, MACHINE_WAIT_SHOWN_MS, machineWaits, machineWaitSince, openDialogOf, rowMachineWaitHeld, type DialogStamps, type HoldFix, type MachineWait } from "@codecast/shared/contracts";
import { rowPinStale } from "@codecast/shared/contracts/inboxPlacement";
import { OVERLOADED_HOUR_MS } from "./daemonHealthThresholds";
import { liveFactsOf } from "./liveness";
import { compactAge } from "./threadState";
import { sendIsHeld } from "../store/inboxOverlays";

type LiveRow = Parameters<typeof liveFactsOf>[0];
export type PinRow = LiveRow & {
  thread_state_status?: string | null;
  pin_predates_user_message?: boolean | null;
  last_turn_origin?: "person" | "machine" | null;
  settle_verdict?: string | null;
};
export type WaitRow = PinRow & DialogStamps & {
  pending_api_error?: boolean | null;
  session_error?: string | null;
  pending_hold_reason?: string | null;
  inbox_killed_at?: number | null;
  inbox_stashed_at?: number | null;
  start_queue_key?: number | null;
  cloud_placement?: string | null;
  migration_batch_id?: string | null;
  turn_completed_at?: number | null;
  message_count?: number | null;
};

/** Since when a row waits on its machine at the reader's clock (machineWaitSince),
 *  counting its queue from `pending_since`: the one start every line reads. */
function waitSinceAt(row: WaitRow, now: number, pending_since = row.pending_since): number | null {
  const facts = liveFactsOf(row);
  return machineWaitSince({
    ...facts,
    ...deriveLiveAt(facts, now),
    pending_since,
    thread_state_status: row.thread_state_status,
    pending_api_error: row.pending_api_error,
    session_error: row.session_error,
    pending_hold_reason: row.pending_hold_reason,
    inbox_killed_at: row.inbox_killed_at,
    inbox_stashed_at: row.inbox_stashed_at,
    start_queue_key: row.start_queue_key,
    cloud_placement: row.cloud_placement,
    migration_batch_id: row.migration_batch_id,
    turn_completed_at: row.turn_completed_at,
  });
}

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

/** Since when a message has waited on a row's machine, if the machine has not
 *  taken it and that is what the row needs the person for: a person's message,
 *  or any message on a row with no pinned state to show instead. */
export function undeliveredSince(row: WaitRow, now: number): number | null {
  if (!row.has_pending || (row.person_waiting_since == null && row.thread_state_status)) return null;
  const since = waitSinceAt(row, now, row.person_waiting_since ?? row.pending_since);
  if (since == null || now - since < DELIVERY_GRACE_MS) return null;
  const live = deriveLiveAt(liveFactsOf(row), now);
  return live.is_unresponsive || (!!live.agent_status && DEAD_AGENT_STATUSES.has(live.agent_status)) ? since : null;
}

/** That row's card line: "Message not delivered · 5h", or the cause
 *  its machine gave for holding it. */
export function undeliveredLine(row: WaitRow, now: number): string | null {
  if (sendIsHeld(row, now)) {
    return row.send_held
      ? `Message held: ${row.send_held}`
      : `${describeHold(row.pending_hold_reason!).label} · ${compactAge(now - (row.person_waiting_since ?? row.pending_since ?? now))}`;
  }
  const since = undeliveredSince(row, now);
  return since == null ? null : `${row.pending_hold_reason ? describeHold(row.pending_hold_reason).label : "Message not delivered"} · ${compactAge(now - since)}`;
}

/** What a row says about its machine before anything else: the terminal's own
 *  dialog a person has to answer there, else the message it has not taken. */
export function machineLine(row: WaitRow, now: number): string | null {
  const dialog = openDialogOf(row);
  return dialog ? (dialog.machine ? tActive("Dialog on {machine}", { machine: dialog.machine }) : tActive("Dialog open")) : undeliveredLine(row, now);
}

/** The sessions waiting on each machine in `mine` (the viewer's own roster),
 *  longest wait first; a machine is listed once a wait on it is long enough to
 *  be a problem (MACHINE_WAIT_SHOWN_MS). When `online` names machines that are
 *  currently online, a session with nothing queued (`!has_pending`) on an
 *  online machine does not count as a stuck machine queue: its message was
 *  already delivered and its own card reports it unresponsive. Nor does one on
 *  an online machine held on a screen to answer, which its card under Needs you
 *  asks for, or one whose hold no press ends: its conversation says why. */
export function waitingByMachine<Row extends WaitRow & { owner_device_id?: string | null }>(
  rows: Iterable<Row>,
  mine: ReadonlySet<string>,
  now: number,
  online?: ReadonlySet<string>,
): MachineWait<Row>[] {
  return machineWaits(rows, (row) => {
    // Cheap checks first: this walks every row the store holds.
    if (!row.has_pending && !row.last_role_is_user) return null;
    if (!mine.has(row.owner_device_id!)) return null;
    if (online?.has(row.owner_device_id!)) {
      if (!row.has_pending) return null;
      const held = heldMessageOf(row);
      if (held && (held.onScreen || !describeHold(held.reason).fix)) return null;
    }
    return waitSinceAt(row, now);
  }, now);
}

/** Plain-English reason a machine has sessions waiting on it. */
export type MachineWaitReason = "offline" | "overloaded" | "stalled" | "unreachable";

export function machineWaitReason(
  device?: { online?: boolean; loop_freeze_1h_ms?: number | null } | null,
): MachineWaitReason {
  if (!device) return "unreachable";
  if (device.online === false) return "offline";
  if ((device.loop_freeze_1h_ms ?? 0) >= OVERLOADED_HOUR_MS) return "overloaded";
  return "stalled";
}

/** Short status tag for a machine sessions wait on. */
export function machineWaitStatusLabel(reason: MachineWaitReason): string {
  switch (reason) {
    case "offline": return tActive("Offline");
    case "overloaded": return tActive("Overloaded");
    case "stalled": return tActive("Not picked up");
    case "unreachable": return tActive("Unreachable");
  }
}

export type HeldRow = Pick<WaitRow, "has_pending" | "pending_hold_reason" | "send_held">;

/** A held message that a press of the person's lets go: another agent, another machine, or the machine's own trouble.
 *  Not a restart, which the daemon does by itself, nor a screen to answer, which the session's own card asks for. */
export function heldForPerson(row: HeldRow): boolean {
  const held = row.has_pending ? heldMessageOf(row) : null;
  const fix = held && !held.onScreen ? describeHold(held.reason).fix : null;
  return fix === "switch_agent" || fix === "move" || fix === "machine";
}

/** What keeps one waiting session, and what would let it go. A machine nobody
 *  can reach is the cause of everything on it; past that, the reason its own
 *  daemon gave for holding the message says more than the machine's state. */
export function rowBlock(row: HeldRow, reason: MachineWaitReason): { label: string; fix: HoldFix } {
  if (reason === "offline" || reason === "unreachable") return { label: machineWaitStatusLabel(reason), fix: "move" };
  const held = row.has_pending ? heldMessageOf(row) : null;
  if (held) return describeHold(held.reason);
  return { label: machineWaitStatusLabel(reason), fix: reason === "stalled" ? "restart" : "move" };
}

/** The line's status: the one cause every session on it shares, else how many are blocked, each row naming its own. */
export function machineWaitCause(rows: ReadonlyArray<{ row: HeldRow }>, reason: MachineWaitReason): { label: string; shared: boolean } {
  const labels = new Set(rows.map(({ row }) => rowBlock(row, reason).label));
  return labels.size === 1 ? { label: [...labels][0], shared: true } : { label: tActive("{count} blocked", { count: rows.length }), shared: false };
}

/** What a machine's headline says in plain English. Defaults to "isn't responding" when only a name is known (e.g. dormant card under-line). */
export function machineWaitTitle(name: string, reason: MachineWaitReason = "unreachable"): string {
  switch (reason) {
    case "offline": return tActive("{machine} is offline", { machine: name });
    case "overloaded": return tActive("{machine} is overloaded", { machine: name });
    case "stalled": return tActive("{machine} hasn't picked up its messages", { machine: name });
    case "unreachable": return tActive("{machine} isn't responding", { machine: name });
  }
}

export const machineWaitDetail = (wait: Pick<MachineWait<unknown>, "rows" | "since">, now: number): string =>
  tActive("{count, plural, one {# session} other {# sessions}} waiting · {age}", { count: wait.rows.length, age: compactAge(now - wait.since) });

/** A machine list with the ones sessions wait on first, longest wait first, so
 *  the notice opens onto the machine it names. */
export function waitingFirst<D extends { device_id: string }>(devices: D[], waits: ReadonlyArray<Pick<MachineWait<unknown>, "deviceId">>): D[] {
  const waiting = waits.flatMap((w) => devices.find((d) => d.device_id === w.deviceId) ?? []);
  return waiting.length ? [...waiting, ...devices.filter((d) => !waiting.includes(d))] : devices;
}

const AUTO_OPEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The stuck-machine waits that open the inbox banner by themselves now:
 *  - While snoozed (within 24h of dismissing): only if a NEW session started
 *    waiting after the snooze and has stayed stuck >= 15m.
 *  - Outside snooze: only for fresh waits (< 24h old and newer than the last
 *    snooze). Ancient multi-day waits stay calmly tucked behind the inbox
 *    header pill so they never hijack the rail on every load.
 *  A banner that account blocks opened lists only these too, so a machine the
 *  person snoozed or cleared does not ride back in beside them. */
export function freshMachineWaits<W extends Pick<MachineWait<unknown>, "rows">>(waits: readonly W[], snoozedTs: number, now: number): W[] {
  const snoozed = snoozedTs > 0 && now - snoozedTs < AUTO_OPEN_WINDOW_MS;
  if (snoozed) {
    return waits.filter((w) =>
      w.rows.some(({ since }) => since > snoozedTs && now - since >= MACHINE_WAIT_SHOWN_MS),
    );
  }
  return waits.filter((w) =>
    w.rows.some(({ since }) => since > snoozedTs && now - since < AUTO_OPEN_WINDOW_MS && now - since >= MACHINE_WAIT_SHOWN_MS),
  );
}
