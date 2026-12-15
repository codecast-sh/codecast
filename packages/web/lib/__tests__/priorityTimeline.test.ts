// The Completed timeline under /priorities as pure functions: what counts as
// completed, when it completed, the local days and their labels, the
// header's counts, how the filters reach it, and the ranks of what stays
// open (renumbered with no gaps, a move still landing where the person put it).
// Run: bun test lib/__tests__/priorityTimeline.test.ts
import { describe, expect, test } from "bun:test";
import { effectivePriorityOrder, type PriorityItem, type PriorityItemState } from "@codecast/shared/contracts/priorities";
import { ownerGroups, paintMove, storedMove, withLiveRanks, type PriorityRow } from "../priorities";
import { DEFAULT_FILTERS, completedRows, facetCounts, isCompleted, isOpen, parseFilterParams, statusOf, storedFilters, type KindsOf, type PriorityFilters } from "../priorityFilters";
import { completedAt, completedTimeline, dayKeyIn, dayLabel, durationLabel, itemsTimeline, startsOpen, weekLabel, weekNumber } from "../priorityTimeline";
import { withLiveTasks } from "../priorityLive";
import { buildSections } from "../prioritySections";

const ME = "u-me";
const TZ = "America/Los_Angeles";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Fri Nov 28 2026, 3 PM in Los Angeles (23:00 UTC). */
const NOW = Date.UTC(2026, 10, 28, 23);

let seq = 0;
function row(over: Partial<PriorityRow> & { user_id?: string }): PriorityRow {
  const short_id = over.short_id ?? `pri-${++seq}`;
  const user_id = over.user_id ?? ME;
  return {
    _id: `id-${short_id}`, short_id, title: short_id, summary: "", status: "active", rank: null, person_pos: null, ai_rank: null,
    rank_source: "ai", status_set_by: "pass", serves: null, steps: [], items: [], counts: { critical_done: 0, critical_total: 0, finished: 0, in_flight: 0 },
    workspace: "team:codecast", owner: user_id === ME ? "Jason" : user_id, owner_image: null, mine: user_id === ME, first_seen_at: 0, last_active_at: 0,
    done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over, user_id,
  };
}
/** Its critical path: `done` of `total` critical tasks. */
const path = (done: number, total: number) => ({ counts: { critical_done: done, critical_total: total, finished: done, in_flight: total - done } });
const f = (over: Partial<PriorityFilters> = {}): PriorityFilters => ({ ...DEFAULT_FILTERS, ...over });
const ids = (rows: readonly { short_id: string }[]) => rows.map((r) => r.short_id);
const entryIds = (t: ReturnType<typeof completedTimeline>) => t.weeks.flatMap((w) => w.entries.map((e) => e.row.short_id));

test("a priority the person hid from the timeline (archived) is left out; a closed one stays, abandoned", () => {
  const t = completedTimeline([
    row({ short_id: "kept", status: "done", done_at: NOW - HOUR }),
    row({ short_id: "closed", status: "done", done_at: NOW - 2 * HOUR, abandoned: true }),
    row({ short_id: "hidden", status: "done", done_at: NOW - 3 * HOUR, archived: true }),
  ], f(), [], undefined, NOW, TZ);
  expect(entryIds(t)).toEqual(["kept", "closed"]);
  expect(t.count).toBe(2);
});

