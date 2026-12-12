// /priorities' filters and sorts as pure functions: matching (AND across
// facets, OR within one), faceted counts, the sorts' keys, and the address
// round trip with unknown values dropped and defaults left out. a2 (every
// critical milestone done) and a3 (done) are completed: listed by Completed,
// never by Active (lib/__tests__/priorityTimeline.test.ts has the timeline).
// Run: bun test lib/__tests__/priorityFilters.test.ts
import { describe, expect, test } from "bun:test";
import type { MilestoneStateKind } from "@codecast/shared/contracts/priorityDerive";
import type { PriorityRow } from "../priorities";
import {
  DEFAULT_FILTERS, facetCounts, filterParams, filterTerms, filterRows, hasFilters, hiddenByFilters, namesFilters, openCritical, parseFilterParams, peopleOf, rememberedFilters, sortRows,
  storedFilters, storedSort, type KindsOf, type PriorityFilters,
} from "../priorityFilters";

const ME = "u-me";
let seq = 0;
function row(over: Partial<PriorityRow> & { user_id?: string }): PriorityRow {
  const short_id = over.short_id ?? `pri-${++seq}`;
  const user_id = over.user_id ?? ME;
  return {
    _id: `id-${short_id}`, short_id, title: short_id, summary: "", status: "active", rank: null, person_pos: null, ai_rank: null,
    rank_source: "ai", status_set_by: "pass", serves: null, steps: [], counts: { critical_done: 0, critical_total: 0 },
    workspace: "team:codecast", owner: user_id === ME ? "Jason" : user_id, owner_image: null, mine: user_id === ME, first_seen_at: 0, last_active_at: 0,
    done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over, user_id,
  };
}
const step = (key: string, title: string, tier: "critical" | "polish" = "critical", extra: Record<string, unknown> = {}) => ({ key, title, tier, tier_set_by: "pass" as const, refs: [], done: false, ...extra });
const f = (over: Partial<PriorityFilters> = {}): PriorityFilters => ({ ...DEFAULT_FILTERS, ...over });
const ids = (rows: readonly PriorityRow[]) => rows.map((r) => r.short_id);

// Open milestones' live states by row, as the page reads them off its models.
const KINDS: Record<string, Partial<Record<MilestoneStateKind, number>>> = {
  "a1": { needs_you: 2, working: 1 },
  "a2": { dormant: 1 },
  "z1": { start: 1, needs_you: 1 },
  "u1": { idle: 1 },
};
const kindsOf: KindsOf = (r) => new Map(Object.entries(KINDS[r.short_id] ?? {}) as [MilestoneStateKind, number][]);

const ROWS: PriorityRow[] = [
  row({ short_id: "a1", rank: 1, title: "Broker fixes from the intro call", steps: [step("s1", "Send hours for broker email"), step("s2", "Polish copy", "polish")], plan: { short_id: "pl-1", title: "P", done: 1, total: 2, size: 2 } as any, last_active_at: 50, first_seen_at: 10 }),
  row({ short_id: "a2", rank: 2, title: "Faster matching", steps: [step("s1", "Urgency", "critical", { done: true })], last_active_at: 90, first_seen_at: 30 }),
  row({ short_id: "a3", status: "done", title: "Old broker work" }),
  row({ short_id: "a4", status: "set_aside", title: "Parked" }),
  row({ short_id: "a5", status: "merged", title: "Merged broker fix" }),
  row({ short_id: "z1", user_id: "zoe", rank: 1, title: "Kubernetes", steps: [step("s1", "Cluster"), step("s2", "Dropped broker", "critical", { dropped: true })], last_active_at: 70, first_seen_at: 40 }),
  row({ short_id: "u1", workspace: "team:union", rank: 1, title: "Union work", steps: [step("s1", "Fix the broker")], last_active_at: 10, first_seen_at: 50 }),
];

