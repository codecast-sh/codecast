// linkedSessionState reads a session's wake off its row. The row stores "none"
// when nothing wakes it (parked_wake_kind, armed_trigger_kind), and that
// string is not a wake: read as one, a priority's session with nothing coming
// sat as dormant and never surfaced (ct-114010).
import { describe, expect, test } from "bun:test";
import { linkedSessionState } from "./prioritySessionState";

const NOW = 1_800_000_000_000;
const row = (over: Record<string, unknown> = {}): any => ({
  _id: "c1", _creationTime: NOW - 60_000, updated_at: NOW - 60_000, status: "active", message_count: 4, ...over,
});

describe("linkedSessionState: the wake fields", () => {
  test("a stored 'none' is no wake: the settled session reads idle", () => {
    expect(linkedSessionState(row({ parked_wake_kind: "none", armed_trigger_kind: "none" }), NOW)).toBe("idle");
  });

  test("a real park or an armed trigger still reads dormant", () => {
    expect(linkedSessionState(row({ parked_wake_kind: "wait", armed_trigger_kind: "none" }), NOW)).toBe("dormant");
    expect(linkedSessionState(row({ parked_wake_kind: "none", armed_trigger_kind: "standing" }), NOW)).toBe("dormant");
  });
});
