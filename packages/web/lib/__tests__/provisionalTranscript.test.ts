import { describe, expect, test } from "bun:test";
import { firstMessageOnItsWay, provisionalLastUserRow } from "../provisionalTranscript";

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
  test("a session whose first message waits for its agent has begun, one with nothing sent has not", () => {
    expect(firstMessageOnItsWay({ message_count: 0, has_pending: true })).toBe(true);
    expect(firstMessageOnItsWay({ message_count: 0, has_pending: false })).toBe(false);
    expect(firstMessageOnItsWay({ message_count: 2, has_pending: true })).toBe(false);
    expect(firstMessageOnItsWay(undefined)).toBe(false);
    expect(provisionalLastUserRow("c1", { ...row, message_count: 0, has_pending: true }, 0)).toMatchObject({ content: "fix the stuck sessions" });
  });
});
