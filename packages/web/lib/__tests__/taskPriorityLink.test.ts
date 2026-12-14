// Which priority a task's card and page name.
// Run: bun test lib/__tests__/taskPriorityLink.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityItem, PriorityRow } from "@codecast/shared/contracts/priorities";
import { priorityOfTask } from "../taskPriorityLink";

const task = (short_id: string): PriorityItem => ({ kind: "task", id: short_id, short_id, title: short_id, state: "unstarted", last_active_at: 0, status: "open", priority: "medium", critical: true, created_at: 0, by: "pass" } as PriorityItem);
const plan = (short_id: string): PriorityItem => ({ kind: "plan", id: short_id, short_id, title: short_id, state: "working", last_active_at: 0, status: "active", done: 0, total: 1, by: "pass" } as PriorityItem);
const session = (over: Record<string, unknown>): PriorityItem => ({ kind: "session", id: "c1", short_id: "jx1", title: "s", state: "working", last_active_at: 0, session_state: "working", mine: true, started_by_viewer: true, ...over } as PriorityItem);

function row(short_id: string, items: PriorityItem[], over: Partial<PriorityRow> = {}): PriorityRow {
  return { _id: short_id, short_id, title: short_id, status: "active", rank: 1, mine: true, items, counts: { critical_done: 0, critical_total: 0 }, ...over } as PriorityRow;
}

describe("priorityOfTask", () => {
  test("finds the priority that lists the task", () => {
    expect(priorityOfTask([row("pri-1", [task("ct-2")]), row("pri-2", [task("ct-1")])], { short_id: "ct-1" })?.short_id).toBe("pri-2");
  });

  test("finds it through the session standing for the task", () => {
    expect(priorityOfTask([row("pri-1", [session({ task: "ct-1" })])], { short_id: "ct-1" })?.short_id).toBe("pri-1");
  });

  test("finds it through the task's plan, listed or standing in a session", () => {
    expect(priorityOfTask([row("pri-1", [plan("pl-9")])], { short_id: "ct-1", plan: { short_id: "pl-9" } })?.short_id).toBe("pri-1");
    expect(priorityOfTask([row("pri-1", [session({ plan: "pl-9" })])], { short_id: "ct-1", plan: { short_id: "pl-9" } })?.short_id).toBe("pri-1");
  });

  test("null when none links it, or for a merged priority", () => {
    expect(priorityOfTask([row("pri-1", [task("ct-2")])], { short_id: "ct-1" })).toBeNull();
    expect(priorityOfTask([row("pri-1", [task("ct-1")], { status: "merged" })], { short_id: "ct-1" })).toBeNull();
    expect(priorityOfTask([row("pri-1", [task("ct-1")])], null)).toBeNull();
  });

  test("prefers active, then the viewer's own, then the best rank", () => {
    const rows = [
      row("done", [task("ct-1")], { status: "done", rank: null }),
      row("theirs", [task("ct-1")], { mine: false, rank: 1 }),
      row("mine-3", [task("ct-1")], { rank: 3 }),
      row("mine-2", [task("ct-1")], { rank: 2 }),
    ];
    expect(priorityOfTask(rows, { short_id: "ct-1" })?.short_id).toBe("mine-2");
  });
});
