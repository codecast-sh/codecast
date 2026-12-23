import { describe, expect, test } from "bun:test";
import { notTheMachine } from "../../shared/contracts/__fixtures__/notTheMachine";
import { keepsPinAt, machineLine, machineNoticeClosed, machineWaitDetail, machineWaitTitle, undeliveredLine, waitingByMachine, waitingFirst } from "./machineWait";
import { sessionCardLine } from "./sessionCardLine";
import { statusFailure, sessionStatusOf } from "./sessionStatus";
import { threadStateView } from "./threadState";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

/** A session parked by its own word on a machine that stopped serving it. */
const row = (over: Record<string, any> = {}): any => ({
  _id: "a", status: "active", agent_type: "claude_code", message_count: 9, title: "Weekly report", owner_device_id: "mac",
  updated_at: NOW - 5 * HOUR, agent_status: "stopped", last_heartbeat: NOW - 6 * HOUR, daemon_alive_until: NOW - 6 * HOUR,
  has_pending: true, pending_since: NOW - 5 * HOUR, is_unresponsive: true,
  thread_state: "Waiting on CI", thread_state_status: "dormant", thread_state_at: NOW - 6 * HOUR, last_turn_at: NOW - 6 * HOUR - MIN, last_turn_origin: "machine",
  ...over,
});
const placed = { bucket: "needs_input", state: "needs_input" as const };

describe("a card whose machine does not serve it", () => {
  test("a parked row keeps its pin and shows no fault", () => {
    expect(keepsPinAt(row(), NOW)).toBe(true);
    expect(statusFailure(row(), NOW)).toBeNull();
    expect(undeliveredLine(row(), NOW)).toBeNull();
  });

  test("a person's waiting message is the row's ask", () => {
    const r = row({ person_waiting_since: NOW - 2 * HOUR });
    expect(undeliveredLine(r, NOW)).toBe("Message not delivered · 2h");
    expect(sessionStatusOf({ row: r, placement: placed, now: NOW })).toBe("needs_you");
    expect(statusFailure(r, NOW)).toBeNull();
    expect(sessionCardLine({ row: r, status: "needs_you", now: NOW }).reason).toBe("Message not delivered · 2h");
  });

  test("a terminal dialog names its machine, until the next message", () => {
    const r = row({ dialog_count: 9, dialog_key: "mac:1", dialog_machine: "Studio Mac", awaiting_input: true, person_waiting_since: NOW - 2 * HOUR });
    expect(machineLine(r, NOW)).toBe("Dialog on Studio Mac");
    expect(sessionCardLine({ row: r, status: "needs_you", now: NOW }).reason).toBe("Dialog on Studio Mac");
    expect(machineLine({ ...r, dialog_machine: null }, NOW)).toBe("Dialog open");
    expect(machineLine({ ...r, message_count: 10, awaiting_input: false }, NOW)).toBe("Message not delivered · 2h");
  });

  test("a row that declared nothing says the same", () => {
    expect(undeliveredLine(row({ thread_state: null, thread_state_status: null }), NOW)).toBe("Message not delivered · 5h");
  });

  test("a message sent a moment ago is on its way", () => {
    expect(undeliveredLine(row({ person_waiting_since: NOW - MIN }), NOW)).toBeNull();
  });

  test("a machine that serves the session is still delivering", () => {
    expect(undeliveredLine(row({ person_waiting_since: NOW - 5 * MIN, agent_status: "idle", last_heartbeat: NOW, daemon_alive_until: NOW + MIN, updated_at: NOW, is_unresponsive: false }), NOW)).toBeNull();
  });

  // A person's five hour old message, on a parked row and on one that declared nothing.
  for (const [why, held] of notTheMachine(NOW)) test(`the message is not called undelivered when ${why}`, () => {
    for (const pin of [{}, { thread_state: null, thread_state_status: null }]) {
      const r = row({ person_waiting_since: NOW - 5 * HOUR, ...pin });
      expect(undeliveredLine(r, NOW)).toBe("Message not delivered · 5h");
      expect(undeliveredLine({ ...r, ...held }, NOW)).toBeNull();
      expect(sessionCardLine({ row: { ...r, ...held }, status: "needs_you", now: NOW }).reason ?? "").not.toContain("not delivered");
      expect(waitingByMachine([{ ...r, ...held }], new Set(["mac"]), NOW)).toEqual([]);
    }
  });

  test("a message queued behind a turn counts from the end of that turn", () => {
    expect(undeliveredLine(row({ person_waiting_since: NOW - 5 * HOUR, turn_completed_at: NOW - HOUR }), NOW)).toBe("Message not delivered · 1h");
  });

  test("a session at a prompt or an account banner holds its own queue", () => {
    const r = row({ person_waiting_since: NOW - 5 * HOUR });
    expect(undeliveredLine({ ...r, agent_status: "permission_blocked", last_heartbeat: NOW }, NOW)).toBeNull();
    expect(undeliveredLine({ ...r, pending_api_error: true }, NOW)).toBeNull();
  });
});

