import { describe, expect, it } from "bun:test";
import { partitionTriggerInbox, triggerDockView, triggersSeenStamp, type TaskRow } from "./triggerTasks";

const NOW = Date.now();
const task = (id: string, extra: Partial<TaskRow> = {}): TaskRow => ({
  _id: id,
  title: `Task ${id}`,
  prompt: "do the thing",
  status: "scheduled",
  mode: "apply",
  schedule_type: "recurring",
  interval_ms: 3_600_000,
  run_at: NOW + 60_000,
  run_count: 1,
  created_at: NOW - 86_400_000,
  last_run_at: NOW - 1_000,
  ...extra,
});
const once = task("once", { schedule_type: "once", interval_ms: undefined, run_at: NOW + 1_000 });
const tasks = [
  once,
  task("hourly"),
  task("event", { schedule_type: "event", run_at: undefined, last_run_at: undefined }),
  task("paused", { status: "paused", run_at: NOW + 5_000, last_run_at: undefined }),
];

describe("triggerDockView", () => {
  const { rows } = partitionTriggerInbox(tasks, {});

  it("leaves the one-time triggers out of the list, the next fire and the unread count", () => {
    const view = triggerDockView(rows, false);
    expect(view.shown.map((r) => r.task._id).sort()).toEqual(["event", "hourly", "paused"]);
    expect(view.next?._id).toBe("hourly");
    expect(view.unreadCount).toBe(1);
  });

  it("shows every trigger when asked, and still counts what repeats", () => {
    const view = triggerDockView(rows, true);
    expect(view.shown).toHaveLength(4);
    expect(view.next?._id).toBe("once");
    expect(view.unreadCount).toBe(2);
    expect(view.repeatingCount).toBe(3);
  });

  it("has nothing to announce when only one-time triggers are armed", () => {
    const only = partitionTriggerInbox([once], {}).rows;
    expect(triggerDockView(only, false)).toEqual({ shown: [], next: undefined, unreadCount: 0, repeatingCount: 0 });
  });
});

describe("closing the dock marks read only what it showed", () => {
  const after = (all: boolean) => {
    const ui: { schedules_seen_at?: number; schedules_repeating_seen_at?: number } = triggersSeenStamp(all, NOW);
    const { rows } = partitionTriggerInbox(tasks, {}, { seenAt: ui.schedules_seen_at, repeatingSeenAt: ui.schedules_repeating_seen_at });
    return rows.filter((r) => r.unread).map((r) => r.task._id);
  };

  it("closed on Recurring, a one-time outcome is still new when All opens", () => {
    expect(after(false)).toEqual(["once"]);
  });

  it("closed on All, every outcome is read", () => {
    expect(after(true)).toEqual([]);
  });
});
