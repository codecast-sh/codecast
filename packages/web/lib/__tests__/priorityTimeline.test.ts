// The Completed timeline under /priorities as pure functions: what counts as
// completed, when it completed, the local days and their labels, the
// header's counts, how the filters reach it, and the ranks of what stays
// open (renumbered with no gaps, a move still landing where the person put it).
// Run: bun test lib/__tests__/priorityTimeline.test.ts
import { describe, expect, test } from "bun:test";
import type { MilestoneStateKind } from "@codecast/shared/contracts/priorityDerive";
import { effectivePriorityOrder } from "@codecast/shared/contracts/priorities";
import { ownerGroups, paintMove, paintStepDone, storedMove, withLiveRanks, type PriorityRow } from "../priorities";
import { DEFAULT_FILTERS, completedRows, facetCounts, isCompleted, isOpen, parseFilterParams, statusOf, storedFilters, type KindsOf, type PriorityFilters } from "../priorityFilters";
import { completedAt, completedTimeline, criticalLabel, dayKeyIn, dayLabel, durationLabel } from "../priorityTimeline";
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
    rank_source: "ai", status_set_by: "pass", serves: null, steps: [],
    workspace: "team:codecast", owner: user_id === ME ? "Jason" : user_id, owner_image: null, mine: user_id === ME, first_seen_at: 0, last_active_at: 0,
    done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over, user_id,
    // The server's counts: every non-dropped critical step, hidden ones included.
    counts: over.counts ?? countsOf(over.steps ?? []),
  };
}
function countsOf(steps: PriorityRow["steps"]) {
  const critical = steps.filter((s) => s.tier === "critical" && !s.dropped);
  return { critical_done: critical.filter((s) => s.done).length, critical_total: critical.length };
}
type StepOver = { tier?: "critical" | "polish"; done?: boolean; done_at?: number; dropped?: boolean };
const step = (key: string, o: StepOver = {}) => ({ key, title: key, tier: o.tier ?? "critical", tier_set_by: "pass" as const, refs: [], done: o.done ?? false, ...(o.done_at != null ? { done_at: o.done_at } : {}), ...(o.dropped ? { dropped: true } : {}) });
const doneStep = (key: string, at?: number) => step(key, { done: true, done_at: at });
const f = (over: Partial<PriorityFilters> = {}): PriorityFilters => ({ ...DEFAULT_FILTERS, ...over });
const ids = (rows: readonly { short_id: string }[]) => rows.map((r) => r.short_id);
const entryIds = (t: ReturnType<typeof completedTimeline>) => t.days.flatMap((d) => d.entries.map((e) => e.row.short_id));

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
  test("done, or active with a critical path every milestone of which is done", () => {
    expect(isCompleted(row({ status: "done" }))).toBe(true);
    expect(isCompleted(row({ steps: [doneStep("s1"), doneStep("s2"), step("p1", { tier: "polish" })] }))).toBe(true);
    expect(isCompleted(row({ steps: [doneStep("s1"), step("s2")] }))).toBe(false);
  });

  test("no critical milestone, set aside, quiet and merged never; a dropped one does not count either way", () => {
    expect(isCompleted(row({ steps: [] }))).toBe(false);
    expect(isCompleted(row({ steps: [step("p1", { tier: "polish", done: true })] }))).toBe(false);
    expect(isCompleted(row({ status: "set_aside", steps: [doneStep("s1")] }))).toBe(false);
    expect(isCompleted(row({ status: "quiet", steps: [doneStep("s1")] }))).toBe(false);
    expect(isCompleted(row({ status: "merged", steps: [doneStep("s1")] }))).toBe(false);
    expect(isCompleted(row({ steps: [doneStep("s1"), step("s2", { dropped: true })] }))).toBe(true);
    expect(isCompleted(row({ steps: [step("s1", { dropped: true, done: true })] }))).toBe(false);
  });

  test("read off the steps, so a check-off completes it and an uncheck opens it on the same paint", () => {
    const r = row({ steps: [doneStep("s1"), step("s2")] });
    paintStepDone(r, "s2", true, NOW);
    expect(isCompleted(r)).toBe(true);
    paintStepDone(r, "s1", false, NOW);
    expect(isCompleted(r)).toBe(false);
    expect(isOpen(r)).toBe(true);
  });

  test("a teammate's row is judged by the server's counts: a hidden open critical milestone keeps it open", () => {
    // Zoe's z1 shows its one visible critical milestone done; s2, critical and open, is on a session the viewer cannot see.
    const z1 = row({ short_id: "z1", user_id: "zoe", rank: 1, steps: [doneStep("s1", 10)], counts: { critical_done: 1, critical_total: 2 } });
    const z2 = row({ short_id: "z2", user_id: "zoe", rank: 2 });
    expect(isCompleted(z1)).toBe(false);
    expect(Object.fromEntries(withLiveRanks([z1, z2]).map((r) => [r.short_id, r.rank]))).toEqual({ z1: 1, z2: 2 });
    expect(completedTimeline([z1, z2], f(), [], undefined, NOW, TZ).count).toBe(0);
    // Every critical milestone done, a hidden one included: completed, though none shows.
    expect(isCompleted(row({ user_id: "zoe", steps: [], counts: { critical_done: 2, critical_total: 2 } }))).toBe(true);
    expect(isCompleted(row({ user_id: "zoe", status: "done", counts: { critical_done: 0, critical_total: 2 } }))).toBe(true);
    expect(isCompleted(row({ user_id: "zoe", status: "quiet", counts: { critical_done: 2, critical_total: 2 } }))).toBe(false);
    // The viewer's own row reads its steps, even while its counts lag a check-off.
    expect(isCompleted(row({ steps: [doneStep("s1"), doneStep("s2")], counts: { critical_done: 1, critical_total: 2 } }))).toBe(true);
  });

  test("each row answers to one status option", () => {
    expect([row({}), row({ status: "done" }), row({ steps: [doneStep("s1")] }), row({ status: "quiet" }), row({ status: "set_aside" }), row({ status: "merged" })].map(statusOf))
      .toEqual(["active", "completed", "completed", "quiet", "set_aside", null]);
  });
});