describe("the line for a machine", () => {
  test("names the machine, how many wait and the longest wait", () => {
    const rows = [row(), row({ _id: "b", pending_since: NOW - HOUR }), row({ _id: "c", has_pending: false })];
    const [wait, ...rest] = waitingByMachine(rows, new Set(["mac"]), NOW);
    expect(rest).toEqual([]);
    expect(wait.rows.map((r) => r.row._id)).toEqual(["a", "b"]);
    expect(machineWaitTitle("Studio Mac")).toBe("Studio Mac isn't delivering");
    expect(machineWaitDetail(wait, NOW)).toBe("2 sessions waiting, 5h");
    expect(machineWaitDetail({ ...wait, rows: wait.rows.slice(0, 1) }, NOW)).toBe("1 session waiting, 5h");
  });

  test("a closed notice comes back after four hours, or once a session that began waiting since is stuck too", () => {
    const wait = (...ages: number[]) => ({ rows: ages.map((age) => ({ row: {}, since: NOW - age })) });
    expect(machineNoticeClosed(wait(5 * HOUR), 0, NOW)).toBe(false);
    expect(machineNoticeClosed(wait(5 * HOUR), NOW - 3 * HOUR, NOW)).toBe(true);
    expect(machineNoticeClosed(wait(5 * HOUR), NOW - 4 * HOUR, NOW)).toBe(false);
    expect(machineNoticeClosed(wait(5 * HOUR, 14 * MIN), NOW - HOUR, NOW)).toBe(true);
    expect(machineNoticeClosed(wait(5 * HOUR, 15 * MIN), NOW - HOUR, NOW)).toBe(false);
  });

  test("the machines sessions wait on lead the list, longest wait first, and the rest keep their order", () => {
    const list = ["a", "b", "c", "d"].map((device_id) => ({ device_id }));
    expect(waitingFirst(list, [{ deviceId: "d" }, { deviceId: "b" }, { deviceId: "gone" }]).map((d) => d.device_id)).toEqual(["d", "b", "a", "c"]);
    expect(waitingFirst(list, [])).toBe(list);
  });

  test("only the viewer's own machines have one", () => {
    expect(waitingByMachine([row({ owner_device_id: "theirs" })], new Set(["mac"]), NOW)).toEqual([]);
  });
});

describe("a declared block on a row in Needs You", () => {
  const blocked = { thread_state: "Release waits\nYou: pick a date", thread_state_status: "blocked", thread_state_at: NOW - HOUR, thread_state_msg_count: 10 };
  test("keeps its ask on the card however many messages ran since", () => {
    const view = threadStateView(blocked, 500, NOW, "blocked");
    expect(view?.cardLine).toBe("pick a date");
    expect(view?.freshness).toBe("aging");
  });
  test("is hidden as an old claim anywhere else, and so is any other pin", () => {
    expect(threadStateView(blocked, 500, NOW, "working")).toBeNull();
    expect(threadStateView(blocked, 500, NOW)).toBeNull();
    expect(threadStateView({ ...blocked, thread_state_status: "done" }, 500, NOW, "blocked")).toBeNull();
  });
});
