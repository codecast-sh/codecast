// /priorities at a glance as pure functions: folding headings, the active
// priorities under each, and the helping-on list.
// Run: bun test lib/__tests__/priorityGlance.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityItem, PrioritySessionState } from "@codecast/shared/contracts/priorities";
import { itemStateOfSession } from "@codecast/shared/contracts/priorityDerive";
import type { PriorityRow } from "../priorities";
import type { DrawnMark } from "../../store/inboxMark";
import { activeUnder, foldAll, headingKeys, helpingOn, helpingTitle, isAllFolded, toggleFold, viewOffDefault, visibleItems } from "../priorityGlance";
import { buildSections, sectionItems, type SectionItem } from "../prioritySections";
import { focusStops, type NavItem } from "../priorityNav";

const NOW = Date.now();
const HOUR = 3_600_000;
const session = (id: string, state: PrioritySessionState, over: Record<string, unknown> = {}): PriorityItem => ({
  kind: "session", id: `conv-${id}`, short_id: id, title: `Session ${id}`, state: itemStateOfSession(state), session_state: state, mine: true, started_by_viewer: false, last_active_at: NOW - HOUR, ...over,
} as PriorityItem);

function row(short_id: string, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: "", status: "active", rank: 1, person_pos: null, ai_rank: null, rank_source: "ai",
    status_set_by: "pass", serves: null, steps: [], items: [], counts: { critical_done: 0, critical_total: 0 }, workspace: "team:a", user_id: "me", owner: "Jason Benn",
    owner_image: null, mine: true, first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [],
    correction_pending: false, ...over,
  } as PriorityRow;
}

const heading = (key: string, level: "section" | "group" = key.includes("/") ? "group" : "section"): NavItem => ({ kind: "heading", key, level });
const item = (r: PriorityRow, under: string[]): NavItem => ({ kind: "row", key: r.short_id, row: r, under });
const NAMES: Record<string, string> = { "team:a": "Codecast", "team:b": "Union" };

describe("folds", () => {
  const items: NavItem[] = [heading("ws:a"), heading("ws:a/person:me"), item(row("p1"), ["ws:a", "ws:a/person:me"]), heading("ws:b")];
  test("toggle folds and unfolds, keeping another grouping's folds", () => {
    expect(toggleFold(["person:u1"], "ws:a")).toEqual(["person:u1", "ws:a"]);
    expect(toggleFold(["person:u1", "ws:a"], "ws:a")).toEqual(["person:u1"]);
  });
  test("collapse all folds every heading drawn, keeping another grouping's folds; all folded when each heading on the page is", () => {
    expect(headingKeys(items)).toEqual(["ws:a", "ws:a/person:me", "ws:b"]);
    expect(foldAll(items, [])).toEqual(["ws:a", "ws:a/person:me", "ws:b"]);
    expect(foldAll(items, ["person:u1", "ws:b"])).toEqual(["person:u1", "ws:b", "ws:a", "ws:a/person:me"]);
    expect(isAllFolded(foldAll(items, []), items)).toBe(true);
    // Every section folded by hand: the group under ws:a is off the page, so it need not be folded too.
    expect(isAllFolded(["ws:a", "ws:b", "person:u1"], items)).toBe(true);
    expect(isAllFolded(["ws:a"], items)).toBe(false);
    expect(isAllFolded(["ws:a/person:me", "ws:b"], items)).toBe(false);
    expect(isAllFolded([], [])).toBe(false);
  });
});

describe("visibleItems", () => {
  const p = (id: string, under: string[]): NavItem => item(row(id), under);
  const items: NavItem[] = [
    heading("person:me"),
    heading("person:me/ws:a"), p("a1", ["person:me", "person:me/ws:a"]),
    { kind: "past", key: "person:me/ws:a/past", under: ["person:me", "person:me/ws:a"], rows: [row("a9", { status: "done" })] },
    heading("person:me/ws:b"), p("b1", ["person:me", "person:me/ws:b"]),
    heading("person:u2"),
    heading("person:u2/ws:a"), p("c1", ["person:u2", "person:u2/ws:a"]),
  ];
  const keys = (folded: string[]) => visibleItems(items, new Set(folded)).map((i) => i.key);

  test("nothing folded: every item, the same list", () => {
    expect(visibleItems(items, new Set())).toBe(items);
  });
  test("a folded group drops its rows and past fold, keeping its heading", () => {
    expect(keys(["person:me/ws:a"])).toEqual(["person:me", "person:me/ws:a", "person:me/ws:b", "b1", "person:u2", "person:u2/ws:a", "c1"]);
  });
  test("a folded section drops its groups' headings too; a fold under it changes nothing more", () => {
    expect(keys(["person:me"])).toEqual(["person:me", "person:u2", "person:u2/ws:a", "c1"]);
    expect(keys(["person:me", "person:me/ws:b", "ws:other"])).toEqual(["person:me", "person:u2", "person:u2/ws:a", "c1"]);
  });
  test("takes the list's own items", () => {
    const rows = [row("z1"), row("z2", { user_id: "u2", owner: "Ashot", mine: false })];
    const sections = buildSections(rows, { groupBy: "workspace_person", activeWorkspace: null, hidden: [], workspaceNames: NAMES });
    const list: SectionItem[] = sectionItems(sections, { headings: true, people: true });
    const shown = visibleItems(list, new Set(["ws:team:a/person:me"]));
    expect(list.map((i) => i.key)).toEqual(["ws:team:a", "ws:team:a/person:me", "z1", "ws:team:a/person:u2", "z2"]);
    expect(shown.map((i) => i.key)).toEqual(["ws:team:a", "ws:team:a/person:me", "ws:team:a/person:u2", "z2"]);
    expect(shown[1].kind === "heading" && shown[1].name).toBe("You");
  });
});