describe("when it completed", () => {
  test("a done row's done_at; else the latest critical done_at; else its last activity", () => {
    expect(completedAt(row({ status: "done", done_at: 500, steps: [doneStep("s1", 900)] }))).toBe(500);
    expect(completedAt(row({ steps: [doneStep("s1", 300), doneStep("s2", 700), step("p1", { tier: "polish", done: true, done_at: 999 })] }))).toBe(700);
    expect(completedAt(row({ steps: [doneStep("s1"), doneStep("s2", 200)] }))).toBe(200);
    expect(completedAt(row({ steps: [doneStep("s1")], last_active_at: 42 }))).toBe(42);
    expect(completedAt(row({ status: "done", done_at: null, steps: [doneStep("s1", 80)], last_active_at: 42 }))).toBe(80);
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

  test("words for the meta line", () => {
    expect([durationLabel(0), durationLabel(1), durationLabel(6)]).toEqual(["under a day", "1 day", "6 days"]);
    expect([criticalLabel(1), criticalLabel(4)]).toEqual(["1 critical milestone", "4 critical milestones"]);
  });
});

// Sat Nov 28 2026 is the day NOW falls on in Los Angeles.
const ROWS: PriorityRow[] = [
  row({ short_id: "today-late", title: "See deploy status everywhere", first_seen_at: NOW - 6 * DAY - 2 * HOUR, steps: [doneStep("s1", NOW - HOUR), doneStep("s2", NOW - 3 * DAY), step("p1", { tier: "polish" })] }),
  row({ short_id: "today-early", title: "Standard icons", first_seen_at: NOW - 4 * DAY, steps: [doneStep("s1", NOW - 5 * HOUR)] }),
  row({ short_id: "yesterday", status: "done", done_at: NOW - DAY, first_seen_at: NOW - 10 * DAY, steps: [doneStep("s1"), step("s2")] }),
  row({ short_id: "wed", user_id: "zoe", workspace: "team:union", rank: 4, first_seen_at: NOW - 12 * DAY, steps: [doneStep("s1", NOW - 3 * DAY - 2 * HOUR)] }),
  row({ short_id: "last-month", status: "done", done_at: Date.UTC(2026, 9, 20, 20), steps: [] }),
  row({ short_id: "open", steps: [doneStep("s1", NOW), step("s2")] }),
  row({ short_id: "aside", status: "set_aside", steps: [doneStep("s1", NOW)] }),
  row({ short_id: "quiet", status: "quiet", steps: [doneStep("s1", NOW)] }),
  row({ short_id: "no-critical", steps: [step("p1", { tier: "polish", done: true, done_at: NOW })] }),
  row({ short_id: "merged", status: "merged", done_at: NOW, steps: [doneStep("s1", NOW)] }),
];

describe("completedTimeline", () => {
  const t = completedTimeline(ROWS, f(), [], undefined, NOW, TZ);

  test("holds every completed priority, newest first; open, set aside, quiet, no critical path and merged ones never", () => {
    expect(entryIds(t)).toEqual(["today-late", "today-early", "yesterday", "wed", "last-month"]);
    expect(t.count).toBe(5);
  });

  test("grouped by local day, each labelled", () => {
    expect(t.days.map((d) => [d.key, d.label, d.entries.length])).toEqual([
      ["2026-11-28", "Today · Sat Nov 28", 2],
      ["2026-11-27", "Yesterday", 1],
      ["2026-11-25", "Wed Nov 25", 1],
      ["2026-10-20", "Tue Oct 20", 1],
    ]);
  });

  test("each entry: when, how many days from first seen, its critical milestones", () => {
    const e = t.days[0].entries[0];
    expect([e.at, e.days, e.critical]).toEqual([NOW - HOUR, 6, 2]);
    expect(t.days[2].entries[0].critical).toBe(1);
  });

  test("this week (from Monday Nov 23), this month and the last seven days' bars, today last", () => {
    expect([t.thisWeek, t.thisMonth, t.month]).toEqual([4, 4, "November"]);
    expect(t.last7).toEqual([0, 0, 0, 1, 0, 1, 2]);
  });

  test("nothing completed: empty", () => {
    const none = completedTimeline([row({})], f(), [], undefined, NOW, TZ);
    expect([none.days, none.count, none.thisWeek, none.last7]).toEqual([[], 0, 0, [0, 0, 0, 0, 0, 0, 0]]);
  });
});

describe("filters reach the timeline", () => {
  const kinds: Record<string, Partial<Record<MilestoneStateKind, number>>> = { "today-late": { needs_you: 1 } };
  const kindsOf: KindsOf = (r) => new Map(Object.entries(kinds[r.short_id] ?? {}) as [MilestoneStateKind, number][]);
  const shown = (filters: PriorityFilters, hidden: string[] = []) => entryIds(completedTimeline(ROWS, filters, hidden, kindsOf, NOW, TZ));

  test("every facet but status applies: person, hidden workspace, milestone state, open critical, plan, search", () => {
    expect(shown(f({ people: ["zoe"] }))).toEqual(["wed"]);
    expect(shown(f(), ["team:union"])).toEqual(["today-late", "today-early", "yesterday", "last-month"]);
    expect(shown(f({ milestones: ["needs_you"] }))).toEqual(["today-late"]);
    // Only a priority marked done with a critical milestone still open answers to Open critical.
    expect(shown(f({ critical: true }))).toEqual(["yesterday"]);
    expect(shown(f({ plan: true }))).toEqual([]);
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
  // Jason's order on the scale: o1, c2 (critical complete), o3, d4 (done), o5; Zoe's server ranks 1..3 with her #2 complete.
  const world = () => [
    row({ short_id: "o1", person_pos: 1 }),
    row({ short_id: "c2", person_pos: 2, steps: [doneStep("s1", 10)] }),
    row({ short_id: "o3", person_pos: 3 }),
    row({ short_id: "d4", status: "done", person_pos: null }),
    row({ short_id: "o5", person_pos: 5 }),
    row({ short_id: "z1", user_id: "zoe", rank: 1 }),
    row({ short_id: "z2", user_id: "zoe", rank: 2, steps: [doneStep("s1")] }),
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

  test("an uncheck puts it back in its place, and the numbers follow", () => {
    const rows = world();
    paintStepDone(rows[1], "s1", false, NOW);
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