describe("isCompleted", () => {
  test("done, and nothing else: set aside, quiet and merged never", () => {
    expect(isCompleted(row({ status: "done" }))).toBe(true);
    expect(isCompleted(row({}))).toBe(false);
    expect(isCompleted(row({ status: "set_aside", ...path(1, 1) }))).toBe(false);
    expect(isCompleted(row({ status: "quiet", ...path(1, 1) }))).toBe(false);
    expect(isCompleted(row({ status: "merged", ...path(1, 1) }))).toBe(false);
  });

  test("the status is the server's to settle: an active row whose critical tasks are all done stays open until it says done", () => {
    expect(isCompleted(row(path(2, 2)))).toBe(false);
    expect(isOpen(row(path(2, 2)))).toBe(true);
    expect(isCompleted(row({ status: "done", ...path(0, 2) }))).toBe(true);
  });

  test("a task closed in the store completes it on the same paint (lib/priorityLive), and reopening one opens it", () => {
    const item: PriorityItem = { kind: "task", id: "t1", short_id: "ct-1", title: "Last one", status: "in_progress", priority: "high", critical: true, state: "idle", last_active_at: 0, by: "pass" };
    const r = row({ items: [item], ...path(0, 1) });
    const closed = withLiveTasks(r, { t1: { short_id: "ct-1", title: "Last one", status: "done", priority: "high", closed_at: NOW } } as any);
    expect(isCompleted(closed)).toBe(true);
    expect(completedAt(closed)).toBe(NOW);
    const reopened = withLiveTasks({ ...closed }, { t1: { short_id: "ct-1", title: "Last one", status: "in_progress", priority: "high" } } as any);
    expect(isOpen(reopened)).toBe(true);
  });

  test("each row answers to one status option", () => {
    expect([row({}), row({ status: "done" }), row(path(1, 1)), row({ status: "quiet" }), row({ status: "set_aside" }), row({ status: "merged" })].map(statusOf))
      .toEqual(["active", "completed", "active", "quiet", "set_aside", null]);
  });
});

describe("when it completed", () => {
  test("its done_at (its last critical task's close); else its last activity", () => {
    expect(completedAt(row({ status: "done", done_at: 500, last_active_at: 900 }))).toBe(500);
    expect(completedAt(row({ status: "done", done_at: null, last_active_at: 42 }))).toBe(42);
  });
});

describe("local days", () => {
  test("a day key is the viewer's zone's day, not UTC's", () => {
    // 23:00 UTC on Nov 28 is 3 PM that day in Los Angeles; 07:00 UTC on Nov 29 is still Nov 28 there.
    expect(dayKeyIn(NOW, TZ)).toBe("2026-11-28");
    expect(dayKeyIn(Date.UTC(2026, 10, 29, 7), TZ)).toBe("2026-11-28");
    expect(dayKeyIn(Date.UTC(2026, 10, 29, 7), "UTC")).toBe("2026-11-29");
  });

  test("labels: Today with its date, Yesterday, then the date; another year names it", () => {
    expect(dayLabel("2026-11-28", "2026-11-28")).toBe("Today · Sat Nov 28");
    expect(dayLabel("2026-11-27", "2026-11-28")).toBe("Yesterday");
    expect(dayLabel("2026-11-25", "2026-11-28")).toBe("Wed Nov 25");
    expect(dayLabel("2025-12-30", "2026-01-02")).toBe("Tue Dec 30, 2025");
    // Across a month and a year boundary, Yesterday still reads.
    expect(dayLabel("2025-12-31", "2026-01-01")).toBe("Yesterday");
  });

  test("week headings: the calendar's week number (week 1 holds Jan 1, weeks start Sunday), its dates, another year's named", () => {
    expect([weekNumber("2026-12-06"), weekNumber("2026-11-29"), weekNumber("2023-01-01"), weekNumber("2023-12-24")]).toEqual([50, 49, 1, 52]);
    // A week spanning New Year is the new year's W1, and the next is W2.
    expect([weekNumber("2025-12-28"), weekNumber("2026-01-04"), weekNumber("2026-12-27"), weekNumber("2027-01-03")]).toEqual([1, 2, 1, 2]);
    expect(weekLabel("2025-12-28", "2026-01-02")).toBe("W1: Dec 28 – Jan 3");
    expect(weekLabel("2026-12-06", "2026-12-12")).toBe("W50: Dec 6 – 12");
    expect(weekLabel("2026-11-29", "2026-12-12")).toBe("W49: Nov 29 – Dec 5");
    expect(weekLabel("2025-12-07", "2026-01-02")).toBe("W50, 2025: Dec 7 – 13");
  });

  test("words for the meta line", () => {
    expect([durationLabel(0), durationLabel(1), durationLabel(6)]).toEqual(["<1 day", "1 day", "6 days"]);
  });
});

