// A priority session (pl-1202) with subagent workers still producing: the
// pin it ended its turn with decides its card, not the workers. Blocked, or an
// open decision card, is Needs You; dormant is not. The rule is the shared
// placement's own (declaredBlockHolds above childProducing in classifyWorkState),
// which holds for every settled session; this pins it for the priority session's shape.
import { describe, expect, test } from "bun:test";
import { placeProjectableRow } from "./inboxPlacement";

const NOW = Date.UTC(2026, 11, 13, 18);
/** A settled persistent priority session whose workers produce for another minute. */
const row = (thread_state_status: string): any => ({
  _id: "c1", updated_at: NOW - 1_000, message_count: 12, is_idle: true, agent_status: "idle", persistent: true,
  last_turn_at: NOW - 5_000, thread_state_at: NOW - 2_000, thread_state_status, producing_until: NOW + 60_000, last_heartbeat: NOW - 1_000,
});

describe("a priority session with producing workers", () => {
  test("ending its turn blocked files it under Needs You, not Working", () => {
    expect(placeProjectableRow(row("blocked"), false, NOW).bucket).toBe("needs_input");
  });
  test("an open decision card files it with the questions", () => {
    expect(placeProjectableRow(row("dormant"), true, NOW).bucket).toBe("questions");
  });
  test("ending its turn dormant keeps it out of Needs You while its workers produce", () => {
    expect(placeProjectableRow(row("dormant"), false, NOW).bucket).toBe("working");
  });
});
