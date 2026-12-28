import { describe, expect, test } from "bun:test";
import { needsYouGroupsByKind, needsYouKind, needsYouKindRank, orderNeedsYouRows } from "./needsYouKind";
import { sessionCardLine } from "./sessionCardLine";

describe("needsYouKind", () => {
  test("names the act, and a turn with no ask is replied", () => {
    expect(needsYouKind({ awaiting_input: true })).toBe("question");
    expect(needsYouKind({ agent_status: "permission_blocked" })).toBe("question");
    expect(needsYouKind({}, { asksOk: true })).toBe("question");
    expect(needsYouKind({}, { asking: true })).toBe("decision");
    expect(needsYouKind({ settle_ask: { need: "decision" } })).toBe("decision");
    expect(needsYouKind({ settle_ask: { need: "answer" } })).toBe("question");
    expect(needsYouKind({ settle_ask: { text: "Which of the two should I ship?" } })).toBe("question");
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

  test("the card says the group heading, and a blocked row walks before a reply", () => {
    const now = 1_700_000_000_000;
    const line = (row: Record<string, unknown>) => sessionCardLine({ row: row as any, status: "needs_you", now }).reason;
    expect(line({ agent_status: "permission_blocked" })).toBe("Question");
    const asked = sessionCardLine({ row: { settle_ask: { text: "Which of the two should I ship?" } } as any, status: "needs_you", now });
    expect(asked.reason).toBe("Question");
    expect(asked.reasonTitle).toBeUndefined();
    expect(line({ user_rest: "needs_input" })).toBe("Replied");
    expect(line({ session_error: "boom" })).toBe("Fix");
    expect(line({ thread_state_status: "blocked" })).toBe("Blocked");
    expect(orderNeedsYouRows([{ id: "reply" }, { id: "block", thread_state_status: "blocked" }, { id: "reply2" }]).map((r) => r.id)).toEqual(["block", "reply", "reply2"]);
  });

  test("priority and created keep the person's order", () => {
    expect(needsYouGroupsByKind("priority")).toBe(false);
    expect(needsYouGroupsByKind("created")).toBe(false);
    expect(needsYouGroupsByKind("recent")).toBe(true);
    expect(needsYouGroupsByKind(undefined)).toBe(true);
  });
});