test("an entry starts open when it completed in the last week (Expand recently completed) unless it was closed, or Expand completed is on", () => {
  const now = Date.UTC(2026, 11, 14);
  const day = 86_400_000;
  const done = row({ status: "done" });
  const closed = row({ status: "done", abandoned: true });
  const entries = [
    { at: now - day, row: done }, { at: now - 6 * day, row: done }, { at: now - 7 * day, row: done }, { at: now - 30 * day, row: done },
    { at: now - day, row: closed },
  ];
  const opens = (view: { completedOpen: boolean; recentOpen: boolean }) => entries.map((e) => startsOpen(e, now, view));
  expect(opens({ completedOpen: false, recentOpen: true })).toEqual([true, true, false, false, false]);
  expect(opens({ completedOpen: false, recentOpen: false })).toEqual([false, false, false, false, false]);
  expect(opens({ completedOpen: true, recentOpen: false })).toEqual([true, true, true, true, true]);
});

// Sat Nov 28 2026 is the day NOW falls on in Los Angeles.
const planItem: PriorityItem = { kind: "plan", id: "p1", short_id: "pl-1", title: "Old plan", status: "done", done: 3, total: 3, state: "done", last_active_at: 0, by: "pass" };
const ROWS: PriorityRow[] = [
  row({ short_id: "today-late", title: "See deploy status everywhere", status: "done", done_at: NOW - HOUR, first_seen_at: NOW - 6 * DAY - 2 * HOUR, ...path(2, 2) }),
  row({ short_id: "today-early", title: "Standard icons", status: "done", done_at: NOW - 5 * HOUR, first_seen_at: NOW - 4 * DAY, ...path(1, 1) }),
  // Marked done by the person with a critical task still open.
  row({ short_id: "yesterday", status: "done", status_set_by: "person", done_at: NOW - DAY, first_seen_at: NOW - 10 * DAY, ...path(1, 2) }),
  row({ short_id: "wed", user_id: "zoe", workspace: "team:union", status: "done", first_seen_at: NOW - 12 * DAY, done_at: NOW - 3 * DAY - 2 * HOUR, ...path(1, 1) }),
  row({ short_id: "last-month", status: "done", done_at: Date.UTC(2026, 9, 20, 20), items: [planItem] }),
  row({ short_id: "open", ...path(1, 2) }),
  row({ short_id: "aside", status: "set_aside", ...path(1, 1) }),
  row({ short_id: "quiet", status: "quiet", ...path(1, 1) }),
  row({ short_id: "settling", ...path(1, 1) }),
  row({ short_id: "merged", status: "merged", done_at: NOW, ...path(1, 1) }),
];

describe("completedTimeline", () => {
  const t = completedTimeline(ROWS, f(), [], undefined, NOW, TZ);

  test("holds every done priority, newest first; open, set aside, quiet, not yet settled and merged ones never", () => {
    expect(entryIds(t)).toEqual(["today-late", "today-early", "yesterday", "wed", "last-month"]);
    expect(t.count).toBe(5);
  });

  test("grouped by local week, Sunday to Saturday, each labelled with its week of the year", () => {
    expect(t.weeks.map((w) => [w.key, w.label, w.entries.length])).toEqual([
      ["2026-11-22", "W48: Nov 22 – 28", 4],
      ["2026-10-18", "W43: Oct 18 – 24", 1],
    ]);
  });

  test("each entry: when, and how many days from first seen", () => {
    const e = t.weeks[0].entries[0];
    expect([e.at, e.days]).toEqual([NOW - HOUR, 6]);
  });

  test("the last seven days' bars, today last", () => {
    expect(t.last7).toEqual([0, 0, 0, 1, 0, 1, 2]);
  });

  test("nothing completed: empty", () => {
    const none = completedTimeline([row({})], f(), [], undefined, NOW, TZ);
    expect([none.weeks, none.count, none.last7]).toEqual([[], 0, [0, 0, 0, 0, 0, 0, 0]]);
  });
});

