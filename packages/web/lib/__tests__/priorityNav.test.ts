// The /priorities keyboard focus as pure functions: the stops j/k walk, where
// focus lands after a push or a fold, the items a row draws, and what Enter
// does on a stop.
// Run: bun test lib/__tests__/priorityNav.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityItem } from "@codecast/shared/contracts/priorities";
import type { PriorityRow } from "../priorities";
import { buildModels, lastDays, LIST_ITEMS, listedItems, type PriorityModel } from "../priorityList";
import { focusAction, focusStops, headingAncestors, itemFocusKey, moveFocus, resolveFocus, timelineItems, timelineStops, type FocusStop, type NavItem } from "../priorityNav";

const NOW = Date.now();
const HOUR = 3_600_000;
const session = (id: string, state: "dormant" | "killed" | "needs_you", ageHours = 1): PriorityItem => ({
  kind: "session", id: `conv-${id}`, short_id: id, title: `Session ${id}`, state: state === "dormant" ? "idle" : state === "killed" ? "done" : "needs_you", session_state: state,
  mine: false, started_by_viewer: false, last_active_at: NOW - ageHours * HOUR,
});
const task = (id: string, status = "open", ageHours = 2): PriorityItem => ({
  kind: "task", id: `t-${id}`, short_id: id, title: `Task ${id}`, status, priority: "high", critical: true, state: status === "done" ? "done" : "unstarted", last_active_at: NOW - ageHours * HOUR, by: "pass",
});

function row(short_id: string, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: "", status: "active", rank: 1, person_pos: null, ai_rank: null, rank_source: "ai",
    status_set_by: "pass", serves: null, steps: [], items: [], counts: { critical_done: 0, critical_total: 0 }, workspace: "team:a", user_id: "me", owner: "Jason",
    owner_image: null, mine: true, first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [],
    correction_pending: false, ...over,
  } as PriorityRow;
}

const model = (r: PriorityRow): PriorityModel => buildModels([r], undefined, () => undefined, lastDays(10, NOW))[0];

const heading = (key: string, level: "section" | "group" = key.includes("/") ? "group" : "section"): NavItem => ({ kind: "heading", key, level });
const item = (r: PriorityRow, under: string[]): NavItem => ({ kind: "row", key: r.short_id, row: r, under });

// Workspace, then person: ws:a (me: p1, p2; u2: p3), ws:b (me: p4), and a past fold.
const P1 = row("p1"), P2 = row("p2"), P3 = row("p3", { user_id: "u2", mine: false }), P4 = row("p4", { workspace: "team:b" });
const ITEMS: NavItem[] = [
  heading("ws:a"),
  heading("ws:a/person:me"),
  item(P1, ["ws:a", "ws:a/person:me"]),
  item(P2, ["ws:a", "ws:a/person:me"]),
  { kind: "past", key: "past:ws:a/person:me", under: ["ws:a", "ws:a/person:me"], rows: [row("p9", { status: "done" }), row("p10", { status: "set_aside" })] },
  heading("ws:a/person:u2"),
  item(P3, ["ws:a", "ws:a/person:u2"]),
  heading("ws:b"),
  heading("ws:b/person:me"),
  item(P4, ["ws:b", "ws:b/person:me"]),
];
const ITEMS_OF: Record<string, string[]> = { p1: ["ct-1", "jx7a"], p3: ["ct-3"], p9: ["ct-9"] };
const stops = (folded: string[] = [], compact = false, openPast: string[] = []) =>
  focusStops(ITEMS, { folded: new Set(folded), compact, itemsOf: (r) => ITEMS_OF[r.short_id] ?? [], openPast: new Set(openPast) });
const keys = (list: FocusStop[]) => list.map((s) => s.key);

describe("focusStops", () => {
  test("rows in page order, each followed by its items; headings and past folds are not stops while open", () => {
    expect(keys(stops())).toEqual(["row:p1", "it:p1/ct-1", "it:p1/jx7a", "row:p2", "row:p3", "it:p3/ct-3", "row:p4"]);
    const it = stops()[1];
    expect(it).toEqual({ key: "it:p1/ct-1", kind: "item", short_id: "p1", item: "ct-1", under: ["ws:a", "ws:a/person:me"] });
    expect(itemFocusKey("p1", "ct-1")).toBe(it.key);
  });

  test("Compact: rows only", () => {
    expect(keys(stops([], true))).toEqual(["row:p1", "row:p2", "row:p3", "row:p4"]);
  });

  test("a folded section hides its rows and nested headings, and is itself a stop", () => {
    // ws:a/person:u2 is folded too, but under a folded section: not a stop.
    expect(keys(stops(["ws:a", "ws:a/person:u2"]))).toEqual(["head:ws:a", "row:p4"]);
    expect(stops(["ws:a"])[0]).toEqual({ key: "head:ws:a", kind: "heading", heading: "ws:a", under: [] });
  });

  test("a folded group is a stop in its place", () => {
    expect(keys(stops(["ws:a/person:me"]))).toEqual(["head:ws:a/person:me", "row:p3", "it:p3/ct-3", "row:p4"]);
    expect(stops(["ws:a/person:me"])[0].under).toEqual(["ws:a"]);
  });

  test("an open past fold's rows are stops in its place, with their items unless Compact", () => {
    const past = "past:ws:a/person:me";
    expect(keys(stops([], false, [past]))).toEqual(["row:p1", "it:p1/ct-1", "it:p1/jx7a", "row:p2", "row:p9", "it:p9/ct-9", "row:p10", "row:p3", "it:p3/ct-3", "row:p4"]);
    expect(stops([], false, [past]).find((s) => s.key === "row:p9")?.under).toEqual(["ws:a", "ws:a/person:me"]);
    expect(keys(stops([], true, [past]))).toEqual(["row:p1", "row:p2", "row:p9", "row:p10", "row:p3", "row:p4"]);
    // Under a folded group: hidden with it.
    expect(keys(stops(["ws:a/person:me"], true, [past]))).toEqual(["head:ws:a/person:me", "row:p3", "row:p4"]);
  });

  test("a heading's ancestors are its key's prefixes", () => {
    expect(headingAncestors("ws:a")).toEqual([]);
    expect(headingAncestors("person:u1/ws:team:x")).toEqual(["person:u1"]);
  });
});

