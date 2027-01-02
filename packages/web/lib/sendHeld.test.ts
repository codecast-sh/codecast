import { describe, expect, test } from "bun:test";
import { pendingSendIdsOf } from "../store/inboxOverlays";
import { sessionPlacement } from "../store/inboxStore";
import { undeliveredLine } from "./machineWait";
import { sessionStatusOf } from "./sessionStatus";
import { agentStatusPillSpec } from "../components/conversation/agentStatusPill";

const NOW = Date.now();
const HELD = "agy is signed out on this machine (Test Box): run `agy login` there, then restart the session";
const row = (extra: Record<string, any> = {}): any => ({
  _id: "k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "active", agent_type: "antigravity", message_count: 0, agent_status: "starting",
  last_heartbeat: NOW, daemon_alive_until: NOW + 60_000, is_connected: true, updated_at: NOW - 30_000, started_at: NOW - 30_000,
  has_pending: true, pending_since: NOW - 30_000, person_waiting_since: NOW - 30_000, send_held: HELD, ...extra,
});
const status = (r: any, pendingSend = false) => sessionStatusOf({ row: r, placement: sessionPlacement(r, NOW) as any, now: NOW, live: { pendingSend } } as any);

describe("a session whose first message is held on a terminal screen", () => {
  test("reads Needs you, with the reason on its card, in the window that sent it too", () => {
    expect(status(row())).toBe("needs_you");
    expect(status(row(), true)).toBe("needs_you");
    expect(undeliveredLine(row(), NOW)).toBe(`Message held: ${HELD}`);
    const s = row();
    const sent = { [s._id]: [{ content: "go", timestamp: NOW }] } as any;
    expect([...pendingSendIdsOf({ pendingMessages: sent, sessions: { [s._id]: s } }, NOW)]).toEqual([]);
    expect([...pendingSendIdsOf({ pendingMessages: sent, sessions: { [s._id]: row({ send_held: null }) } }, NOW)]).toEqual([s._id]);
  });

  test("once let go it is starting again", () => {
    expect(status(row({ send_held: null }))).toBe("starting");
    expect(undeliveredLine(row({ send_held: null }), NOW)).toBeNull();
  });
});

test("a message a settled agent's terminal never took needs the person, with how long it has waited", () => {
  const HOUR = 60 * 60_000;
  const stuck = (since: number) => row({
    message_count: 12, agent_type: "claude_code", agent_status: "idle", send_held: null, updated_at: since, started_at: since,
    pending_hold_reason: "waiting for terminal input confirmation", pending_since: since, person_waiting_since: since,
  });
  expect(status(stuck(NOW - 8 * HOUR), true)).toBe("error"); // Needs you, drawn as a failure with its cause
  expect(undeliveredLine(stuck(NOW - 8 * HOUR), NOW)).toBe("Its terminal hasn't taken it yet · 8h");
  expect(status(stuck(NOW - 5 * 60_000))).toBe("working");
});

test("the header of a session stuck on its way up says Needs You, not Starting", () => {
  const pill = (placed: any) => agentStatusPillSpec("starting", { disconnected: false, live: false, placed })?.label;
  expect(pill("needs_input")).toBe("Needs You");
  expect(pill("working")).toBe("Starting");
  expect(pill(null)).toBe("Starting");
});
