import { describe, expect, test } from "bun:test";
import { approvalLines, isNeedsApproval } from "./approval";

describe("approvalLines", () => {
  test("names every decision and the dormant line to end the turn with", () => {
    const res = {
      needs_approval: { decision: "sd-1", secret: "a" },
      approvals: [{ decision: "sd-1", secret: "a" }, { decision: "sd-2", secret: "b" }],
      message: "m",
    };
    expect(isNeedsApproval(res)).toBe(true);
    expect(isNeedsApproval({ secrets: [] })).toBe(false);
    const [what, hint, next] = approvalLines(res);
    expect(what).toContain("a, b wait on a person's approval for this session (sd-1, sd-2)");
    expect(hint).toContain("you gave no reason");
    expect(hint).toContain('run it again with --why "');
    // A command with no --why of its own is told one that carries it and prints nothing.
    expect(approvalLines(res, undefined, false)[1]).toMatch(/cast vault run a b --why "[^"]+" -- true/);
    expect(approvalLines(res, "test")[1]).toContain("you gave no clear reason");
    expect(next).toContain(`cast state --status dormant "Waiting on sd-1, sd-2 to use a, b"`);
  });

  test("a read that gave a --why is not told to add one: the server put it on the decision", () => {
    const res = { needs_approval: { decision: "sd-1", secret: "a" }, approvals: [], message: "m" };
    const lines = approvalLines(res, "run the tests");
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("--why");
  });
});
