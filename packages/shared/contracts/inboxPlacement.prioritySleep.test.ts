// A priority the person set aside or snoozed holds its own
// session asleep (parked_wake_kind "priority"), and placement treats that as
// the person's own snooze: the session files under Sleeping whatever its soft
// verdict says, and only a hard block or a pinned block surfaces it.
// jx71rs68 (ct-113547): pri-345 set aside, done pin, a settle verdict that
// read "that's your call" as an ask, filed Needs You because the priority's
// hold only turned a done into a dormant.
import { describe, expect, test } from "bun:test";
import { placeProjectableRow } from "./inboxPlacement";

const NOW = Date.UTC(2026, 11, 17, 15);
const HOUR = 3_600_000;

/** jx71rs68 as the audit read it: settled, done pin before a machine turn, its verdict asking. */
const row = (over: Record<string, unknown> = {}): any => ({
  _id: "c1", updated_at: NOW - 60_000, message_count: 200, is_idle: true, agent_status: "idle", persistent: true,
  parked_wake_kind: "priority",
  thread_state_status: "done", thread_state_at: NOW - 10 * 60_000,
  last_turn_at: NOW - 70_000, last_turn_origin: "machine", last_message_preview: "<session-message from=\"jx7etq6m\">\nThe landing CI gate is off again",
  settle_verdict: "needs_input", settle_verdict_at: NOW - 60_000,
  ...over,
});
const place = (over: Record<string, unknown> = {}, asking = false, at = NOW) => placeProjectableRow(row(over), asking, at);

describe("a priority's sleep is the person's snooze", () => {
  test("an asking settle verdict files it Sleeping, not Needs You", () => {
    expect(place()).toMatchObject({ bucket: "dormant", work_state: "dormant" });
    // The same row with no priority holding it is the audit's Needs You.
    expect(place({ parked_wake_kind: "none" }).bucket).toBe("needs_input");
  });

  test("a dormant claim past its 2h trust stays asleep", () => {
    const pin = { thread_state_status: "dormant", settle_verdict: null, settle_verdict_at: null, updated_at: NOW - 3 * HOUR, thread_state_at: NOW - 3 * HOUR, last_turn_at: NOW - 3 * HOUR - 5_000 };
    expect(place(pin).bucket).toBe("dormant");
  });

  // jx7975r (2026-12-31): quiet was the priority pass's word, not the person's.
  test("a priority resting on the system's word lets an ask through, and is a wake without one", () => {
    const rest = { parked_wake_kind: "priority_rest", thread_state_status: "dormant" };
    expect(place(rest).bucket).toBe("needs_input");
    expect(place({ ...rest, settle_verdict: "machine_wait" }).bucket).toBe("dormant");
    const old = { settle_verdict: null, settle_verdict_at: null, updated_at: NOW - 100 * HOUR, thread_state_at: NOW - 100 * HOUR, last_turn_at: NOW - 100 * HOUR - 5_000 };
    expect(place({ ...rest, ...old }).bucket).toBe("dormant");
  });

  test("a pinned block surfaces it", () => {
    expect(place({ thread_state_status: "blocked", thread_state_at: NOW - 30_000 }).bucket).toBe("needs_input");
  });

  test("a hard block surfaces it: an open prompt, an API-error banner", () => {
    expect(place({ awaiting_input: true }).bucket).toBe("needs_input");
    expect(place({ pending_api_error: true }).bucket).toBe("needs_input");
  });

  test("an open decision card still files with the questions", () => {
    expect(place({}, true).bucket).toBe("questions");
  });

  test("a person's turn ends the sleep, as a send ends a snooze", () => {
    expect(place({ last_turn_origin: "person", last_message_preview: "can you check the gate?" }).bucket).toBe("needs_input");
  });

  test("a session at work files Working", () => {
    expect(place({ agent_status: "working", is_idle: false }).bucket).toBe("working");
  });
});
