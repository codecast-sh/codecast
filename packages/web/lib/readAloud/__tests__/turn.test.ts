import { describe, expect, test } from "bun:test";
import { replyTurn } from "../turn";

const min = 60_000;
const now = 10_000 * min;
const row = (o: object = {}) => ({ message_count: 5, status: "active", agent_type: "claude_code", last_role_is_user: false, agent_status: "idle", agent_status_updated_at: now - 30 * min, updated_at: now - 30 * min, last_heartbeat: now, ...o });

describe("when the turn is still open for reading a reply aloud", () => {
  test("a daemon session that just said idle is not over: its final answer may be a moment away", () => {
    expect(replyTurn(row({ agent_status: "idle", agent_status_updated_at: now - 1000, updated_at: now - 1000 }), 0, now)).toBe("live");
  });

  test("and it closes once the idle has held past the inbox's own grace", () => {
    expect(replyTurn(row({ agent_status: "idle", agent_status_updated_at: now - 2 * min, updated_at: now - 2 * min }), 0, now)).toBe("over");
  });

  test("a turn that waits on the person is not finished: a permission, a question, an open approval", () => {
    expect(replyTurn(row({ agent_status: "permission_blocked", agent_status_updated_at: now - 1000, updated_at: now - 1000 }), 0, now)).toBe("open");
    expect(replyTurn(row({ awaiting_input: true }), 0, now)).toBe("open");
    expect(replyTurn(row({ auq_open: true }), 0, now)).toBe("open");
    expect(replyTurn(row(), 1, now)).toBe("open");
  });

  test("a message waiting for the agent keeps it open", () => {
    expect(replyTurn(row({ has_pending: true }), 0, now)).toBe("open");
  });

  test("a conversation with no session row is not held up", () => {
    expect(replyTurn(undefined, 0, now)).toBe("over");
  });

  test("a status stuck on working settles with time, the way the inbox settles it", () => {
    const stuck = (age: number) => row({ agent_status: "working", agent_status_updated_at: now - age, updated_at: now - age, last_heartbeat: now - age });
    expect(replyTurn(stuck(10 * 1000), 0, now)).toBe("live");
    expect(replyTurn(stuck(3 * 60 * min), 0, now)).toBe("over");
  });
});
