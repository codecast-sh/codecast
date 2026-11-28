// /priorities at a glance as pure functions: folding headings and what a
// folded heading says, milestone counts by state, and the helping-on list.
// Run: bun test lib/__tests__/priorityGlance.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityRow } from "../priorities";
import type { DrawnMark } from "../../store/inboxMark";
import { buildModels, lastDays } from "../priorityList";
import { foldAll, foldSummary, headingKeys, helpingOn, isAllFolded, stateCounts, toggleFold } from "../priorityGlance";
import type { NavItem } from "../priorityNav";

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
  test("collapse all folds every heading drawn; all folded only when each is", () => {
    expect(headingKeys(items)).toEqual(["ws:a", "ws:a/person:me", "ws:b"]);
    expect(foldAll(items)).toEqual(["ws:a", "ws:a/person:me", "ws:b"]);
    expect(isAllFolded(foldAll(items), items)).toBe(true);
    expect(isAllFolded(["ws:a", "ws:b", "person:u1"], items)).toBe(false);
    expect(isAllFolded([], [])).toBe(false);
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
    // Left out: the viewer's own, a past one, a hidden workspace's.
    row("own", { steps: [step("s1")], links: [link("s1", [session("own", "working", mine)])] }),
    teammate("past", { status: "done", steps: [step("s1")], links: [link("s1", [session("past", "working", mine)])] }),
    teammate("hid", { workspace: "team:hidden", steps: [step("s1")], links: [link("s1", [session("hid", "working", mine)])] }),
  ];
  const live = (id: string): DrawnMark | undefined => (id === "conv-ask" ? { mark: "needs_you", asks: true, target: "conv-lead" } : undefined);

  test("the viewer's live sessions on teammates' active priorities, by state then rank then title, each once", () => {
    const list = helpingOn(rows, ["team:hidden"], live);
    expect(list.map((x) => [x.session.short_id, x.row.short_id, x.step.key])).toEqual([
      ["ask", "t1", "s1"],
      ["both", "t2", "s1"],
      ["sleep", "t3", "s1"],
      ["idle", "t2", "s1"],
    ]);
    // The live overlay rides along: it opens where the answer is.
    expect(list[0].session.href).toBe("/conversation/conv-lead");
  });

  test("nothing to help on: empty", () => {
    expect(helpingOn(rows.slice(3), ["team:hidden"], live)).toEqual([]);
    expect(helpingOn(rows, ["team:a", "team:hidden"], live)).toEqual([]);
  });
});
