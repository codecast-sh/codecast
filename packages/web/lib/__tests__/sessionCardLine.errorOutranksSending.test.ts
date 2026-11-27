import { describe, expect, test } from "bun:test";
import { sessionCardLine } from "../sessionCardLine";

// ct-102779: an error row with a send this window has not seen land read
// "Error · Sending", hiding the failure and its recovery. A failed agent's
// reason is the failure, whatever is still in flight to it.

const NOW = 1_700_000_000_000;
const base = { _id: "jx7s1", session_id: "s1", agent_type: "claude_code", title: "t", message_count: 6, updated_at: NOW - 60_000 };

describe("an error row with a send in flight", () => {
  test("says the failure, not Sending", () => {
    const row = { ...base, session_error: "Agent crashed: exit 1" } as any;
    const line = sessionCardLine({ row, status: "error", now: NOW, live: { pendingSend: true } });
    expect(line.reason).toBe("Agent crashed: exit 1");
  });

  test("an API failure says what failed, not Sending", () => {
    const row = { ...base, agent_status: "idle", pending_api_error: true, pending_api_error_kind: "limit" } as any;
    const line = sessionCardLine({ row, status: "error", now: NOW, live: { pendingSend: true } });
    expect(line.reason).toBe("Limit");
  });
});
