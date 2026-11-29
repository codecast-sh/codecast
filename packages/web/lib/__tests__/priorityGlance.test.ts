// /priorities at a glance as pure functions: folding headings and what a
// folded heading says, milestone counts by state, and the helping-on list.
// Run: bun test lib/__tests__/priorityGlance.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityRow } from "../priorities";
import type { DrawnMark } from "../../store/inboxMark";
import { buildModels, lastDays } from "../priorityList";
import { activeUnder, countsByPerson, foldAll, foldSummaries, foldSummary, headingKeys, helpingOn, helpingTitle, isAllFolded, stateCountLabel, stateCounts, toggleFold, visibleItems } from "../priorityGlance";
import { buildSections, sectionItems, type SectionItem } from "../prioritySections";
import { focusStops, type NavItem } from "../priorityNav";

const NOW = Date.now();
const HOUR = 3_600_000;
const step = (key: string, over: Record<string, unknown> = {}) => ({ key, title: `Step ${key}`, tier: "critical" as const, tier_set_by: "pass" as const, refs: [], done: false, ...over });
const session = (id: string, state: string, over: Record<string, unknown> = {}) => ({ short_id: id, conversation_id: `conv-${id}`, title: `Session ${id}`, state, mine: true, workflow: false, why: ["mapped" as const], last_active_at: NOW - HOUR, ...over });
const link = (key: string, sessions: unknown[] = []) => ({ key, sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false });

function row(short_id: string, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: "", status: "active", rank: 1, person_pos: null, ai_rank: null, rank_source: "ai",
    status_set_by: "pass", serves: null, steps: [], counts: { critical_done: 0, critical_total: 0 }, workspace: "team:a", user_id: "me", owner: "Jason Benn",
    owner_image: null, mine: true, first_seen_at: 0, last_active_at: 0, done_at: null, session_count: 0, session_count_more: false, sessions: [],
    correction_pending: false, ...over,
  } as PriorityRow;
}

const heading = (key: string, level: "section" | "group" = key.includes("/") ? "group" : "section"): NavItem => ({ kind: "heading", key, level });
const item = (r: PriorityRow, under: string[]): NavItem => ({ kind: "row", key: r.short_id, row: r, under });
const NAMES: Record<string, string> = { "team:a": "Codecast", "team:b": "Union" };
const workspaceName = (k: string) => NAMES[k] ?? k;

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
    expect(focusStops(after, { folded: new Set(collapsed), compact: true, milestonesOf: () => [] }).map((s) => s.key))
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
    expect(focusStops(items, { folded: new Set(["ws:gone"]), compact: true, milestonesOf: () => [] }).map((s) => s.key)).toEqual(["row:x1"]);
  });
});

describe("foldSummary", () => {
  const people = [
    row("a1", { user_id: "u-ashot", owner: "Ashot Petrosian", mine: false }),
    row("m1"), row("m2"),
    row("a2", { user_id: "u-ashot", owner: "Ashot Petrosian", mine: false }),
    row("s1", { user_id: "u-samvit", owner: "Samvit", mine: false }),
    row("d1", { user_id: "u-d", owner: "Dmitri S", mine: false }),
    row("e1", { user_id: "u-e", owner: "Eve", mine: false }),
    row("f1", { user_id: "u-f", owner: "Frank", mine: false }),
    row("m3", { status: "done" }),
  ];
  const items: NavItem[] = [heading("ws:a"), ...people.map((r) => item(r, ["ws:a"])), heading("ws:b"), item(row("x1", { workspace: "team:b" }), ["ws:b"])];

  test("a workspace section: people with active counts, the viewer first, four names then +n", () => {
    expect(foldSummary({ key: "ws:a", level: "section" }, items, { workspaceName })).toBe("You 2 · Ashot 2 · Samvit 1 · Dmitri 1 · +2");
    expect(foldSummary({ key: "ws:b", level: "section" }, items, { workspaceName })).toBe("You 1");
  });

  test("a person section: workspaces with counts", () => {
    const byPerson: NavItem[] = [
      heading("person:me"),
      heading("person:me/ws:team:a"),
      ...["p1", "p2", "p3"].map((id) => item(row(id), ["person:me", "person:me/ws:team:a"])),
      heading("person:me/ws:team:b"),
      item(row("p4", { workspace: "team:b" }), ["person:me", "person:me/ws:team:b"]),
    ];
    expect(foldSummary({ key: "person:me", level: "section" }, byPerson, { workspaceName })).toBe("Codecast 3 · Union 1");
  });

  test("a group: its first two active titles with ranks, then +n", () => {
    const group: NavItem[] = [
      heading("ws:a/person:me"),
      item(row("g1", { rank: 1, title: "Ship it" }), ["ws:a", "ws:a/person:me"]),
      item(row("g2", { rank: 2, title: "Fix it" }), ["ws:a", "ws:a/person:me"]),
      item(row("g3", { rank: 3, title: "Test it" }), ["ws:a", "ws:a/person:me"]),
      item(row("g4", { rank: null, title: "Gone", status: "set_aside" }), ["ws:a", "ws:a/person:me"]),
    ];
    expect(foldSummary({ key: "ws:a/person:me", level: "group" }, group, { workspaceName })).toBe("#1 Ship it · #2 Fix it · +1");
    expect(foldSummary({ key: "ws:a/person:me", level: "group" }, group.slice(0, 2), { workspaceName })).toBe("#1 Ship it");
  });
});

