// lib/priorityLive withLiveTasks: the store's task rows laid over a priority
// row at read time, so a task closing or starting repaints the priority at once.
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
  steps: [], items, counts: { critical_done: 0, critical_total: 2, finished: 0, in_flight: 0 }, workspace: "user:u", user_id: "u", owner: "U", owner_image: null, mine: true,
  first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over,
} as PriorityRow);
const tasks = (...rows: Array<[string, string, string]>) => Object.fromEntries(rows.map(([short_id, status, priority], i) => [`id${i}`, { _id: `id${i}`, short_id, title: `Task ${short_id.slice(3)}`, status, priority, updated_at: 100 + i, closed_at: status === "done" ? 500 + i : undefined }]));

describe("withLiveTasks", () => {
  /** Counts as the server settled them: critical (display) and the work path. */
  const counts = (critical_done: number, critical_total: number, finished: number, in_flight: number, extra: Record<string, number> = {}) => ({ critical_done, critical_total, finished, in_flight, ...extra });

  test("the row itself while no task it names says anything new", () => {
    const r = row([task(1, "open", "high"), standIn(2, "in_progress", "urgent")]);
    expect(withLiveTasks(r, undefined)).toBe(r);
    expect(withLiveTasks(r, tasks(["ct-1", "open", "high"], ["ct-2", "in_progress", "urgent"]))).toBe(r);
  });

  test("closing the last task in flight finishes the priority on the same read, whatever its tier", () => {
    const r = row([task(1, "done", "high"), task(2, "in_progress", "medium")], { counts: counts(1, 1, 1, 1) });
    const live = withLiveTasks(r, tasks(["ct-1", "done", "high"], ["ct-2", "done", "medium"]));
    expect(live.counts).toEqual(counts(1, 1, 2, 0));
    expect(live.status).toBe("done");
    expect(live.done_at).toBe(501);
  });

  test("a session's stand-in task moves only the critical counts: the session itself is on the work path, as the server counted it", () => {
    const r = row([standIn(2, "in_progress", "urgent")], { counts: counts(0, 1, 0, 1) });
    const live = withLiveTasks(r, tasks(["ct-1", "open", "low"], ["ct-2", "done", "urgent"]));
    expect(live.counts).toEqual(counts(1, 1, 0, 1));
    expect(live.status).toBe("active");
    expect((live.items[0] as Extract<PriorityItem, { kind: "session" }>).task_status).toBe("done");
  });

  test("a priority its session runs moves to evaluating when its work stops, never done: its session judges done", () => {
    const r = row([task(1, "done", "high"), task(2, "in_progress", "urgent")], { counts: counts(1, 2, 1, 1), session_run: true });
    const live = withLiveTasks(r, tasks(["ct-1", "done", "high"], ["ct-2", "done", "urgent"]));
    expect([live.status, live.done_at]).toEqual(["evaluating", null]);
  });

  test("an evaluating priority whose work goes back in flight is active again on the same read; an unstarted task does not reopen it", () => {
    const r = row([task(1, "done", "high"), task(2, "done", "urgent")], { status: "evaluating", rank: null, ai_rank: null, counts: counts(2, 2, 2, 0), session_run: true, check_at: 99 });
    expect(withLiveTasks(r, tasks(["ct-1", "open", "high"], ["ct-2", "done", "urgent"])).status).toBe("evaluating");
    const live = withLiveTasks(r, tasks(["ct-1", "in_review", "high"], ["ct-2", "done", "urgent"]));
    expect(live.counts).toEqual(counts(1, 2, 1, 1));
    expect(live.status).toBe("active");
  });

  test("a task item takes the store's status, priority and title, and its state follows", () => {
    const r = row([task(1, "open", "medium")], { counts: counts(0, 0, 0, 0) });
    const live = withLiveTasks(r, tasks(["ct-1", "in_progress", "urgent"]));
    const t = live.items[0] as Extract<PriorityItem, { kind: "task" }>;
    expect([t.status, t.priority, t.critical, t.state, t.title]).toEqual(["in_progress", "urgent", true, "idle", "Task 1"]);
    expect(live.counts).toEqual(counts(0, 1, 0, 1));
    expect(live.status).toBe("active");
  });

  test("a task back in flight reopens a done priority the pass closed; a person's done stands", () => {
    const items = [task(1, "done", "high")];
    const done = { status: "done" as const, done_at: 10, counts: counts(1, 1, 1, 0) };
    const reopened = withLiveTasks(row(items, done), tasks(["ct-1", "in_progress", "high"]));
    expect([reopened.status, reopened.done_at, reopened.counts.in_flight]).toEqual(["active", null, 1]);
    expect(withLiveTasks(row(items, done), tasks(["ct-1", "open", "high"])).status).toBe("done");
    const held = withLiveTasks(row(items, { ...done, status_set_by: "person" }), tasks(["ct-1", "in_progress", "high"]));
    expect(held.status).toBe("done");
  });

  test("a person's reopening keeps its baseline: only work finished since it finishes it", () => {
    const reopened = { status_set_by: "person" as const, counts: counts(1, 1, 1, 1, { reopened_total: 1 }) };
    const back = withLiveTasks(row([task(1, "done", "high"), task(2, "in_progress", "low")], reopened), tasks(["ct-2", "open", "low"]));
    expect([back.status, back.counts.reopened_total]).toEqual(["active", 1]);
    const grown = withLiveTasks(row([task(1, "done", "high"), task(2, "in_progress", "low")], reopened), tasks(["ct-2", "done", "low"]));
    expect([grown.status, grown.status_set_by]).toEqual(["done", "pass"]);
  });

  test("a row the server has not settled under the work path keeps its status, and gains no work counts", () => {
    // As priorityRead sends an unsettled row: critical counts only.
    const active = row([task(1, "in_progress", "high"), task(2, "in_progress", "low")], { counts: { critical_done: 0, critical_total: 1 } });
    const closed = withLiveTasks(active, tasks(["ct-1", "done", "high"]));
    expect([closed.status, closed.counts]).toEqual(["active", { critical_done: 1, critical_total: 1 }]);
    const done = row([task(1, "done", "high")], { status: "done", done_at: 10, counts: { critical_done: 1, critical_total: 1 } });
    expect(withLiveTasks(done, tasks(["ct-1", "in_progress", "high"])).status).toBe("done");
    const restored = row([task(1, "in_progress", "high")], { status_set_by: "person", counts: { critical_done: 0, critical_total: 1, reopened_total: 0 } });
    expect(withLiveTasks(restored, tasks(["ct-1", "done", "high"])).status).toBe("active");
  });

  test("a sleeping priority whose work stops is done, no longer asleep; one hidden from the timeline stays done when a task goes back in flight", () => {
    const sleeping = row([task(1, "in_progress", "high")], { snoozed_until: Date.now() + 86_400_000, counts: counts(0, 1, 0, 1) });
    const done = withLiveTasks(sleeping, tasks(["ct-1", "done", "high"]));
    expect([done.status, done.snoozed_until, isSleeping(done)]).toEqual(["done", null, false]);
    const hidden = row([task(1, "done", "high")], { status: "done", done_at: 10, archived: true, counts: counts(1, 1, 1, 0) });
    expect(withLiveTasks(hidden, tasks(["ct-1", "in_progress", "high"])).status).toBe("done");
  });

  test("counts move by the difference, so tasks and sessions a partial row leaves out still count", () => {
    // The server counted 5 critical (3 done), 4 finished and 2 in flight; the row carries only one task.
    const r = row([task(1, "in_progress", "high")], { items_partial: true, counts: counts(3, 5, 4, 2) });
    expect(withLiveTasks(r, tasks(["ct-1", "done", "high"])).counts).toEqual(counts(4, 5, 5, 1));
    expect(withLiveTasks(r, tasks(["ct-1", "in_progress", "low"])).counts).toEqual(counts(3, 4, 4, 2));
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
