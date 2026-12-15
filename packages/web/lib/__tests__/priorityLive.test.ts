// lib/priorityLive withLiveTasks: the store's task rows laid over a priority
// row at read time, so closing a critical task repaints the priority at once.
import { describe, expect, test } from "bun:test";
import type { PriorityItem, PriorityRow } from "@codecast/shared/contracts/priorities";
import { liveTasksSig, withLiveTasks } from "../priorityLive";
import { isSleeping } from "../priorityFilters";

const task = (n: number, status: string, priority: string): PriorityItem => ({
  kind: "task", id: `t${n}`, short_id: `ct-${n}`, title: `Task ${n}`, status, priority, critical: priority === "high" || priority === "urgent",
  state: status === "done" ? "done" : "unstarted", last_active_at: 1, by: "pass",
});
const standIn = (n: number, status: string, priority: string): PriorityItem => ({
  kind: "session", id: `c${n}`, short_id: `jx7s${n}`, title: `Session ${n}`, state: "idle", session_state: "idle", last_active_at: 1, mine: true, started_by_viewer: true,
  task: `ct-${n}`, task_status: status, task_priority: priority,
});
const row = (items: PriorityItem[], over: Partial<PriorityRow> = {}): PriorityRow => ({
  _id: "p1", short_id: "pri-1", title: "P", summary: "", status: "active", status_set_by: "pass", rank: 1, person_pos: null, ai_rank: 1, rank_source: "ai", serves: null,
  steps: [], items, counts: { critical_done: 0, critical_total: 2 }, workspace: "user:u", user_id: "u", owner: "U", owner_image: null, mine: true,
  first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over,
} as PriorityRow);
const tasks = (...rows: Array<[string, string, string]>) => Object.fromEntries(rows.map(([short_id, status, priority], i) => [`id${i}`, { _id: `id${i}`, short_id, title: `Task ${short_id.slice(3)}`, status, priority, updated_at: 100 + i, closed_at: status === "done" ? 500 + i : undefined }]));

