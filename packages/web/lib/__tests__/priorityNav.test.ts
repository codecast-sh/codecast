// The /priorities keyboard focus as pure functions: the stops j/k walk, where
// focus lands after a push or a fold, the milestones a row draws, and what
// Enter, o and s do on a stop.
// Run: bun test lib/__tests__/priorityNav.test.ts
import { describe, expect, test } from "bun:test";
import { milestoneStartHref, type PriorityRow } from "../priorities";
import { buildModels, lastDays, type PriorityModel } from "../priorityList";
import { focusAction, focusStops, headingAncestors, listedMilestones, moveFocus, resolveFocus, timelineMilestones, timelineStops, type FocusStop, type NavItem } from "../priorityNav";
import { milestoneSections } from "../../../mobile/lib/prioritiesList";

const NOW = Date.now();
const HOUR = 3_600_000;
const step = (key: string, over: Record<string, unknown> = {}) => ({ key, title: `Step ${key}`, tier: "critical" as const, tier_set_by: "pass" as const, refs: [], done: false, ...over });
const session = (id: string, state: string, over: Record<string, unknown> = {}) => ({ short_id: id, conversation_id: `conv-${id}`, title: `Session ${id}`, state, mine: true, workflow: false, why: ["mapped" as const], last_active_at: NOW - HOUR, ...over });
const link = (key: string, sessions: unknown[] = []) => ({ key, sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false });

