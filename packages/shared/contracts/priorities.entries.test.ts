import { describe, expect, test } from "bun:test";
import { progressEntries, progressReset, progressWord, type PriorityProgressEvent } from "./priorities";

const est = (pct: number, at: number, confidence: "low" | "medium" = "medium"): PriorityProgressEvent => ({ kind: "estimate", pct, confidence, basis: `b${pct}`, at });
const goal = (at: number, done_when: string | null = "ten teams"): PriorityProgressEvent => ({ kind: "goal", done_when, at });

describe("progress entries", () => {
  test("an estimate says what it moved from, or that it is the first against a new goal; a goal change says the estimate it reset", () => {
    const entries = progressEntries([goal(0), est(10, 1), est(30, 2), est(30, 3), goal(4), est(5, 5), goal(6, null)]);
    expect(entries.map((e) => (e.kind === "estimate" ? [e.from, e.afterGoal] : [e.resetFrom, e.event.done_when]))).toEqual([
      [null, "ten teams"], [null, false], [10, false], [30, false], [30, "ten teams"], [null, true], [5, null],
    ]);
  });
  test("reset holds after a goal change no estimate followed, never before the first estimate", () => {
    expect(progressReset([goal(1)])).toBe(false);
    expect(progressReset([goal(1), est(20, 2), goal(3)])).toBe(true);
    expect(progressReset([goal(1), est(20, 2)])).toBe(false);
  });
  test("a low-confidence percent reads with ~", () => {
    expect([progressWord({ pct: 45, confidence: "low" }), progressWord({ pct: 45, confidence: "high" })]).toEqual(["~45%", "45%"]);
  });
});