describe("withLiveTasks", () => {
  test("the row itself while no task it names says anything new", () => {
    const r = row([task(1, "open", "high"), standIn(2, "in_progress", "urgent")]);
    expect(withLiveTasks(r, undefined)).toBe(r);
    expect(withLiveTasks(r, tasks(["ct-1", "open", "high"], ["ct-2", "in_progress", "urgent"]))).toBe(r);
  });

  test("closing the last open critical task completes the priority on the same read", () => {
    const r = row([task(1, "done", "high"), standIn(2, "in_progress", "urgent")], { counts: { critical_done: 1, critical_total: 2 } });
    const live = withLiveTasks(r, tasks(["ct-1", "done", "high"], ["ct-2", "done", "urgent"]));
    expect(live.counts).toEqual({ critical_done: 2, critical_total: 2 });
    expect(live.status).toBe("done");
    expect(live.done_at).toBe(501);
    const s = live.items.find((i) => i.kind === "session") as Extract<PriorityItem, { kind: "session" }>;
    expect(s.task_status).toBe("done");
  });

  test("a priority its session runs moves to evaluating when its path completes, never done: its session judges done", () => {
    const r = row([task(1, "done", "high"), standIn(2, "in_progress", "urgent")], { counts: { critical_done: 1, critical_total: 2 }, session_run: true });
    const live = withLiveTasks(r, tasks(["ct-1", "done", "high"], ["ct-2", "done", "urgent"]));
    expect(live.counts).toEqual({ critical_done: 2, critical_total: 2 });
    expect([live.status, live.done_at]).toEqual(["evaluating", null]);
  });

  test("an evaluating priority whose path reopens is active again on the same read", () => {
    const r = row([task(1, "done", "high"), task(2, "done", "urgent")], { status: "evaluating", rank: null, ai_rank: null, counts: { critical_done: 2, critical_total: 2 }, session_run: true, check_at: 99 });
    const live = withLiveTasks(r, tasks(["ct-1", "open", "high"], ["ct-2", "done", "urgent"]));
    expect(live.counts).toEqual({ critical_done: 1, critical_total: 2 });
    expect(live.status).toBe("active");
  });

  test("a task item takes the store's status, priority and title, and its state follows", () => {
    const r = row([task(1, "open", "medium")], { counts: { critical_done: 0, critical_total: 0 } });
    const live = withLiveTasks(r, tasks(["ct-1", "in_progress", "urgent"]));
    const t = live.items[0] as Extract<PriorityItem, { kind: "task" }>;
    expect([t.status, t.priority, t.critical, t.state, t.title]).toEqual(["in_progress", "urgent", true, "idle", "Task 1"]);
    expect(live.counts).toEqual({ critical_done: 0, critical_total: 1 });
    expect(live.status).toBe("active");
  });

  test("reopening a critical task reopens a done priority the pass closed; a person's done stands", () => {
    const items = [task(1, "done", "high")];
    const done = { status: "done" as const, done_at: 10, counts: { critical_done: 1, critical_total: 1 } };
    const reopened = withLiveTasks(row(items, done), tasks(["ct-1", "open", "high"]));
    expect([reopened.status, reopened.done_at, reopened.counts.critical_done]).toEqual(["active", null, 0]);
    const held = withLiveTasks(row(items, { ...done, status_set_by: "person" }), tasks(["ct-1", "open", "high"]));
    expect(held.status).toBe("done");
  });

  test("a person's reopening keeps its baseline: work it already had closing leaves it active, a critical task added since finishes it; one with no baseline is the path's", () => {
    const reopened = { status_set_by: "person" as const, counts: { critical_done: 1, critical_total: 2, reopened_total: 2 } };
    const atBaseline = withLiveTasks(row([task(1, "done", "high"), task(2, "open", "high")], reopened), tasks(["ct-1", "done", "high"], ["ct-2", "done", "high"]));
    expect([atBaseline.status, atBaseline.counts.reopened_total]).toEqual(["active", 2]);
    const grown = withLiveTasks(row([task(1, "done", "high"), task(2, "done", "high"), task(3, "open", "medium")], { ...reopened, counts: { critical_done: 2, critical_total: 2, reopened_total: 2 } }), tasks(["ct-3", "done", "high"]));
    expect([grown.status, grown.status_set_by]).toEqual(["done", "pass"]);
    const legacy = withLiveTasks(row([task(1, "open", "high")], { status_set_by: "person", counts: { critical_done: 0, critical_total: 1 } }), tasks(["ct-1", "done", "high"]));
    expect(legacy.status).toBe("done");
  });

  test("a sleeping priority whose last critical task closes is done, no longer asleep; one hidden from the timeline stays done when a task reopens", () => {
    const sleeping = row([task(1, "open", "high")], { snoozed_until: Date.now() + 86_400_000, counts: { critical_done: 0, critical_total: 1 } });
    const done = withLiveTasks(sleeping, tasks(["ct-1", "done", "high"]));
    expect([done.status, done.snoozed_until, isSleeping(done)]).toEqual(["done", null, false]);
    const hidden = row([task(1, "done", "high")], { status: "done", done_at: 10, archived: true, counts: { critical_done: 1, critical_total: 1 } });
    expect(withLiveTasks(hidden, tasks(["ct-1", "open", "high"])).status).toBe("done");
  });

  test("counts move by the difference, so tasks a partial row leaves out still count", () => {
    // The server counted 5 critical, 3 done; the row carries only one of them.
    const r = row([task(1, "open", "high")], { items_partial: true, counts: { critical_done: 3, critical_total: 5 } });
    expect(withLiveTasks(r, tasks(["ct-1", "done", "high"])).counts).toEqual({ critical_done: 4, critical_total: 5 });
    expect(withLiveTasks(r, tasks(["ct-1", "open", "low"])).counts).toEqual({ critical_done: 3, critical_total: 4 });
  });

  test("the same object while the tasks it reads are unchanged; the signature is a digest that moves only with what it reads", () => {
    const r = row([task(1, "open", "high")]);
    const t = tasks(["ct-1", "done", "high"]);
    expect(withLiveTasks(r, t)).toBe(withLiveTasks(r, { ...t, other: { short_id: "ct-99", status: "open", priority: "low" } }));
    const before = liveTasksSig(t as any);
    expect(before.length).toBeLessThan(24);
    expect(liveTasksSig({ ...t, id0: { ...(t as any).id0, updated_at: 99 } } as any)).toBe(before);
    expect(liveTasksSig(tasks(["ct-1", "open", "high"]) as any)).not.toBe(before);
  });
});
