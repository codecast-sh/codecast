import { describe, expect, test } from "bun:test";
import { needsYouKind, needsYouKindRank } from "./needsYouKind";

describe("needsYouKind", () => {
  test("names the act, and a turn with no ask is replied", () => {
    expect(needsYouKind({ awaiting_input: true })).toBe("question");
    expect(needsYouKind({ agent_status: "permission_blocked" })).toBe("question");
    expect(needsYouKind({}, { asksOk: true })).toBe("question");
    expect(needsYouKind({}, { asking: true })).toBe("decision");
    expect(needsYouKind({ settle_ask: { need: "decision" } })).toBe("decision");
    expect(needsYouKind({ settle_ask: { need: "answer" } })).toBe("question");
    expect(needsYouKind({ settle_ask: { need: "access" } })).toBe("access");
    expect(needsYouKind({ settle_ask: { need: "step" } })).toBe("step");
    expect(needsYouKind({ thread_state_status: "blocked" })).toBe("blocked");
    expect(needsYouKind({ pending_api_error: true })).toBe("fix");
    expect(needsYouKind({ agent_status: "stopped" })).toBe("fix");
    expect(needsYouKind({ is_unresponsive: true })).toBe("fix");
    expect(needsYouKind({}, { undelivered: true })).toBe("fix");
    expect(needsYouKind({ user_rest: "needs_input" })).toBe("replied");
    expect(needsYouKind({})).toBe("replied");
  });

  test("an open question outranks a settle need, and a block outranks a bare reply", () => {
    expect(needsYouKind({ awaiting_input: true, settle_ask: { need: "decision" } })).toBe("question");
    expect(needsYouKind({ thread_state_status: "blocked", settle_ask: { need: "access" } })).toBe("access");
    expect(needsYouKindRank("decision")).toBeLessThan(needsYouKindRank("replied"));
  });
});