describe("moveFocus", () => {
  const s = stops();
  test("from nothing: the first going down, the last going up", () => {
    expect(moveFocus(s, null, 1)).toBe("row:p1");
    expect(moveFocus(s, null, -1)).toBe("row:p4");
  });
  test("steps, and stops at either end", () => {
    expect(moveFocus(s, "row:p1", 1)).toBe("it:p1/ct-1");
    expect(moveFocus(s, "it:p1/ct-1", -1)).toBe("row:p1");
    expect(moveFocus(s, "row:p1", -1)).toBe("row:p1");
    expect(moveFocus(s, "row:p4", 1)).toBe("row:p4");
  });
  test("a key no longer there starts over; no stops, no focus", () => {
    expect(moveFocus(s, "row:gone", 1)).toBe("row:p1");
    expect(moveFocus([], null, 1)).toBeNull();
  });
});

describe("resolveFocus", () => {
  const prev = stops();
  test("the same stop while it is there", () => {
    expect(resolveFocus("row:p2", prev, stops())).toBe("row:p2");
  });
  test("a push removes the focused row: the next stop", () => {
    const next = prev.filter((s) => s.key !== "row:p2");
    expect(resolveFocus("row:p2", prev, next)).toBe("row:p3");
    // The last one goes: the one before it.
    expect(resolveFocus("row:p4", prev, prev.filter((s) => s.key !== "row:p4"))).toBe("it:p3/ct-3");
  });
  test("a push removes the focused item: its row", () => {
    const next = prev.filter((s) => s.key !== "it:p1/jx7a");
    expect(resolveFocus("it:p1/jx7a", prev, next)).toBe("row:p1");
  });
  test("a fold of its group: the folded heading, the outermost one folded", () => {
    expect(resolveFocus("it:p1/jx7a", prev, stops(["ws:a/person:me"]))).toBe("head:ws:a/person:me");
    expect(resolveFocus("row:p3", prev, stops(["ws:a"]))).toBe("head:ws:a");
    // A folded group whose section then folds: the section.
    const groupFolded = stops(["ws:a/person:me"]);
    expect(resolveFocus("head:ws:a/person:me", groupFolded, stops(["ws:a/person:me", "ws:a"]))).toBe("head:ws:a");
  });
  test("an unfold lands on the first stop it revealed", () => {
    const folded = stops(["ws:a/person:me"]);
    expect(resolveFocus("head:ws:a/person:me", folded, stops())).toBe("row:p1");
    // A section unfolds onto its nested folded group: that heading is what it revealed.
    expect(resolveFocus("head:ws:a", stops(["ws:a", "ws:a/person:me"]), stops(["ws:a/person:me"]))).toBe("head:ws:a/person:me");
  });
  test("no stops, or no focus: null", () => {
    expect(resolveFocus("row:p1", prev, [])).toBeNull();
    expect(resolveFocus(null, prev, prev)).toBeNull();
  });
});