describe("stateCounts", () => {
  test("active priorities' milestones by state; a done one that asks counts, past priorities do not", () => {
    const active = row("c1", {
      steps: [step("s1"), step("s2"), step("s3", { done: true }), step("s4"), step("s5"), step("s6", { done: true })],
      links: [
        link("s1", [session("a", "needs_you", { mine: false })]),
        link("s2", [session("b", "working")]),
        link("s3", [session("c", "needs_you", { mine: false })]),
        link("s4", [session("d", "dormant")]),
        link("s5", [session("e", "idle")]),
        link("s6", [session("f", "working")]),
      ],
    });
    const past = row("c2", { status: "set_aside", steps: [step("s1")], links: [link("s1", [session("g", "working")])] });
    const models = buildModels([active, past], undefined, () => undefined, lastDays(10, NOW));
    expect(stateCounts(models)).toEqual({ needs_you: 2, working: 1, dormant: 1 });
    expect(stateCounts([])).toEqual({ needs_you: 0, working: 0, dormant: 0 });
  });
});

describe("heading counts", () => {
  const sec = (key: string, count?: number): SectionItem => ({ kind: "heading", key, level: key.includes("/") ? "group" : "section", mark: null, name: key, ...(count != null ? { count } : {}) });
  const r = (id: string, under: string[], over: Record<string, unknown> = {}): SectionItem => ({ kind: "row", key: id, row: row(id, over), under });
  const ashot = { user_id: "u-ashot", owner: "Ashot Petrosian", mine: false };
  const items: SectionItem[] = [
    sec("ws:a", 3),
    sec("ws:a/person:me"),
    r("m1", ["ws:a", "ws:a/person:me"], { steps: [step("s1")], links: [link("s1", [session("a", "needs_you", { mine: false })])] }),
    r("m2", ["ws:a", "ws:a/person:me"], { status: "done" }),
    sec("ws:a/person:u-ashot"),
    r("a1", ["ws:a", "ws:a/person:u-ashot"], { ...ashot, steps: [step("s1"), step("s2")], links: [link("s1", [session("b", "working")]), link("s2", [session("c", "dormant")])] }),
    r("a2", ["ws:a", "ws:a/person:u-ashot"], ashot),
  ];
  const models = new Map(buildModels(items.flatMap((i) => (i.kind === "row" ? [i.row] : [])), undefined, () => undefined, lastDays(10, NOW)).map((m) => [m.row.short_id, m]));

  test("a heading with no count gets its active rows'; one with a count is left alone", () => {
    expect([...activeUnder(items)]).toEqual([["ws:a/person:me", 1], ["ws:a/person:u-ashot", 2]]);
  });

  test("each person heading: whose (you, else a first name), the uid, and their milestones by state", () => {
    const counts = countsByPerson(items, models);
    expect(counts.has("ws:a")).toBe(false);
    expect(counts.get("ws:a/person:me")).toEqual({ uid: "me", who: "you", counts: { needs_you: 1, working: 0, dormant: 0 } });
    expect(counts.get("ws:a/person:u-ashot")).toEqual({ uid: "u-ashot", who: "Ashot", counts: { needs_you: 0, working: 1, dormant: 1 } });
  });

  test("a summary for each folded heading alone", () => {
    expect([...foldSummaries(items, new Set(["ws:a/person:u-ashot", "person:gone"]), { workspaceName })]).toEqual([["ws:a/person:u-ashot", "#1 Title a1 · #1 Title a2"]]);
  });
});