describe("folds of headings not drawn", () => {
  // Workspace, then person over two workspaces, Collapse all, then one workspace hidden by its chip: the section headings go.
  const rows = [row("a1"), row("a2", { user_id: "u2", owner: "Ashot", mine: false }), row("b1", { workspace: "team:b" })];
  const build = (hidden: string[], headings: boolean) =>
    sectionItems(buildSections(rows, { groupBy: "workspace_person", activeWorkspace: null, hidden, workspaceNames: NAMES }), { headings, people: true });
  const collapsed = foldAll(build([], true), []);
  const after = build(["team:b"], false);

  test("a folded section that is no longer drawn folds nothing: its person headings stay, as their one lines", () => {
    expect(collapsed).toContain("ws:team:a");
    expect(after.some((i) => i.key === "ws:team:a")).toBe(false);
    expect(visibleItems(after, new Set(collapsed)).map((i) => i.key)).toEqual(["ws:team:a/person:me", "ws:team:a/person:u2"]);
    expect(focusStops(after, { folded: new Set(collapsed), compact: true, itemsOf: () => [] }).map((s) => s.key))
      .toEqual(["head:ws:team:a/person:me", "head:ws:team:a/person:u2"]);
  });
  test("all folded counts only the headings drawn; Expand all then shows the rows", () => {
    expect(isAllFolded(collapsed, after)).toBe(true);
    // Only the section folded: it is not drawn, so nothing on the page is folded.
    expect(isAllFolded(["ws:team:a"], after)).toBe(false);
    expect(visibleItems(after, new Set(["ws:team:a"])).map((i) => i.key)).toEqual(["ws:team:a/person:me", "a1", "ws:team:a/person:u2", "a2"]);
    expect(foldAll(after, ["ws:team:a"])).toEqual(["ws:team:a", "ws:team:a/person:me", "ws:team:a/person:u2"]);
  });
  test("a row whose under names an undrawn folded key stays visible", () => {
    const items: NavItem[] = [item(row("x1"), ["ws:gone"])];
    expect(visibleItems(items, new Set(["ws:gone"])).map((i) => i.key)).toEqual(["x1"]);
    expect(focusStops(items, { folded: new Set(["ws:gone"]), compact: true, itemsOf: () => [] }).map((s) => s.key)).toEqual(["row:x1"]);
  });
});

describe("activeUnder", () => {
  const sec = (key: string, count?: number): SectionItem => ({ kind: "heading", key, level: key.includes("/") ? "group" : "section", mark: null, name: key, ...(count != null ? { count } : {}) });
  const r = (id: string, under: string[], over: Record<string, unknown> = {}): SectionItem => ({ kind: "row", key: id, row: row(id, over), under });
  const ashot = { user_id: "u-ashot", owner: "Ashot Petrosian", mine: false };
  const items: SectionItem[] = [
    sec("ws:a", 3),
    sec("ws:a/person:me"),
    r("m1", ["ws:a", "ws:a/person:me"], { items: [session("a", "needs_you", { mine: false })] }),
    r("m2", ["ws:a", "ws:a/person:me"], { status: "done" }),
    sec("ws:a/person:u-ashot"),
    r("a1", ["ws:a", "ws:a/person:u-ashot"], { ...ashot, items: [session("b", "working"), session("c", "dormant")] }),
    r("a2", ["ws:a", "ws:a/person:u-ashot"], ashot),
  ];
  test("a heading with no count gets its active rows'; one with a count is left alone", () => {
    expect([...activeUnder(items)]).toEqual([["ws:a/person:me", 1], ["ws:a/person:u-ashot", 2]]);
  });

});

