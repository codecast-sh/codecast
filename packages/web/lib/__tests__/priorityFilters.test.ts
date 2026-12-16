// /priorities' filters and sorts as pure functions: matching (AND across
// facets, OR within one), faceted counts, the sorts' keys, and the address
// round trip with unknown values dropped and defaults left out. a3 (done) is
// completed: listed by Completed, never by Active (lib/__tests__/priorityTimeline.test.ts
// has the timeline). a2's one critical task is done, but its status is the
// server's (or lib/priorityLive's) to settle: active, it lists as active.
// Run: bun test lib/__tests__/priorityFilters.test.ts
import { describe, expect, test } from "bun:test";
import { isCriticalTask, type PriorityItem, type PriorityItemState } from "@codecast/shared/contracts/priorities";
import type { PriorityRow } from "../priorities";
import {
  DEFAULT_FILTERS, emptyIsWin, evaluatingRows, facetCounts, filterParams, filterTerms, filterRows, hasFilters, hiddenByFilters, namesFilters, openCritical, parseFilterParams, peopleOf, rememberedFilters, sortRows,
  ownByDefault, storedFilters, storedSort, type KindsOf, type PriorityFilters,
} from "../priorityFilters";

const ME = "u-me";
let seq = 0;
const task = (short_id: string, title: string, priority = "high", status = "open"): PriorityItem => ({
  kind: "task", id: `t-${short_id}`, short_id, title, status, priority, critical: isCriticalTask({ priority, status }), state: status === "done" ? "done" : "unstarted", last_active_at: 0, by: "pass",
});
const planItem = (short_id: string, title: string): PriorityItem => ({ kind: "plan", id: `p-${short_id}`, short_id, title, status: "active", done: 1, total: 2, state: "idle", last_active_at: 0, by: "pass" });
function row(over: Partial<PriorityRow> & { user_id?: string }): PriorityRow {
  const short_id = over.short_id ?? `pri-${++seq}`;
  const user_id = over.user_id ?? ME;
  const items = over.items ?? [];
  const critical = items.filter((i) => i.kind === "task" && i.critical) as Array<{ status: string }>;
  return {
    _id: `id-${short_id}`, short_id, title: short_id, summary: "", status: "active", rank: null, person_pos: null, ai_rank: null,
    rank_source: "ai", status_set_by: "pass", serves: null, steps: [], items, counts: { critical_done: critical.filter((t) => t.status === "done").length, critical_total: critical.length },
    workspace: "team:codecast", owner: user_id === ME ? "Jason" : user_id, owner_image: null, mine: user_id === ME, first_seen_at: 0, last_active_at: 0,
    done_at: null, session_count: 0, session_count_more: false, sessions: [], correction_pending: false, ...over, user_id,
  };
}
const f = (over: Partial<PriorityFilters> = {}): PriorityFilters => ({ ...DEFAULT_FILTERS, ...over });
const ids = (rows: readonly PriorityRow[]) => rows.map((r) => r.short_id);

// Open items' live states by row, as the page reads them off its models.
const KINDS: Record<string, Partial<Record<PriorityItemState, number>>> = {
  "a1": { needs_you: 2, working: 1 },
  "a2": { idle: 1 },
  "z1": { unstarted: 1, needs_you: 1 },
  "u1": { idle: 1 },
};
const kindsOf: KindsOf = (r) => new Map(Object.entries(KINDS[r.short_id] ?? {}) as [PriorityItemState, number][]);