describe("matching", () => {
  test("no filter: every row but merged, past ones included (the page folds them)", () => {
    expect(ids(filterRows(ROWS, f(), []))).toEqual(["a1", "a2", "a3", "a4", "z1", "u1"]);
    expect(hasFilters(f())).toBe(false);
  });

  test("person: OR within the facet", () => {
    expect(ids(filterRows(ROWS, f({ people: ["zoe"] }), []))).toEqual(["z1"]);
    expect(ids(filterRows(ROWS, f({ people: ["zoe", ME] }), []))).toEqual(["a1", "a2", "a3", "a4", "z1", "u1"]);
  });

  test("status names the statuses listed; merged never; Completed holds done and critical-complete rows, Active only open ones", () => {
    expect(ids(filterRows(ROWS, f({ statuses: ["completed", "set_aside"] }), []))).toEqual(["a2", "a3", "a4"]);
    expect(ids(filterRows(ROWS, f({ statuses: ["active"] }), []))).toEqual(["a1", "z1", "u1"]);
  });

  test("milestone state: any open milestone in the set, from the live kinds", () => {
    expect(ids(filterRows(ROWS, f({ milestones: ["needs_you"] }), [], kindsOf))).toEqual(["a1", "z1"]);
    expect(ids(filterRows(ROWS, f({ milestones: ["idle", "dormant"] }), [], kindsOf))).toEqual(["a2", "u1"]);
  });

  test("milestone state: a shipping, done or erroring milestone has its own filter and count, as the inbox names it", () => {
    const live: KindsOf = (r) => new Map(Object.entries(({ a1: { shipping: 1 }, a2: { finished: 1 }, u1: { error: 1 } } as Record<string, Partial<Record<MilestoneStateKind, number>>>)[r.short_id] ?? {}) as [MilestoneStateKind, number][]);
    expect(ids(filterRows(ROWS, f({ milestones: ["shipping"] }), [], live))).toEqual(["a1"]);
    expect(ids(filterRows(ROWS, f({ milestones: ["finished", "error"] }), [], live))).toEqual(["a2", "u1"]);
    // a2 is Completed (its one critical milestone done): the unfiltered counts are the open rows', so its finished one is not counted.
    expect(facetCounts(ROWS, f(), [], live).milestones).toMatchObject({ shipping: 1, finished: 0, error: 1, idle: 0 });
  });

  test("critical: an open critical milestone, read off the steps (done and dropped ones don't count)", () => {
    expect(openCritical(ROWS[1])).toBe(0);
    expect(openCritical(ROWS[5])).toBe(1);
    expect(ids(filterRows(ROWS, f({ critical: true }), []))).toEqual(["a1", "z1", "u1"]);
  });

  test("plan", () => {
    expect(ids(filterRows(ROWS, f({ plan: true }), []))).toEqual(["a1"]);
  });

  test("text: every term in the title or a non-dropped milestone's title, ignoring case", () => {
    expect(ids(filterRows(ROWS, f({ q: "BROKER" }), []))).toEqual(["a1", "a3", "u1"]);
    expect(ids(filterRows(ROWS, f({ q: "broker fix" }), []))).toEqual(["a1", "u1"]);
    // A dropped milestone's title never matches; a term never spans two titles.
    expect(ids(filterRows(ROWS, f({ q: "dropped" }), []))).toEqual([]);
    expect(ids(filterRows(ROWS, f({ q: "call\nsend" }), []))).toEqual(["a1"]);
    expect(ids(filterRows(ROWS, f({ q: "callsend" }), []))).toEqual([]);
  });

  test("AND across facets, hidden workspaces off", () => {
    expect(ids(filterRows(ROWS, f({ q: "broker", critical: true }), ["team:union"]))).toEqual(["a1"]);
    expect(ids(filterRows(ROWS, f({ people: [ME], milestones: ["needs_you", "idle"] }), [], kindsOf))).toEqual(["a1", "u1"]);
  });

  test("a page holding one workspace never hides it", () => {
    const one = ROWS.filter((r) => r.workspace === "team:codecast");
    expect(ids(filterRows(one, f({ statuses: ["active"] }), ["team:codecast"]))).toEqual(["a1", "z1"]);
  });
});