describe("helpingOn", () => {
  const mine = { started_by_viewer: true };
  const teammate = (short_id: string, over: Record<string, unknown> = {}) => row(short_id, { user_id: "u-ashot", owner: "Ashot", mine: false, ...over });
  const rows: PriorityRow[] = [
    // Rank 2: an idle one and a working one.
    teammate("t2", { rank: 2, title: "Beta", items: [session("idle", "idle", mine), session("both", "working", mine)] }),
    // Rank 1: one asking (by the inbox's verdict), one closed, one not started by the viewer.
    teammate("t1", { rank: 1, title: "Alpha", items: [session("ask", "idle", mine), session("closed", "killed", mine), session("theirs", "working", { mine: false })] }),
    // Rank 1 too, a later title: sleeping.
    teammate("t3", { rank: 1, title: "Gamma", items: [session("sleep", "dormant", mine)] }),
    // Left out: a stashed one, the viewer's own, a past one, a hidden workspace's.
    teammate("st", { rank: 1, title: "Stash", items: [session("stashed", "working", mine)] }),
    row("own", { items: [session("own", "working", mine)] }),
    teammate("past", { status: "done", items: [session("past", "working", mine)] }),
    teammate("hid", { workspace: "team:hidden", items: [session("hid", "working", mine)] }),
  ];
  // conv-sleep's inbox draws a needs-you glyph it does not count for the viewer (it waits on someone else): its line sorts
  // idle, and so reads idle too (sessionRowStatus), after the working one.
  const live = (id: string): DrawnMark | undefined =>
    id === "conv-ask" ? { mark: "needs_you", asks: true, target: "conv-lead" }
    : id === "conv-sleep" ? { mark: "needs_you", asks: false, target: id }
    : id === "conv-stashed" ? { mark: "stashed", asks: false, target: id } : undefined;

  test("the viewer's live sessions on teammates' active priorities, by the mark drawn then rank then title", () => {
    const list = helpingOn(rows, ["team:hidden"], live);
    expect(list.map((x) => [x.session.short_id, x.row.short_id])).toEqual([
      ["ask", "t1"],
      ["both", "t2"],
      ["sleep", "t3"],
      ["idle", "t2"],
    ]);
    expect(list[0].session.state).toBe("needs_you");
    expect(list[2].session.state).toBe("idle");
    // The live overlay rides along: it opens where the answer is.
    expect(list[0].session.href).toBe("/conversation/conv-lead");
  });

  test("a session on two of the rows is listed once", () => {
    const twice = [teammate("a", { rank: 1, items: [session("dup", "working", mine)] }), teammate("b", { rank: 2, items: [session("dup", "working", mine)] })];
    expect(helpingOn(twice, [], () => undefined).map((x) => [x.session.short_id, x.row.short_id])).toEqual([["dup", "a"]]);
  });

  test("a finished session is not listed: one the inbox draws Done, or one whose own state is done", () => {
    const helped = (state: PrioritySessionState, drawn?: DrawnMark) =>
      helpingOn([teammate("f", { items: [session("fin", state, mine)] })], [], () => drawn).map((x) => x.session.short_id);
    expect(helped("working")).toEqual(["fin"]);
    expect(helped("working", { mark: "done", asks: false, target: "conv-fin" })).toEqual([]);
    expect(helped("working", { mark: "killed", asks: false, target: "conv-fin" })).toEqual([]);
    expect(helped("done")).toEqual([]);
  });

  test("nothing to help on: empty", () => {
    expect(helpingOn(rows.slice(3), ["team:hidden"], live)).toEqual([]);
    // Unstashed, it is listed.
    expect(helpingOn(rows.slice(3), ["team:hidden"], () => undefined).map((x) => x.session.short_id)).toEqual(["stashed"]);
    expect(helpingOn(rows, ["team:a", "team:hidden"], live)).toEqual([]);
  });
});

describe("words", () => {
  test("a helping item's title names its priority and session, ending with the word its mark says", () => {
    const r = row("p9", { title: "Ship it" });
    const s = { ...session("x", "working"), title: "Fix the bug", href: "/conversation/conv-x" };
    const title = (over: Record<string, unknown>) => helpingTitle({ row: r, session: { ...s, ...over } as any });
    expect(title({})).toBe("Ship it — Fix the bug — Working");
    expect(title({ session_state: "dormant", mark: "needs_you", state: "needs_you" })).toBe("Ship it — Fix the bug — Needs you");
    // A needs-you mark on a line that sorts idle (it asks no one the viewer answers for) reads idle.
    expect(title({ session_state: "dormant", mark: "needs_you", state: "idle" })).toBe("Ship it — Fix the bug — Idle");
    expect(title({ session_state: "dormant" })).toBe("Ship it — Fix the bug — Sleeping");
    expect(title({ session_state: "done", shipped: true })).toBe("Ship it — Fix the bug — Shipped");
  });
});

test("View options is off its default while one line per priority is on, completed is hidden, completed starts expanded, or recent completed starts folded", () => {
  const DEFAULT = { compact: false, showCompleted: true, completedOpen: false, recentOpen: true };
  expect([DEFAULT, { ...DEFAULT, compact: true }, { ...DEFAULT, showCompleted: false }, { ...DEFAULT, completedOpen: true }, { ...DEFAULT, recentOpen: false }].map(viewOffDefault)).toEqual([false, true, true, true, true]);
});
