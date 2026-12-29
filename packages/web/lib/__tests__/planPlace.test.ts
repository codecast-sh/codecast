import { describe, expect, test } from "bun:test";
import { planPlace } from "../planPlace";

describe("planPlace", () => {
  const asst = (id?: string) => ({ role: "assistant", tool_calls: id ? [{ id }] : null });
  const user = { role: "user" };
  test("the last thing the agent wrote is current, whatever the person or the system wrote after it", () => {
    expect(planPlace([asst("a"), asst("plan")], "plan")).toBe("current");
    expect(planPlace([asst("plan"), user, { role: "system" }], "plan")).toBe("current");
  });
  test("a plan is passed once the agent writes again: another plan, a question, or only words", () => {
    expect(planPlace([asst("plan"), asst("plan-2")], "plan")).toBe("passed");
    expect(planPlace([asst("plan"), user, asst("question")], "plan")).toBe("passed");
    expect(planPlace([asst("plan"), asst()], "plan")).toBe("passed");
  });
  test("a plan these rows do not hold is unknown", () => {
    expect(planPlace([asst("a"), asst("b")], "plan")).toBe("unknown");
    expect(planPlace(undefined, "plan")).toBe("unknown");
  });
  test("a question in the plan's own message with no result leaves the plan unknown, whatever its order", () => {
    const both = (...calls: Array<{ id: string; name: string }>) => [{ role: "assistant", tool_calls: calls }];
    const plan = { id: "plan", name: "ExitPlanMode" };
    const ask = { id: "ask", name: "AskUserQuestion" };
    expect(planPlace(both(ask, plan), "plan")).toBe("unknown");
    expect(planPlace(both(plan, ask), "plan")).toBe("unknown");
    expect(planPlace(both(plan, { id: "plan-2", name: "ExitPlanMode" }), "plan")).toBe("unknown");
  });
  test("a question in the same message that was answered, and calls that take no keys, do not", () => {
    const plan = { id: "plan", name: "ExitPlanMode" };
    const rows = [{ role: "assistant", tool_calls: [{ id: "ask", name: "AskUserQuestion" }, plan] }, { role: "user", tool_results: [{ tool_use_id: "ask" }] }];
    expect(planPlace(rows, "plan")).toBe("current");
    expect(planPlace([{ role: "assistant", tool_calls: [{ id: "b", name: "Bash" }, plan] }], "plan")).toBe("current");
  });
});
