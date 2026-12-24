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
});
