import { describe, expect, test } from "bun:test";
import { progressAsOf, progressMovement, type PriorityProgressEvent } from "./priorities";

const est = (pct: number, at: number): PriorityProgressEvent => ({ kind: "estimate", pct, confidence: "medium", basis: "", at });
const goal = (at: number): PriorityProgressEvent => ({ kind: "goal", done_when: "x", at });

describe("progressAsOf", () => {
  const h = [est(10, 100), est(30, 200), goal(300), est(5, 301), est(20, 400)];
  test("the newest estimate at or before the moment; none before the first or between a goal change and the next estimate", () => {
    expect([50, 100, 250, 300, 301, 399, 1000].map((t) => progressAsOf(h, t))).toEqual([null, 10, 30, null, 5, 5, 20]);
  });
});

describe("progressMovement", () => {
  test("the last estimate less the one before the window", () => {
    expect(progressMovement([est(10, 100), est(30, 200), est(45, 300)], 150)).toBe(35);
    expect(progressMovement([est(10, 100), est(30, 200), est(45, 300)], 150, 250)).toBe(20);
  });
  test("an estimate made exactly at the window's start is its baseline, as progressAsOf reads it", () => {
    const h = [est(10, 100), est(30, 150), est(45, 300)];
    expect(progressMovement(h, 150)).toBe((progressAsOf(h, 1000) ?? 0) - (progressAsOf(h, 150) ?? 0));
  });
  test("the first estimate ever moves nothing; a drop is negative", () => {
    expect(progressMovement([est(40, 200)], 100)).toBe(0);
    expect(progressMovement([est(40, 100), est(25, 200)], 150)).toBe(-15);
  });
  test("a goal change earns nothing, and work before it in the window still counts", () => {
    // 10 → 30 under the old goal today, then a narrower goal estimated at 80, then 90.
    expect(progressMovement([est(10, 100), est(30, 200), goal(250), est(80, 251), est(90, 300)], 150)).toBe(30);
    // A goal changed before the window: only movement after its first estimate counts.
    expect(progressMovement([est(50, 50), goal(60), est(80, 70), est(85, 200)], 150)).toBe(5);
    // Nothing in the window.
    expect(progressMovement([est(10, 100)], 150)).toBe(0);
  });
});