const ROWS: PriorityRow[] = [
  row({ short_id: "a1", rank: 1, title: "Broker fixes from the intro call", items: [task("ct-1", "Send hours for broker email"), task("ct-2", "Polish copy", "low"), planItem("pl-1", "P")], last_active_at: 50, first_seen_at: 10 }),
  row({ short_id: "a2", rank: 2, title: "Faster matching", items: [task("ct-3", "Urgency", "high", "done")], last_active_at: 90, first_seen_at: 30 }),
  row({ short_id: "a3", status: "done", title: "Old broker work" }),
  row({ short_id: "a4", status: "set_aside", title: "Parked" }),
  row({ short_id: "a5", status: "merged", title: "Merged broker fix" }),
  row({ short_id: "z1", user_id: "zoe", rank: 1, title: "Kubernetes", items: [task("ct-4", "Cluster")], last_active_at: 70, first_seen_at: 40 }),
  row({ short_id: "u1", workspace: "team:union", rank: 1, title: "Union work", items: [task("ct-5", "Fix the broker")], last_active_at: 10, first_seen_at: 50 }),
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

  test("status names the statuses listed; merged never; Completed holds the done rows, Active the active ones", () => {
    expect(ids(filterRows(ROWS, f({ statuses: ["completed", "set_aside"] }), []))).toEqual(["a3", "a4"]);
    expect(ids(filterRows(ROWS, f({ statuses: ["active"] }), []))).toEqual(["a1", "a2", "z1", "u1"]);
  });

  test("item state: any open item in the set, from the live kinds", () => {
    expect(ids(filterRows(ROWS, f({ items: ["needs_you"] }), [], kindsOf))).toEqual(["a1", "z1"]);
    expect(ids(filterRows(ROWS, f({ items: ["idle"] }), [], kindsOf))).toEqual(["a2", "u1"]);
    expect(ids(filterRows(ROWS, f({ items: ["working", "unstarted"] }), [], kindsOf))).toEqual(["a1", "z1"]);
    expect(hasFilters(f({ items: ["working"] }))).toBe(true);
  });

  test("openCritical reads the counts (the Most open critical sort)", () => {
    expect(openCritical(ROWS[1])).toBe(0);
    expect(openCritical(ROWS[5])).toBe(1);
    expect(openCritical({ counts: { critical_done: 3, critical_total: 2 } })).toBe(0);
  });

  test("text: every term in the title or an item's title, ignoring case", () => {
    expect(ids(filterRows(ROWS, f({ q: "BROKER" }), []))).toEqual(["a1", "a3", "u1"]);
    expect(ids(filterRows(ROWS, f({ q: "broker fix" }), []))).toEqual(["a1", "u1"]);
    expect(ids(filterRows(ROWS, f({ q: "cluster" }), []))).toEqual(["z1"]);
    // A term never spans two titles.
    expect(ids(filterRows(ROWS, f({ q: "call\nsend" }), []))).toEqual(["a1"]);
    expect(ids(filterRows(ROWS, f({ q: "callsend" }), []))).toEqual([]);
  });

  test("AND across facets, hidden workspaces off", () => {
    expect(ids(filterRows(ROWS, f({ q: "broker", items: ["needs_you"] }), ["team:union"], kindsOf))).toEqual(["a1"]);
    expect(ids(filterRows(ROWS, f({ people: [ME], items: ["needs_you", "idle"] }), [], kindsOf))).toEqual(["a1", "a2", "u1"]);
  });

  test("a page holding one workspace never hides it", () => {
    const one = ROWS.filter((r) => r.workspace === "team:codecast");
    expect(ids(filterRows(one, f({ statuses: ["active"] }), ["team:codecast"]))).toEqual(["a1", "a2", "z1"]);
  });
});

describe("evaluatingRows (the Evaluating section)", () => {
  const later = row({ short_id: "pri-later", status: "evaluating", check_at: 200, title: "Later" });
  const sooner = row({ short_id: "pri-sooner", status: "evaluating", check_at: 100, title: "Sooner" });
  const unset = row({ short_id: "pri-unset", status: "evaluating", check_at: null, title: "Unset" });
  const theirs = row({ short_id: "pri-theirs", status: "evaluating", check_at: 50, user_id: "u-sam" });
  const rows = [row({ short_id: "pri-open" }), later, unset, sooner, theirs, row({ short_id: "pri-done", status: "done" })];

  test("evaluating rows alone, the soonest check first and none set last; other facets narrow them", () => {
    expect(ids(evaluatingRows(rows, f(), []))).toEqual(["pri-theirs", "pri-sooner", "pri-later", "pri-unset"]);
    expect(ids(evaluatingRows(rows, f({ people: [ME] }), []))).toEqual(["pri-sooner", "pri-later", "pri-unset"]);
    expect(ids(evaluatingRows(rows, f({ q: "soon" }), []))).toEqual(["pri-sooner"]);
  });

  test("a status filter shows them only when it names Active", () => {
    expect(ids(evaluatingRows(rows, f({ statuses: ["active"] }), []))).toHaveLength(4);
    expect(evaluatingRows(rows, f({ statuses: ["completed"] }), [])).toEqual([]);
  });
});