describe("itemsTimeline (a priority page's done items)", () => {
  const at = (id: string, last_active_at: number) => ({ id, last_active_at });
  const t = itemsTimeline([at("wed", NOW - 3 * DAY - 2 * HOUR), at("today-early", NOW - 10 * HOUR), at("yesterday", NOW - DAY), at("today-late", NOW - HOUR)], NOW, TZ);

  test("newest first under their local days, each labelled; each entry carries its item", () => {
    expect(t.days.map((d) => [d.key, d.label, d.entries.map((e) => e.item.id)])).toEqual([
      ["2026-11-28", "Today · Sat Nov 28", ["today-late", "today-early"]],
      ["2026-11-27", "Yesterday", ["yesterday"]],
      ["2026-11-25", "Wed Nov 25", ["wed"]],
    ]);
    expect(t.count).toBe(4);
  });

  test("the header's bars, as the Completed timeline reads them", () => {
    expect(t.last7).toEqual([0, 0, 0, 1, 0, 1, 2]);
  });

  test("a done task sits on the day it closed, falling back to its last update; a session on its last activity", () => {
    const closed = itemsTimeline([
      { id: "closed-yesterday", kind: "task", last_active_at: NOW - HOUR, closed_at: NOW - DAY },
      { id: "no-closed-at", kind: "task", last_active_at: NOW - 3 * DAY - 2 * HOUR },
      { id: "session", kind: "session", last_active_at: NOW - 2 * HOUR },
    ], NOW, TZ);
    expect(closed.days.map((d) => [d.key, d.entries.map((e) => e.item.id)])).toEqual([
      ["2026-11-28", ["session"]],
      ["2026-11-27", ["closed-yesterday"]],
      ["2026-11-25", ["no-closed-at"]],
    ]);
  });

  test("nothing done: empty", () => {
    const none = itemsTimeline([], NOW, TZ);
    expect([none.days, none.count, none.last7]).toEqual([[], 0, [0, 0, 0, 0, 0, 0, 0]]);
  });
});

describe("filters reach the timeline", () => {
  const kinds: Record<string, Partial<Record<PriorityItemState, number>>> = { "today-late": { needs_you: 1 } };
  const kindsOf: KindsOf = (r) => new Map(Object.entries(kinds[r.short_id] ?? {}) as [PriorityItemState, number][]);
  const shown = (filters: PriorityFilters, hidden: string[] = []) => entryIds(completedTimeline(ROWS, filters, hidden, kindsOf, NOW, TZ));

  test("every facet but status applies: person, hidden workspace, item state, open critical, plan, search", () => {
    expect(shown(f({ people: ["zoe"] }))).toEqual(["wed"]);
    expect(shown(f(), ["team:union"])).toEqual(["today-late", "today-early", "yesterday", "last-month"]);
    expect(shown(f({ items: ["needs_you"] }))).toEqual(["today-late"]);
    // Only a priority marked done with a critical task still open answers to Open critical.
    expect(shown(f({ critical: true }))).toEqual(["yesterday"]);
    expect(shown(f({ plan: true }))).toEqual(["last-month"]);
    expect(shown(f({ q: "deploy" }))).toEqual(["today-late"]);
  });

  test("a status filter shows it only when it names Completed", () => {
    expect(shown(f({ statuses: ["active"] }))).toEqual([]);
    expect(shown(f({ statuses: ["set_aside", "quiet"] }))).toEqual([]);
    expect(shown(f({ statuses: ["completed"] }))).toEqual(["today-late", "today-early", "yesterday", "wed", "last-month"]);
    expect(shown(f({ statuses: ["active", "completed"], people: [ME] }))).toEqual(["today-late", "today-early", "yesterday", "last-month"]);
  });

  test("the sections never list what the timeline holds, filtered or not", () => {
    const opts = { activeWorkspace: null, hidden: [], workspaceNames: {}, groupBy: "workspace_person" };
    for (const filters of [f(), f({ statuses: ["active", "completed", "set_aside", "quiet"] })]) {
      const s = buildSections(ROWS, { ...opts, filters });
      if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
      const listed = s.sections.flatMap((x) => x.people.flatMap((p) => [...p.active, ...p.past]));
      expect(listed.filter(isCompleted)).toEqual([]);
    }
    expect(ids(completedRows(ROWS, f({ statuses: ["quiet"] }), []))).toEqual([]);
  });

  test("Completed's count is faceted like every option's", () => {
    expect(facetCounts(ROWS, f(), []).statuses).toEqual({ active: 2, completed: 5, set_aside: 1, quiet: 1 });
    expect(facetCounts(ROWS, f({ people: ["zoe"] }), []).statuses.completed).toBe(1);
  });

  test("an old address or pref naming done reads as Completed", () => {
    expect(parseFilterParams(new URLSearchParams("status=done")).filters.statuses).toEqual(["completed"]);
    expect(storedFilters({ statuses: ["done", "quiet"] }).statuses).toEqual(["completed", "quiet"]);
  });
});

