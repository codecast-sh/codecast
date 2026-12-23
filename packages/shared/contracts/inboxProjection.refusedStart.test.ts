// A refused start leaves the brief queued on a row with no messages, and the queued brief read as working (ct-117011).
import { describe, expect, test } from "bun:test";
import { classifyWorkState, type WorkStateInput } from "./inboxProjection";

const refused: WorkStateInput = { messageCount: 0, hasPending: true, sessionError: true, isIdle: false, awaitingInput: false, isUnresponsive: false };

describe("a session whose start was refused", () => {
  test("needs input, not working, whether or not its queued brief already reads unresponsive", () => {
    expect(classifyWorkState(refused)).toBe("needs_input");
    expect(classifyWorkState({ ...refused, isUnresponsive: true })).toBe("needs_input");
  });

  test("a start under way, one with no error, and a session with history read as before", () => {
    expect(classifyWorkState({ ...refused, agentStatus: "working" })).toBe("working");
    expect(classifyWorkState({ ...refused, sessionError: false })).toBe("working");
    expect(classifyWorkState({ ...refused, messageCount: 4 })).toBe("working");
    expect(classifyWorkState({ ...refused, startQueued: true })).toBe("dormant");
    expect(classifyWorkState({ ...refused, killed: true })).toBe("idle");
  });
});