describe("faceted counts", () => {
  test("unfiltered: each option counts the open rows it would list; Completed counts like the rest", () => {
    const c = facetCounts(ROWS, f(), [], kindsOf);
    expect(c.people).toEqual({ [ME]: 2, zoe: 1 });
    expect(c.workspaces).toEqual({ "team:codecast": 2, "team:union": 1 });
    expect(c.statuses).toEqual({ active: 3, completed: 2, set_aside: 1, quiet: 0 });
    expect(c.milestones).toEqual({ needs_you: 2, error: 0, working: 1, shipping: 0, finished: 0, dormant: 0, idle: 1, start: 1 });
    expect([c.critical, c.plan, c.listed, c.total]).toEqual([3, 1, 3, 3]);
  });

  test("each facet counts given the others, never itself", () => {
    const c = facetCounts(ROWS, f({ people: ["zoe"], critical: true }), [], kindsOf);
    // People ignore the person facet: everyone's active rows with an open critical milestone.
    expect(c.people).toEqual({ [ME]: 2, zoe: 1 });
    expect(c.workspaces).toEqual({ "team:codecast": 1, "team:union": 0 });
    expect(c.critical).toBe(1);
    expect(c.milestones).toEqual({ needs_you: 1, error: 0, working: 0, shipping: 0, finished: 0, dormant: 0, idle: 0, start: 1 });
    expect([c.listed, c.total]).toEqual([1, 3]);
  });

  test("a hidden workspace narrows the other facets; its own chip still counts", () => {
    const c = facetCounts(ROWS, f(), ["team:union"], kindsOf);
    expect(c.workspaces).toEqual({ "team:codecast": 2, "team:union": 1 });
    expect(c.people).toEqual({ [ME]: 1, zoe: 1 });
    expect(c.listed).toBe(2);
  });

  test("status options count rows of that status; with a status filter the listed rows are those statuses", () => {
    const c = facetCounts(ROWS, f({ statuses: ["completed"], q: "broker" }), [], kindsOf);
    expect(c.statuses).toEqual({ active: 2, completed: 1, set_aside: 0, quiet: 0 });
    expect(c.people).toEqual({ [ME]: 1 });
    expect([c.listed, c.total]).toEqual([1, 2]);
  });
});

test("people: once each, the viewer first as You, then by name; merged rows' owners left out", () => {
  const rows = [...ROWS, row({ short_id: "b1", user_id: "ann" }), row({ short_id: "m1", user_id: "ghost", status: "merged" })];
  expect(peopleOf(rows).map((p) => `${p.user_id}:${p.name}`)).toEqual([`${ME}:You`, "ann:ann", "zoe:zoe"]);
});

test("what the filters hide: listed-status rows kept off the page, and how many of them need the viewer", () => {
  expect(hiddenByFilters(ROWS, f(), [], kindsOf)).toEqual({ count: 0, needsYou: 0 });
  // Zoe's z1 asks; a1 (asks) and u1 are hidden by the person filter; past and completed rows never count.
  expect(hiddenByFilters(ROWS, f({ people: ["zoe"] }), [], kindsOf)).toEqual({ count: 2, needsYou: 1 });
  expect(hiddenByFilters(ROWS, f({ q: "union" }), ["team:union"], kindsOf)).toEqual({ count: 3, needsYou: 2 });
  // With a status filter, the hidden ones are of those statuses.
  expect(hiddenByFilters(ROWS, f({ statuses: ["completed"], q: "nothing" }), [], kindsOf)).toEqual({ count: 2, needsYou: 0 });
});

describe("sorts", () => {
  const active = ROWS.filter((r) => r.status === "active");
  test("rank leaves the list as given", () => {
    expect(sortRows(active, "rank")).toBe(active);
  });
  test("recent, newest, critical, needs you; ties by rank then title", () => {
    expect(ids(sortRows(active, "recent"))).toEqual(["a2", "z1", "a1", "u1"]);
    expect(ids(sortRows(active, "newest"))).toEqual(["u1", "z1", "a2", "a1"]);
    // a1, z1 and u1 have one open critical each: by rank (1, 1, 1), then title.
    expect(ids(sortRows(active, "critical"))).toEqual(["a1", "z1", "u1", "a2"]);
    // a1 asks twice, z1 once; the rest by rank then title.
    expect(ids(sortRows(active, "needs_you", kindsOf))).toEqual(["a1", "z1", "u1", "a2"]);
  });
});

