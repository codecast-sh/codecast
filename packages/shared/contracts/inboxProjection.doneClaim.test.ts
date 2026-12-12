import { describe, expect, test } from "bun:test";
import { classifyWorkState, isHardBlocked, type InboxPlacementInput } from "./inboxProjection";

function input(partial: Partial<InboxPlacementInput> = {}): InboxPlacementInput {
  return { agentStatus: undefined, isIdle: true, awaitingInput: false, hasPending: false, isUnresponsive: false, messageCount: 5, dismissed: false, stashed: false, pinned: false, isAnchor: false, asking: false, ...partial };
}

// A done claim is the agent's word, checked against its final message: when
// the work asked for is unfinished and needs the person, the session needs
// them; offered follow-ups beyond the ask leave it done (Jason, 2026-12-11).
describe("classifyWorkState — a done claim the classifier checks", () => {
  test("a needs_input verdict overrules the daemon's done and the pinned done alike", () => {
    expect(classifyWorkState(input({ agentStatus: "done", isIdle: true, settleVerdict: "needs_input" }))).toBe("needs_input");
    expect(classifyWorkState(input({ isIdle: true, declaredStatus: "done", settleVerdict: "needs_input" }))).toBe("needs_input");
    expect(classifyWorkState(input({ agentStatus: "idle", isIdle: true, declaredStatus: "done", pinSpeaks: true, settleVerdict: "needs_input" }))).toBe("needs_input");
  });

  test("with no verdict yet, or one that agrees or names a machine, the claim stands", () => {
    for (const settleVerdict of [null, "done", "machine_wait"]) {
      expect(classifyWorkState(input({ agentStatus: "done", isIdle: true, settleVerdict }))).toBe("done");
      expect(classifyWorkState(input({ isIdle: true, declaredStatus: "done", settleVerdict }))).toBe("done");
    }
  });

  test("a refuted claim is not a delivery: no park softens it, and an exit after it reads as a death", () => {
    expect(classifyWorkState(input({ agentStatus: "done", isIdle: true, settleVerdict: "needs_input", parkedWakeLive: true }))).toBe("needs_input");
    expect(classifyWorkState(input({ agentStatus: "stopped", declaredStatus: "done", settleVerdict: "needs_input" }))).toBe("needs_input");
    expect(isHardBlocked(input({ agentStatus: "stopped", declaredStatus: "done", settleVerdict: "needs_input" }))).toBe(true);
  });

  test("a dormant claim is not checked: the classifier cannot see the wake it names", () => {
    expect(classifyWorkState(input({ agentStatus: "dormant", isIdle: true, settleVerdict: "needs_input" }))).toBe("dormant");
  });
});