function row(short_id: string, over: Record<string, unknown> = {}): PriorityRow {
  return {
    _id: `id-${short_id}`, short_id, title: `Title ${short_id}`, summary: "", status: "active", rank: 1, person_pos: null, ai_rank: null, rank_source: "ai",
    status_set_by: "pass", serves: null, steps: [], counts: { critical_done: 0, critical_total: 0 }, workspace: "team:a", user_id: "me", owner: "Jason",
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
const MILESTONES: Record<string, string[]> = { p1: ["s1", "s2"], p3: ["s1"], p9: ["s1"] };
const stops = (folded: string[] = [], compact = false, openPast: string[] = []) =>
  focusStops(ITEMS, { folded: new Set(folded), compact, milestonesOf: (r) => MILESTONES[r.short_id] ?? [], openPast: new Set(openPast) });
const keys = (list: FocusStop[]) => list.map((s) => s.key);

describe("focusStops", () => {
  test("rows in page order, each followed by its milestones; headings and past folds are not stops while open", () => {
    expect(keys(stops())).toEqual(["row:p1", "ms:p1/s1", "ms:p1/s2", "row:p2", "row:p3", "ms:p3/s1", "row:p4"]);
    const ms = stops()[1];
    expect(ms).toEqual({ key: "ms:p1/s1", kind: "milestone", short_id: "p1", step_key: "s1", under: ["ws:a", "ws:a/person:me"] });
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
    expect(keys(stops(["ws:a/person:me"]))).toEqual(["head:ws:a/person:me", "row:p3", "ms:p3/s1", "row:p4"]);
    expect(stops(["ws:a/person:me"])[0].under).toEqual(["ws:a"]);
  });

  test("an open past fold's rows are stops in its place, with their milestones unless Compact", () => {
    const past = "past:ws:a/person:me";
    expect(keys(stops([], false, [past]))).toEqual(["row:p1", "ms:p1/s1", "ms:p1/s2", "row:p2", "row:p9", "ms:p9/s1", "row:p10", "row:p3", "ms:p3/s1", "row:p4"]);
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
    expect(moveFocus(s, "row:p1", 1)).toBe("ms:p1/s1");
    expect(moveFocus(s, "ms:p1/s1", -1)).toBe("row:p1");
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
    expect(resolveFocus("row:p4", prev, prev.filter((s) => s.key !== "row:p4"))).toBe("ms:p3/s1");
  });
  test("a push removes the focused milestone: its row", () => {
    const next = prev.filter((s) => s.key !== "ms:p1/s2");
    expect(resolveFocus("ms:p1/s2", prev, next)).toBe("row:p1");
  });
  test("a fold of its group: the folded heading, the outermost one folded", () => {
    expect(resolveFocus("ms:p1/s2", prev, stops(["ws:a/person:me"]))).toBe("head:ws:a/person:me");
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

describe("listedMilestones", () => {
  const r = row("p7", {
    steps: [
      step("s1", { done: true }),
      step("s2"),
      step("s3", { done: true }),
      step("p1", { tier: "polish" }),
      step("p2", { tier: "polish", done: true }),
      step("s4"),
      step("p3", { tier: "polish" }),
    ],
    links: [link("s1"), link("s2"), link("s3", [session("a", "needs_you", { mine: false })]), link("p1", [session("b", "needs_you", { mine: false })]), link("p2"), link("s4"), link("p3")],
  });
  const keys = (show?: { done: boolean; polish: boolean }, focus?: string) => listedMilestones(model(r), show, focus).map((m) => m.key);
  test("open critical ones and any that read Needs you, in the row's order", () => {
    expect(keys()).toEqual(["s2", "s3", "p1", "s4"]);
  });
  test("the same list the phone draws open", () => {
    const m = model(r);
    expect(listedMilestones(m).map((x) => x.key)).toEqual(milestoneSections(m).open.map((x) => x.key));
  });
  test("Polish shown adds the polish ones after, open then done; Done shown adds the done critical ones last", () => {
    expect(keys({ done: false, polish: true })).toEqual(["s2", "s3", "p1", "s4", "p3", "p2"]);
    expect(keys({ done: true, polish: false })).toEqual(["s2", "s3", "p1", "s4", "s1"]);
    expect(keys({ done: true, polish: true })).toEqual(["s2", "s3", "p1", "s4", "p3", "p2", "s1"]);
  });
  test("a milestone a link focuses shows with nothing else turned on", () => {
    expect(keys(undefined, "s1")).toEqual(["s2", "s3", "p1", "s4", "s1"]);
    expect(keys(undefined, "p2")).toEqual(["s2", "s3", "p1", "s4", "p2"]);
  });
});

describe("focusAction", () => {
  const task = () => undefined;
  const r = row("p5", {
    steps: [step("s1"), step("s2"), step("s3", { done: true }), step("s4")],
    links: [link("s1", [session("w", "dormant")]), link("s2"), link("s3"), link("s4", [session("k", "killed")])],
  });
  const m = model(r);
  const ms = (step_key: string): FocusStop => ({ key: `ms:p5/${step_key}`, kind: "milestone", short_id: "p5", step_key, under: [] });
  const rowStop: FocusStop = { key: "row:p5", kind: "row", short_id: "p5", under: [] };
  const head: FocusStop = { key: "head:ws:a", kind: "heading", heading: "ws:a", under: [] };

  test("Enter: a priority opens its page; a folded heading unfolds", () => {
    expect(focusAction("open", rowStop, m, task)).toEqual({ open: "/priorities/p5" });
    expect(focusAction("open", head, undefined, task)).toEqual({ unfold: "ws:a" });
  });
  test("Enter on a milestone: its live session resumes, else it opens in place", () => {
    expect(focusAction("open", ms("s1"), m, task)).toEqual({ resume: "/conversation/conv-w" });
    expect(focusAction("open", ms("s2"), m, task)).toEqual({ expand: "ms:p5/s2" });
    // Only a closed session: nothing to resume.
    expect(focusAction("open", ms("s4"), m, task)).toEqual({ expand: "ms:p5/s4" });
  });
  test("o: a milestone's live session, else nothing", () => {
    expect(focusAction("resume", ms("s1"), m, task)).toEqual({ resume: "/conversation/conv-w" });
    expect(focusAction("resume", ms("s2"), m, task)).toBeNull();
    expect(focusAction("resume", rowStop, m, task)).toBeNull();
    expect(focusAction("resume", head, undefined, task)).toBeNull();
  });
  test("s: Start on an open milestone of an active priority", () => {
    expect(focusAction("start", ms("s2"), m, task)).toEqual({ start: milestoneStartHref(r, m.milestones[1], task) });
    // Someone already on it: still a Start.
    expect(focusAction("start", ms("s1"), m, task)).toHaveProperty("start");
    expect(focusAction("start", ms("s3"), m, task)).toBeNull();
    expect(focusAction("start", rowStop, m, task)).toBeNull();
    expect(focusAction("start", head, undefined, task)).toBeNull();
    const past = model({ ...r, status: "set_aside" });
    expect(focusAction("start", ms("s2"), past, task)).toBeNull();
  });
  test("a milestone the model no longer has: nothing", () => {
    expect(focusAction("open", ms("gone"), m, task)).toBeNull();
  });
});

describe("the Completed timeline's stops", () => {
  const done = row("pri-9", { steps: [step("s1", { done: true }), step("p1", { tier: "polish", done: true }), step("p2", { tier: "polish" })] });
  const [m] = buildModels([done], undefined, () => undefined, lastDays(10, NOW));
  const NONE = new Set<string>();

  test("an entry draws its polish (open ones first) unless folded, and its critical ones only once opened", () => {
    expect(timelineMilestones(m, { criticalOpen: NONE, polishClosed: NONE })).toEqual(["p2", "p1"]);
    expect(timelineMilestones(m, { criticalOpen: new Set(["pri-9"]), polishClosed: NONE })).toEqual(["s1", "p2", "p1"]);
    expect(timelineMilestones(m, { criticalOpen: NONE, polishClosed: new Set(["pri-9"]) })).toEqual([]);
  });

  test("each entry, then what it draws; Compact keeps the entries alone; they follow the sections' stops", () => {
    const of = () => ["p2"];
    expect(timelineStops([done], { compact: false, milestonesOf: of }).map((s) => s.key)).toEqual(["row:pri-9", "ms:pri-9/p2"]);
    expect(timelineStops([done], { compact: true, milestonesOf: of }).map((s) => s.key)).toEqual(["row:pri-9"]);
    const stops = [...focusStops([{ kind: "row", key: "pri-1", row: row("pri-1"), under: [] }], { folded: NONE, compact: true, milestonesOf: () => [] }), ...timelineStops([done], { compact: true, milestonesOf: of })];
    expect(moveFocus(stops, "row:pri-1", 1)).toBe("row:pri-9");
    expect(focusAction("open", stops[1], m, () => undefined)).toEqual({ open: "/priorities/pri-9" });
  });
});
