import { describe, expect, test } from "bun:test";
import { provisionalLastUserRow } from "../provisionalTranscript";

const row = { last_user_message: "fix the stuck sessions", message_count: 3, started_at: 1000 };

describe("provisionalLastUserRow", () => {
  test("paints the row's last user message while nothing is loaded", () => {
    expect(provisionalLastUserRow("c1", row, 0)).toMatchObject({ role: "user", content: "fix the stuck sessions", timestamp: 1000, _isProvisional: true });
  });
  test("steps aside once any message is loaded", () => {
    expect(provisionalLastUserRow("c1", row, 1)).toBeNull();
  });
  test("nothing to paint for a blank session, an agent-only start or a fork still copying", () => {
    expect(provisionalLastUserRow("c1", { ...row, message_count: 0 }, 0)).toBeNull();
    expect(provisionalLastUserRow("c1", { ...row, last_user_message: null }, 0)).toBeNull();
    expect(provisionalLastUserRow("c1", { ...row, fork_status: "copying" }, 0)).toBeNull();
  });
});