describe("faceted counts", () => {
  test("unfiltered: each option counts the open rows it would list; Completed counts like the rest", () => {
    const c = facetCounts(ROWS, f(), [], kindsOf);
    expect(c.people).toEqual({ [ME]: 3, zoe: 1 });
    expect(c.workspaces).toEqual({ "team:codecast": 3, "team:union": 1 });
    expect(c.statuses).toEqual({ active: 4, completed: 1, set_aside: 1, quiet: 0 });
    expect(c.items).toEqual({ needs_you: 2, working: 1, idle: 2, unstarted: 1 });
    expect([c.listed, c.total]).toEqual([4, 4]);
  });

  test("each facet counts given the others, never itself", () => {
    const c = facetCounts(ROWS, f({ people: ["zoe"], items: ["needs_you"] }), [], kindsOf);
    // People ignore the person facet: everyone's active rows with an item that needs you.
    expect(c.people).toEqual({ [ME]: 1, zoe: 1 });
    expect(c.workspaces).toEqual({ "team:codecast": 1, "team:union": 0 });
    expect(c.items).toEqual({ needs_you: 1, working: 0, idle: 0, unstarted: 1 });
    expect([c.listed, c.total]).toEqual([1, 4]);
  });

  test("a hidden workspace narrows the other facets; its own chip still counts", () => {
    const c = facetCounts(ROWS, f(), ["team:union"], kindsOf);
    expect(c.workspaces).toEqual({ "team:codecast": 3, "team:union": 1 });
    expect(c.people).toEqual({ [ME]: 2, zoe: 1 });
    expect(c.listed).toBe(3);
  });

  test("status options count rows of that status; with a status filter the listed rows are those statuses", () => {
    const c = facetCounts(ROWS, f({ statuses: ["completed"], q: "broker" }), [], kindsOf);
    expect(c.statuses).toEqual({ active: 2, completed: 1, set_aside: 0, quiet: 0 });
    expect(c.people).toEqual({ [ME]: 1 });
    expect([c.listed, c.total]).toEqual([1, 1]);
  });
});

test("people: once each, the viewer first as You, then by name; merged rows' owners left out", () => {
  const rows = [...ROWS, row({ short_id: "b1", user_id: "ann" }), row({ short_id: "m1", user_id: "ghost", status: "merged" })];
  expect(peopleOf(rows).map((p) => `${p.user_id}:${p.name}`)).toEqual([`${ME}:You`, "ann:ann", "zoe:zoe"]);
});

test("what the filters hide: listed-status rows kept off the page, and how many of the viewer's own need them", () => {
  expect(hiddenByFilters(ROWS, f(), [], kindsOf)).toEqual({ count: 0, needsYou: 0 });
  // Zoe's z1 asks; a1 (asks), a2 and u1 are hidden by the person filter; past and completed rows never count.
  expect(hiddenByFilters(ROWS, f({ people: ["zoe"] }), [], kindsOf)).toEqual({ count: 3, needsYou: 1 });
  // z1 is hidden and asks, but it asks Zoe: only the viewer's a1 needs them.
  expect(hiddenByFilters(ROWS, f({ q: "union" }), ["team:union"], kindsOf)).toEqual({ count: 4, needsYou: 1 });
  expect(hiddenByFilters(ROWS, f({ people: [ME] }), [], kindsOf)).toEqual({ count: 1, needsYou: 0 });
});

