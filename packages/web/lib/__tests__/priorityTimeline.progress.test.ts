import { describe, expect, test } from "bun:test";
import { progressEntries, type PriorityProgressEvent } from "@codecast/shared/contracts/priorities";
import { pageTimeline } from "../priorityTimeline";

const est = (pct: number, at: number): PriorityProgressEvent => ({ kind: "estimate", pct, confidence: "medium", basis: `b${pct}`, at });
const goal = (at: number): PriorityProgressEvent => ({ kind: "goal", done_when: "ten teams", at });

describe("pageTimeline with progress", () => {
  test("History lays them among items newest first; a goal change and the estimate written with it keep their order", () => {
    const at = Date.UTC(2026, 11, 18, 18);
    const entries = progressEntries([est(20, at - 5_000), goal(at), est(30, at)]).map((p) => ({ ...p, at: p.event.at }));
    const t = pageTimeline([{ kind: "task", last_active_at: at - 1_000, closed_at: at - 1_000 }], [], at + 1_000, "UTC", entries);
    expect(t.days[0].entries.map((e) => (e.item ? "task" : `${e.progress!.kind}`))).toEqual(["estimate", "goal", "task", "estimate"]);
  });
});
