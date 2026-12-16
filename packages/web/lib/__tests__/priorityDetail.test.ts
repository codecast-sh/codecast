// A priority's `show` answer as the store keeps it (lib/priorityDetail).
import { describe, expect, test } from "bun:test";
import type { PriorityItem } from "@codecast/shared/contracts/priorities";
import { detailRowOf, priorityInStore } from "../priorityDetail";

const task = (short_id: string, status = "open"): PriorityItem => ({
  kind: "task", id: `t-${short_id}`, short_id, title: short_id, status, priority: "high", critical: true, state: status === "done" ? "done" : "unstarted", last_active_at: 0, by: "pass",
});
const listRow = (over: Record<string, unknown> = {}) => ({
  _id: "p9", short_id: "pri-9", title: "Mine", mine: true, user_id: "me", rank: 1, person_pos: 1, ai_rank: null, rank_source: "person", status: "active", status_set_by: "pass",
  workspace: "team:t1", last_active_at: 0, steps: [], items: [task("ct-1")], counts: { critical_done: 0, critical_total: 1 }, sessions: [], ...over,
}) as any;
const show = (over: Record<string, unknown> = {}) => ({ ...listRow(), items: [task("ct-1"), task("ct-2")], counts: { critical_done: 0, critical_total: 2 }, corrections: [], other_sessions: [], shipped_sessions: ["conv-1"], ...over }) as any;

describe("detailRowOf", () => {
  test("a teammate's priority the list does not hold keeps the server's rank on its base", () => {
    const theirs = show({ title: "Theirs", mine: false, rank: 3 });
    const d = detailRowOf(theirs, undefined, undefined, 0);
    expect(d.base?.rank).toBe(3);
    // Its base never carries show's own fields.
    expect(d.base).not.toHaveProperty("corrections");
    expect(d.base).not.toHaveProperty("other_sessions");
    expect(d.shipped_sessions).toEqual(["conv-1"]);
  });

  test("a listed row keeps its own items unless the list's are partial or cut", () => {
    expect(detailRowOf(show(), listRow(), undefined, 0).items).toBeUndefined();
    expect(detailRowOf(show(), listRow(), undefined, 0).base).toBeUndefined();
    expect(detailRowOf(show(), listRow({ items_partial: true }), undefined, 0).items?.map((i) => i.short_id)).toEqual(["ct-1", "ct-2"]);
    expect(detailRowOf(show(), listRow({ items_cut: true }), undefined, 0).items?.map((i) => i.short_id)).toEqual(["ct-1", "ct-2"]);
  });
});

describe("priorityInStore", () => {
  test("a partial list row reads the detail's full items, with the store's task rows laid over them", () => {
    // A partial row's counts are the server's whole critical path; only its items are cut short.
    const row = listRow({ items_partial: true, counts: { critical_done: 0, critical_total: 2, finished: 0, in_flight: 0 } });
    const detail = detailRowOf(show(), row, undefined, 0);
    const tasks = { "t-ct-2": { short_id: "ct-2", title: "ct-2", status: "done", priority: "high", closed_at: 5 } };
    const view = priorityInStore({ priorities: { p9: row }, priorityDetails: { p9: detail }, tasks }, "pri-9")!;
    expect(view.items.map((i) => [i.short_id, i.state])).toEqual([["ct-1", "unstarted"], ["ct-2", "done"]]);
    expect(view.items_partial).toBe(false);
    expect(view.counts).toEqual({ critical_done: 1, critical_total: 2, finished: 1, in_flight: 0 });
    expect(view.shipped_sessions).toEqual(["conv-1"]);
  });

  test("a complete list row reads its own items, the store's task rows laid on", () => {
    const tasks = { "t-ct-1": { short_id: "ct-1", title: "Renamed", status: "in_progress", priority: "high" } };
    const view = priorityInStore({ priorities: { p9: listRow() }, tasks }, "pri-9")!;
    expect(view.items.map((i) => [i.short_id, i.title, i.state])).toEqual([["ct-1", "Renamed", "idle"]]);
  });
});