describe("helpingOn", () => {
  const mine = { started_by_viewer: true };
  const teammate = (short_id: string, over: Record<string, unknown> = {}) => row(short_id, { user_id: "u-ashot", owner: "Ashot", mine: false, ...over });
  const rows: PriorityRow[] = [
    // Rank 2: an idle one and a working one, the working one also on a second milestone.
    teammate("t2", {
      rank: 2, title: "Beta",
      steps: [step("s1"), step("s2"), step("s3", { dropped: true })],
      links: [link("s1", [session("idle", "idle", mine), session("both", "working", mine)]), link("s2", [session("both", "working", mine)]), link("s3", [session("dropped", "working", mine)])],
    }),
    // Rank 1, via mapped_links (past the list's budget): one asking (by the inbox's verdict), one closed, one not started by the viewer.
    teammate("t1", {
      rank: 1, title: "Alpha",
      steps: [step("s1")],
      mapped_links: [link("s1", [session("ask", "idle", mine), session("closed", "killed", mine), session("theirs", "working", { mine: false })])],
    }),
    // Rank 1 too, a later title: sleeping.
    teammate("t3", { rank: 1, title: "Gamma", steps: [step("s1")], links: [link("s1", [session("sleep", "dormant", mine)])] }),
    // Left out: a stashed one, the viewer's own, a past one, a hidden workspace's.
    teammate("st", { rank: 1, title: "Stash", steps: [step("s1")], links: [link("s1", [session("stashed", "working", mine)])] }),
    row("own", { steps: [step("s1")], links: [link("s1", [session("own", "working", mine)])] }),
    teammate("past", { status: "done", steps: [step("s1")], links: [link("s1", [session("past", "working", mine)])] }),
    teammate("hid", { workspace: "team:hidden", steps: [step("s1")], links: [link("s1", [session("hid", "working", mine)])] }),
  ];
  // conv-sleep's inbox draws a needs-you glyph it does not count for the viewer (it waits on someone else): its state reads
  // sleeping, but its line draws the needs-you mark, so it sorts with the asks.
  const live = (id: string): DrawnMark | undefined =>
    id === "conv-ask" ? { mark: "needs_you", asks: true, target: "conv-lead" }
    : id === "conv-sleep" ? { mark: "needs_you", asks: false, target: id }
    : id === "conv-stashed" ? { mark: "stashed", asks: false, target: id } : undefined;

  test("the viewer's live sessions on teammates' active priorities, by the mark drawn then rank then title, each once", () => {
    const list = helpingOn(rows, ["team:hidden"], live);
    expect(list.map((x) => [x.session.short_id, x.row.short_id, x.step.key])).toEqual([
      ["ask", "t1", "s1"],
      ["sleep", "t3", "s1"],
      ["both", "t2", "s1"],
      ["idle", "t2", "s1"],
    ]);
    expect(list[1].session.state).toBe("dormant");
    // The live overlay rides along: it opens where the answer is.
    expect(list[0].session.href).toBe("/conversation/conv-lead");
  });

  test("a finished session is not listed: one the inbox draws Done, or one whose own state is done", () => {
    const helped = (state: string, drawn?: DrawnMark) =>
      helpingOn([teammate("f", { steps: [step("s1")], links: [link("s1", [session("fin", state, mine)])] })], [], () => drawn).map((x) => x.session.short_id);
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
  test("a count says what it counts, for the viewer or a teammate", () => {
    expect(stateCountLabel("needs_you", 2, "you")).toBe("2 need you");
    expect(stateCountLabel("needs_you", 1, "you")).toBe("1 needs you");
    expect(stateCountLabel("needs_you", 2, "Ashot")).toBe("2 need Ashot");
    expect(stateCountLabel("working", 3, "Ashot")).toBe("3 working");
    expect(stateCountLabel("dormant", 1, "you")).toBe("1 sleeping");
  });
  test("a helping item's title names its priority, milestone and session, ending with the word its mark says", () => {
    const r = row("p9", { title: "Ship it" });
    const s = { ...session("x", "working"), title: "Fix the bug", target: "conv-x", href: "/conversation/conv-x" };
    const title = (over: Record<string, unknown>) => helpingTitle({ row: r, step: step("s1", { title: "Land" }) as any, session: { ...s, ...over } as any });
    expect(title({})).toBe("Ship it — Land — Fix the bug — Working");
    expect(title({ state: "dormant", mark: "needs_you" })).toBe("Ship it — Land — Fix the bug — Needs you");
    expect(title({ state: "dormant" })).toBe("Ship it — Land — Fix the bug — Sleeping");
  });
});