describe("ranks of what stays open", () => {
  // Jason's order on the scale: o1, c2 (completed), o3, d4 (done, unplaced), o5; Zoe's server ranks 1..3 with her #2 completed.
  const world = () => [
    row({ short_id: "o1", person_pos: 1 }),
    row({ short_id: "c2", status: "done", person_pos: 2 }),
    row({ short_id: "o3", person_pos: 3 }),
    row({ short_id: "d4", status: "done", person_pos: null }),
    row({ short_id: "o5", person_pos: 5 }),
    row({ short_id: "z1", user_id: "zoe", rank: 1 }),
    row({ short_id: "z2", user_id: "zoe", status: "done", rank: 2 }),
    row({ short_id: "z3", user_id: "zoe", rank: 3 }),
  ];
  const ranks = (rows: PriorityRow[]) => Object.fromEntries(withLiveRanks(rows).map((r) => [r.short_id, r.rank]));

  test("each owner's open ones number 1..n with no gap; a completed one holds no rank", () => {
    expect(ranks(world())).toEqual({ o1: 1, c2: null, o3: 2, d4: null, o5: 3, z1: 1, z2: null, z3: 2 });
  });

  test("per workspace", () => {
    const rows = [...world(), row({ short_id: "u1", workspace: "team:union", person_pos: 9 })];
    expect(ranks(rows).u1).toBe(1);
  });

  test("reopened, it is back in its place, and the numbers follow", () => {
    const rows = world();
    rows[1] = { ...rows[1], status: "active" };
    expect(ranks(rows)).toMatchObject({ o1: 1, c2: 2, o3: 3, o5: 4 });
  });

  test("a row whose rank holds is the same object", () => {
    const rows = world();
    const a = withLiveRanks(rows);
    const b = withLiveRanks(rows);
    expect(a.every((r, i) => r === b[i])).toBe(true);
  });

  /** Moves as the page does: the displayed move mapped onto the stored order, then painted. */
  const move = (rows: PriorityRow[], id: string, to: number | "up" | "down") => paintMove(rows, id, storedMove(rows, id, to));
  const openOrder = (rows: PriorityRow[]) => ids(effectivePriorityOrder(ownerGroups(rows)[0].active).filter(isOpen));

  test("a drag lands where it was dropped though a completed priority sits between open ones", () => {
    // o5 dropped on #2 (before o3): o1, o5, o3.
    let rows = world();
    move(rows, "o5", 2);
    expect(openOrder(rows)).toEqual(["o1", "o5", "o3"]);
    expect(ranks(rows)).toMatchObject({ o1: 1, o5: 2, o3: 3 });
    // o1 dropped after the last open one: o3, o5, o1.
    rows = world();
    move(rows, "o1", 3);
    expect(openOrder(rows)).toEqual(["o3", "o5", "o1"]);
    // To #1, in front of everything.
    rows = world();
    move(rows, "o3", 1);
    expect(openOrder(rows)).toEqual(["o3", "o1", "o5"]);
  });

  test("up and down step over a completed priority, so the rank always moves", () => {
    const rows = world();
    move(rows, "o3", "up");
    expect(openOrder(rows)).toEqual(["o3", "o1", "o5"]);
    move(rows, "o3", "down");
    expect(openOrder(rows)).toEqual(["o1", "o3", "o5"]);
    move(rows, "o5", "down");
    expect(openOrder(rows)).toEqual(["o1", "o3", "o5"]);
  });

  test("with nothing completed the move is the displayed one", () => {
    const rows = [row({ short_id: "a", person_pos: 1 }), row({ short_id: "b", person_pos: 2 }), row({ short_id: "c", person_pos: 3 })];
    expect([storedMove(rows, "c", 1), storedMove(rows, "a", 3), storedMove(rows, "b", "up"), storedMove(rows, "b", "down")]).toEqual([1, 3, "up", "down"]);
    // A row the list does not hold keeps the move as given (the phone's detached page).
    expect(storedMove(rows, "zz", "up")).toBe("up");
  });
});