describe("address", () => {
  const p = (s: string) => new URLSearchParams(s);

  test("empty is the defaults, and writes nothing", () => {
    const st = parseFilterParams(p(""));
    expect(st).toEqual({ filters: DEFAULT_FILTERS, sort: "rank", hidden: [] });
    expect(filterParams(st.filters, st.sort, st.hidden).toString()).toBe("");
    expect(namesFilters(p("x=1"))).toBe(false);
    expect(namesFilters(p("sort=rank"))).toBe(true);
    expect(namesFilters(p("hide=team:union"))).toBe(true);
  });

  test("round trip: hide carries the workspaces turned off, as the pref does", () => {
    const filters = f({ people: ["u1", "u2"], statuses: ["completed", "quiet"], milestones: ["needs_you", "start"], critical: true, plan: true, q: "broker fix" });
    const out = filterParams(filters, "recent", ["team:union", "team:gone"]);
    expect(out.get("hide")).toBe("team:union,team:gone");
    expect(out.get("ws")).toBeNull();
    expect(parseFilterParams(p(out.toString()))).toEqual({ filters, sort: "recent", hidden: ["team:union", "team:gone"] });
  });

  test("unknown values dropped; an old `done` reads as Completed; a workspace the address does not name stays shown", () => {
    expect(parseFilterParams(p("status=done,merged,bogus&ms=working,nope&sort=sideways&critical=yes&hide=team:union,team:union"))).toEqual({
      filters: f({ statuses: ["completed"], milestones: ["working"] }), sort: "rank", hidden: ["team:union"],
    });
    expect(parseFilterParams(p("status=done,completed")).filters.statuses).toEqual(["completed"]);
    expect(filterParams(f({ statuses: ["completed"] }), "rank", []).toString()).toBe("status=completed");
    // A positive list is not read: the old `ws` param names nothing.
    expect(parseFilterParams(p("ws=team:union")).hidden).toEqual([]);
  });

  test("the remembered filters never keep q, and read back with defaults", () => {
    expect(rememberedFilters(f({ q: "x", plan: true }))).toEqual({ people: [], statuses: [], milestones: [], critical: false, plan: true });
    // A pref from before Completed names `done`: it reads as Completed.
    expect(storedFilters({ people: ["u1", 3], statuses: ["done", "x"], critical: "yes", q: "never" })).toEqual(f({ people: ["u1"], statuses: ["completed"] }));
    expect(storedFilters(undefined)).toEqual(DEFAULT_FILTERS);
    expect(storedSort("newest")).toBe("newest");
    expect(storedSort("bogus")).toBe("rank");
  });
});

describe("filterTerms (the toolbar's Filter face)", () => {
  const people = [{ user_id: "u-ashot", name: "Ashot", image: null, mine: false }];
  const workspaces = [{ key: "team:a", name: "Codecast" }, { key: "team:b", name: "Union" }];
  const base = { q: "", filters: f(), people, off: [] as string[], workspaces, showDone: false, showPolish: false };

  test("nothing narrowing it names nothing", () => {
    expect(filterTerms(base)).toEqual([]);
    expect(filterTerms({ ...base, q: "   " })).toEqual([]);
  });

  test("in order: the search in curly quotes, each filter, the workspaces, Done, Polish", () => {
    expect(filterTerms({ ...base, q: " eval ", filters: f({ people: ["u-ashot"], statuses: ["active"], critical: true }), off: ["team:b"], showDone: true, showPolish: true }))
      .toEqual(["‘eval’", "Ashot", "Active", "Open critical", "Codecast", "Done", "Polish"]);
  });

  test("workspaces by the shorter side: the ones shown, else Not each hidden one", () => {
    const four = [{ key: "user:me", name: "Personal" }, ...workspaces, { key: "team:c", name: "Society Library" }];
    expect(filterTerms({ ...base, workspaces: four, off: ["team:a", "team:b", "team:c"] })).toEqual(["Personal"]);
    expect(filterTerms({ ...base, workspaces: four, off: ["team:b", "team:c"] })).toEqual(["Personal", "Codecast"]);
    expect(filterTerms({ ...base, workspaces: four, off: ["team:b"] })).toEqual(["Not Union"]);
    expect(filterTerms({ ...base, workspaces: four, off: four.map((w) => w.key) })).toEqual(["No workspace"]);
  });

  test("a one-workspace page never names its workspace as hidden", () => {
    expect(filterTerms({ ...base, off: ["team:a"], workspaces: [workspaces[0]!] })).toEqual([]);
  });
});