describe("listedItems", () => {
  test("a list row draws its first open items, best first; its page draws them all", () => {
    const open = Array.from({ length: LIST_ITEMS + 2 }, (_, i) => task(`ct-${i}`, "open", i + 1));
    const m = buildModels([row("p7", { items: [...open, task("ct-done", "done")] })], undefined, () => undefined, lastDays(10, NOW))[0];
    expect(m.open).toHaveLength(LIST_ITEMS + 2);
    expect(listedItems(m).map((i) => i.short_id)).toEqual(open.slice(0, LIST_ITEMS).map((i) => i.short_id));
    const few = buildModels([row("p8", { items: open.slice(0, 2) })], undefined, () => undefined, lastDays(10, NOW))[0];
    expect(listedItems(few)).toBe(few.open);
  });

  test("a session that needs you is never cut: every one is drawn, then the rest fill to LIST_ITEMS, in the model's order", () => {
    // Seven open items: five tasks and two sessions that need you.
    const open = [...Array.from({ length: 5 }, (_, i) => task(`ct-${i}`, "open", i + 1)), session("s1", "needs_you", 50), session("s2", "needs_you", 60)];
    const m = buildModels([row("p9", { items: open })], undefined, () => undefined, lastDays(10, NOW))[0];
    const order = m.open.map((i) => i.short_id);
    // Both asking sessions, then the first three of the rest, kept in the model's order.
    const rest = order.filter((id) => !id.startsWith("s")).slice(0, 3);
    expect(listedItems(m).map((i) => i.short_id)).toEqual(order.filter((id) => id.startsWith("s") || rest.includes(id)));
    expect(listedItems(m)).toHaveLength(LIST_ITEMS);
    expect(listedItems(m).filter((i) => i.state === "needs_you")).toHaveLength(2);
    // More asking sessions than LIST_ITEMS: all of them, nothing else.
    const many = Array.from({ length: LIST_ITEMS + 1 }, (_, i) => session(`n${i}`, "needs_you", i + 1));
    const mm = buildModels([row("p10", { items: [task("ct-x", "open", 0.5), ...many] })], undefined, () => undefined, lastDays(10, NOW))[0];
    expect(listedItems(mm).map((i) => i.short_id).sort()).toEqual(many.map((i) => i.short_id).sort());
  });
});

describe("focusAction", () => {
  const r = row("p5", { items: [session("w", "dormant"), task("ct-5"), session("k", "killed")] });
  const m = model(r);
  const it = (item: string): FocusStop => ({ key: `it:p5/${item}`, kind: "item", short_id: "p5", item, under: [] });
  const rowStop: FocusStop = { key: "row:p5", kind: "row", short_id: "p5", under: [] };
  const head: FocusStop = { key: "head:ws:a", kind: "heading", heading: "ws:a", under: [] };

  test("Enter: a priority opens its page; a folded heading unfolds", () => {
    expect(focusAction(rowStop, m)).toEqual({ open: "/priorities/p5" });
    expect(focusAction(head, undefined)).toEqual({ unfold: "ws:a" });
  });
  test("Enter on an item opens it: a session's conversation, a task's page, a done one too", () => {
    expect(focusAction(it("w"), m)).toEqual({ open: "/conversation/conv-w" });
    expect(focusAction(it("ct-5"), m)).toEqual({ open: "/tasks/ct-5" });
    expect(focusAction(it("k"), m)).toEqual({ open: "/conversation/conv-k" });
  });
  test("an item the model no longer has, or no model: nothing", () => {
    expect(focusAction(it("gone"), m)).toBeNull();
    expect(focusAction(it("w"), undefined)).toBeNull();
  });
});

describe("the Completed timeline's stops", () => {
  const done = row("pri-9", { status: "done", items: [task("ct-1", "done"), task("ct-2"), session("a", "dormant")] });
  const [m] = buildModels([done], undefined, () => undefined, lastDays(10, NOW));
  const NONE = new Set<string>();

  test("an entry's items are what it left open off the critical path: a loose session and open low tasks, never a critical or done one", () => {
    const low = { ...task("ct-3"), priority: "medium", critical: false } as PriorityItem;
    const r = row("pri-7", { status: "done", items: [task("ct-1", "done"), task("ct-2"), session("a", "dormant"), low, { ...low, short_id: "ct-4", id: "t-ct-4", status: "done", state: "done" } as PriorityItem] });
    const [model] = buildModels([r], undefined, () => undefined, lastDays(10, NOW));
    expect(timelineItems(model)).toEqual(["a", "ct-3"]);
  });

  test("a session standing for a critical task is on the path, so not left over; one standing for a low task is", () => {
    const stand = (id: string, task_priority: string, task_status: string) => ({ ...session(id, "dormant"), task: `ct-${id}`, task_priority, task_status }) as PriorityItem;
    const r = row("pri-8", { status: "done", items: [stand("s1", "urgent", "open"), stand("s2", "low", "open")] });
    const [model] = buildModels([r], undefined, () => undefined, lastDays(10, NOW));
    expect(timelineItems(model)).toEqual(["s2"]);
  });

  test("each entry, then what it draws; Compact keeps the entries alone; they follow the sections' stops", () => {
    const of = () => ["ct-2"];
    expect(timelineStops([done], { compact: false, itemsOf: of }).map((s) => s.key)).toEqual(["row:pri-9", "it:pri-9/ct-2"]);
    expect(timelineStops([done], { compact: true, itemsOf: of }).map((s) => s.key)).toEqual(["row:pri-9"]);
    const stops = [...focusStops([{ kind: "row", key: "pri-1", row: row("pri-1"), under: [] }], { folded: NONE, compact: true, itemsOf: () => [] }), ...timelineStops([done], { compact: true, itemsOf: of })];
    expect(moveFocus(stops, "row:pri-1", 1)).toBe("row:pri-9");
    expect(focusAction(stops[1], m)).toEqual({ open: "/priorities/pri-9" });
  });
});