test("an empty list is a win only when the filters ask what waits on the viewer", () => {
  const win = (over: Partial<PriorityFilters>) => emptyIsWin(f(over), ME);
  expect(win({ items: ["needs_you"] })).toBe(true);
  expect(win({ items: ["needs_you"], people: [ME] })).toBe(true);
  expect(win({ items: ["needs_you"], statuses: ["active", "set_aside"] })).toBe(true);
  // Nothing asked of the viewer, or the question was something else.
  expect(win({})).toBe(false);
  expect(win({ items: ["working"] })).toBe(false);
  expect(win({ items: ["idle"] })).toBe(false);
  expect(win({ items: ["needs_you", "working"] })).toBe(false);
  expect(win({ items: ["needs_you"], q: "broker" })).toBe(false);
  expect(win({ items: ["needs_you"], statuses: ["set_aside"] })).toBe(false);
  // A teammate's Needs you asks the teammate.
  expect(win({ items: ["needs_you"], people: ["zoe"] })).toBe(false);
  expect(emptyIsWin(f({ items: ["needs_you"], people: [ME] }), undefined)).toBe(false);
  // With a status filter, the hidden ones are of those statuses.
  expect(hiddenByFilters(ROWS, f({ statuses: ["completed"], q: "nothing" }), [], kindsOf)).toEqual({ count: 1, needsYou: 0 });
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
    const filters = f({ people: ["u1", "u2"], statuses: ["completed", "quiet"], items: ["needs_you", "unstarted"], q: "broker fix" });
    const out = filterParams(filters, "recent", ["team:union", "team:gone"]);
    expect(out.get("hide")).toBe("team:union,team:gone");
    expect(out.get("item")).toBe("needs_you,unstarted");
    expect(out.get("ws")).toBeNull();
    expect(parseFilterParams(p(out.toString()))).toEqual({ filters, sort: "recent", hidden: ["team:union", "team:gone"] });
  });

  test("unknown values dropped; an old `done` reads as Completed; a workspace the address does not name stays shown", () => {
    expect(parseFilterParams(p("status=done,merged,bogus&item=working,nope&sort=sideways&critical=yes&hide=team:union,team:union"))).toEqual({
      filters: f({ statuses: ["completed"], items: ["working"] }), sort: "rank", hidden: ["team:union"],
    });
    expect(parseFilterParams(p("status=done,completed")).filters.statuses).toEqual(["completed"]);
    expect(filterParams(f({ statuses: ["completed"] }), "rank", []).toString()).toBe("status=completed");
    // A positive list is not read: the old `ws` param names nothing.
    expect(parseFilterParams(p("ws=team:union")).hidden).toEqual([]);
    // Nor does any param the filters do not own.
    expect(namesFilters(p("ms=working"))).toBe(false);
  });

  test("the remembered filters never keep q, and read back with defaults", () => {
    expect(rememberedFilters(f({ q: "x", items: ["idle"] }))).toEqual({ people: [], statuses: [], items: ["idle"] });
    // A pref from before Completed names `done`: it reads as Completed.
    expect(storedFilters({ people: ["u1", 3], statuses: ["done", "x"], items: ["idle", "bogus"], critical: "yes", q: "never" })).toEqual(f({ people: ["u1"], statuses: ["completed"], items: ["idle"] }));
    expect(storedFilters(undefined)).toEqual(DEFAULT_FILTERS);
    expect(storedSort("newest")).toBe("newest");
    expect(storedSort("bogus")).toBe("rank");
  });

  test("filters never chosen show the viewer's own priorities; a chosen everyone stays everyone", () => {
    expect(storedFilters(undefined, "me").people).toEqual(["me"]);
    expect(storedFilters({ people: [] }, "me").people).toEqual([]);
    expect(storedFilters({ people: ["u1"] }, "me").people).toEqual(["u1"]);
  });

  test("the default is the viewer only when they have an active priority to show", () => {
    expect(ownByDefault([{ user_id: "me", status: "active" }], "me")).toBe("me");
    expect(ownByDefault([{ user_id: "sam", status: "active" }, { user_id: "me", status: "done" }], "me")).toBeUndefined();
    expect(ownByDefault([{ user_id: "me", status: "active" }], undefined)).toBeUndefined();
  });
});

describe("filterTerms (the toolbar's Filter face)", () => {
  const people = [{ user_id: "u-ashot", name: "Ashot", image: null, mine: false }];
  const workspaces = [{ key: "team:a", name: "Codecast" }, { key: "team:b", name: "Union" }];
  const base = { q: "", filters: f(), people, off: [] as string[], workspaces };

  test("nothing narrowing it names nothing", () => {
    expect(filterTerms(base)).toEqual([]);
    expect(filterTerms({ ...base, q: "   " })).toEqual([]);
  });

  test("in order: the search in curly quotes, each filter, then the workspaces", () => {
    expect(filterTerms({ ...base, q: " eval ", filters: f({ people: ["u-ashot"], statuses: ["active"], items: ["needs_you", "unstarted"] }), off: ["team:b"] }))
      .toEqual(["‘eval’", "Ashot", "Active", "Needs you", "Not started", "Codecast"]);
  });

  test("workspaces by the shorter side: the ones shown, else Not each hidden one", () => {
    const four = [{ key: "user:me", name: "Personal" }, ...workspaces, { key: "team:c", name: "Society Library" }];
    expect(filterTerms({ ...base, workspaces: four, off: ["team:a", "team:b", "team:c"] })).toEqual(["Personal"]);
    expect(filterTerms({ ...base, workspaces: four, off: ["team:b", "team:c"] })).toEqual(["Personal", "Codecast"]);
    expect(filterTerms({ ...base, workspaces: four, off: ["team:b"] })).toEqual(["Not Union"]);
    expect(filterTerms({ ...base, workspaces: four, off: four.map((w) => w.key) })).toEqual(["No workspace"]);
  });

  test("the viewer alone, the default, is not named; anyone beside them, or the viewer where everyone is the default, is", () => {
    const withMe = [...people, { user_id: "u-me", name: "You", image: null, mine: true }];
    expect(filterTerms({ ...base, people: withMe, filters: f({ people: ["u-me"] }), own: "u-me" })).toEqual([]);
    expect(filterTerms({ ...base, people: withMe, filters: f({ people: ["u-me", "u-ashot"] }), own: "u-me" })).toEqual(["You", "Ashot"]);
    expect(filterTerms({ ...base, people: withMe, filters: f({ people: ["u-me"] }) })).toEqual(["You"]);
  });

  test("a one-workspace page never names its workspace as hidden", () => {
    expect(filterTerms({ ...base, off: ["team:a"], workspaces: [workspaces[0]!] })).toEqual([]);
  });
});
