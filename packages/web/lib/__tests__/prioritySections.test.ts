// /priorities across workspaces as pure functions: each grouping's order, the
// Workspace grouping's interleave by rank, None's one headingless list, hidden
// workspaces, and the controls.
// Run: bun test lib/__tests__/prioritySections.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityRow } from "../priorities";
import { buildSections, effectiveGroupBy, itemRows, pageControls, rankDraggable, sectionItems, showsFaces, visibleCount, type RankedRow, type SectionItem, type SectionView } from "../prioritySections";
import { DEFAULT_FILTERS, type PriorityFilters } from "../priorityFilters";

const ME = "u-me";
const workspaceNames: Record<string, string> = { "team:codecast": "Codecast", "team:union": "union", "team:alpha": "Alpha" };

let seq = 0;
function row(over: Partial<PriorityRow> & { user_id?: string }): PriorityRow {
  const short_id = over.short_id ?? `pri-${++seq}`;
  const user_id = over.user_id ?? ME;
  return {
    _id: `id-${short_id}`,
    short_id,
    title: short_id,
    summary: "",
    status: "active",
    rank: null,
    person_pos: null,
    ai_rank: null,
    rank_source: "ai",
    status_set_by: "pass",
    serves: null,
    steps: [],
    items: [],
    counts: { critical_done: 0, critical_total: 0 },
    workspace: "team:codecast",
    owner: user_id === ME ? "Jason" : user_id,
    mine: user_id === ME,
    first_seen_at: 0,
    last_active_at: 0,
    done_at: null,
    session_count: 0,
    session_count_more: false,
    sessions: [],
    correction_pending: false,
    ...over,
    user_id,
  };
}

const opts = (over: { activeWorkspace?: string | null; hidden?: string[]; groupBy?: unknown } = {}) => ({
  activeWorkspace: over.activeWorkspace ?? "team:union",
  hidden: over.hidden ?? [],
  groupBy: over.groupBy ?? "workspace_person",
  workspaceNames,
});

const ids = (rows: readonly PriorityRow[]) => rows.map((r) => r.short_id);
const ranked = (rows: readonly RankedRow[]) => rows.map((r) => `${r.row.short_id}#${r.rank}`);

// Jason in three workspaces plus Personal; Ashot and Zoe in Codecast, Ashot in Union. A teammate's row
// carries the server's rank (their order over what the viewer reads), never their scale.
const ROWS: PriorityRow[] = [
  row({ short_id: "me-c1", person_pos: 1 }),
  row({ short_id: "me-c2", person_pos: 2 }),
  row({ short_id: "me-c3", person_pos: 3 }),
  row({ short_id: "me-cdone", status: "done", done_at: 50 }),
  row({ short_id: "me-cquiet", status: "quiet", last_active_at: 40 }),
  row({ short_id: "me-caside", status: "set_aside" }),
  row({ short_id: "me-cmerged", status: "merged" }),
  row({ short_id: "zoe-c1", user_id: "Zoe", rank: 1 }),
  row({ short_id: "ash-c2", user_id: "ashot", rank: 2 }),
  row({ short_id: "ash-c1", user_id: "ashot", rank: 1 }),
  row({ short_id: "ash-cdone", user_id: "ashot", status: "done", done_at: 10 }),
  row({ short_id: "me-u1", workspace: "team:union", person_pos: 1 }),
  row({ short_id: "ash-u1", user_id: "ashot", workspace: "team:union", rank: 1 }),
  row({ short_id: "me-a1", workspace: "team:alpha", person_pos: 1 }),
  row({ short_id: "me-p1", workspace: `user:${ME}`, person_pos: 1 }),
];

describe("Workspace, then person", () => {
  const s = buildSections(ROWS, opts());
  if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);

  test("the active workspace first, then by name ignoring case, personal named Personal", () => {
    expect(s.sections.map((x) => x.name)).toEqual(["union", "Alpha", "Codecast", "Personal"]);
  });

  test("the viewer first, then by owner name; active in rank order", () => {
    const codecast = s.sections.find((x) => x.key === "team:codecast")!;
    expect(codecast.people.map((p) => p.owner)).toEqual(["Jason", "ashot", "Zoe"]);
    expect(ids(codecast.people[0].active)).toEqual(["me-c1", "me-c2", "me-c3"]);
    expect(ids(codecast.people[1].active)).toEqual(["ash-c1", "ash-c2"]);
  });

  test("quiet and set aside fold into past; completed ones are the timeline's; merged never shows", () => {
    const me = s.sections.find((x) => x.key === "team:codecast")!.people[0];
    expect(ids(me.past)).toEqual(["me-cquiet", "me-caside"]);
    expect(s.sections.flatMap((x) => x.people.flatMap((p) => [...p.active, ...p.past])).some((r) => r.status === "done")).toBe(false);
    expect(s.sections.flatMap((x) => x.people.flatMap((p) => [...p.active, ...p.past])).some((r) => r.status === "merged")).toBe(false);
  });
});

describe("Person, then workspace", () => {
  const s = buildSections(ROWS, opts({ groupBy: "person_workspace" }));
  if (s.groupBy !== "person_workspace") throw new Error(s.groupBy);

  test("the viewer first, then by name, each with their workspaces in section order", () => {
    expect(s.sections.map((p) => p.owner)).toEqual(["Jason", "ashot", "Zoe"]);
    expect(s.sections[0].workspaces.map((w) => w.name)).toEqual(["union", "Alpha", "Codecast", "Personal"]);
    expect(s.sections[1].workspaces.map((w) => w.key)).toEqual(["team:union", "team:codecast"]);
  });

  test("each workspace holds that person's active in rank order and their past", () => {
    const codecast = s.sections[0].workspaces.find((w) => w.key === "team:codecast")!;
    expect(ids(codecast.active)).toEqual(["me-c1", "me-c2", "me-c3"]);
    expect(ids(codecast.past)).toEqual(["me-cquiet", "me-caside"]);
  });
});

describe("Workspace", () => {
  const s = buildSections(ROWS, opts({ groupBy: "workspace" }));
  if (s.groupBy !== "workspace") throw new Error(s.groupBy);
  const codecast = s.sections.find((x) => x.key === "team:codecast")!;

  test("every #1, then every #2: the viewer first within a rank, then by owner name", () => {
    expect(ranked(codecast.active)).toEqual(["me-c1#1", "ash-c1#1", "zoe-c1#1", "me-c2#2", "ash-c2#2", "me-c3#3"]);
  });

  test("each row carries its owner", () => {
    expect(codecast.active.map((r) => r.row.owner)).toEqual(["Jason", "ashot", "Zoe", "Jason", "ashot", "Jason"]);
  });

  test("one past per section, people in the same order", () => {
    expect(ids(codecast.past)).toEqual(["me-cquiet", "me-caside"]);
  });

  test("a row's rank is the server's number where it has one, so a lone #5 left after a cap sits with the #5s; else its place in its owner's list", () => {
    const rows = [
      row({ short_id: "me-1", person_pos: 1 }), row({ short_id: "me-2", person_pos: 2 }), row({ short_id: "me-3", person_pos: 3 }),
      row({ short_id: "me-4", person_pos: 4 }), row({ short_id: "me-5", person_pos: 5 }),
      row({ short_id: "x5", user_id: "x", rank: 5 }),
    ];
    const out = buildSections(rows, opts({ groupBy: "workspace" }));
    if (out.groupBy !== "workspace") throw new Error(out.groupBy);
    expect(ranked(out.sections[0].active)).toEqual(["me-1#1", "me-2#2", "me-3#3", "me-4#4", "me-5#5", "x5#5"]);
  });
});

describe("None", () => {
  const s = buildSections(ROWS, opts({ groupBy: "none", hidden: ["team:alpha", `user:${ME}`] }));
  if (s.groupBy !== "none") throw new Error(s.groupBy);

  test("one section holding every shown workspace's rows, interleaved by rank; the viewer's rank is their place across workspaces", () => {
    expect(s.sections).toHaveLength(1);
    expect(ranked(s.sections[0].active)).toEqual(["me-u1#1", "ash-u1#1", "ash-c1#1", "zoe-c1#1", "me-c1#2", "ash-c2#2", "me-c2#3", "me-c3#4"]);
    expect(ids(s.sections[0].past)).toEqual(["me-cquiet", "me-caside"]);
  });

  test("a stored None is kept while a teammate is shown", () => {
    expect(effectiveGroupBy("none", { workspaces: 3, teammates: true })).toBe("none");
    expect(effectiveGroupBy("none", { workspaces: 3, teammates: false })).toBe("workspace_person");
  });

  test("no rows: no section", () => {
    expect(buildSections([], opts({ groupBy: "none" })).sections).toEqual([]);
  });
});

describe("handicaps (a mod's, store/priorityOrder publishedHandicaps)", () => {
  // Jason's own in Personal and Codecast, ranked per workspace, and Ashot's #1 in Union, which carries none.
  const rows = [
    row({ short_id: "me-p1", workspace: `user:${ME}`, rank: 1 }), row({ short_id: "me-p2", workspace: `user:${ME}`, rank: 2 }),
    row({ short_id: "me-c1", rank: 1 }), row({ short_id: "me-c2", rank: 2 }), row({ short_id: "me-c3", rank: 3 }),
    row({ short_id: "ash-u1", user_id: "ashot", workspace: "team:union", rank: 1 }),
  ];
  const handicaps = { [`user:${ME}`]: 3, "team:codecast": 1 };
  const active = (groupBy: string, h: Record<string, number> | null) => {
    const s = buildSections(rows, { ...opts({ groupBy }), handicaps: h });
    if (s.groupBy !== "none" && s.groupBy !== "workspace") throw new Error(s.groupBy);
    return s.sections.map((x) => ranked(x.active));
  };

  test("the Rank sort across workspaces orders by rank + handicap, ties by rank; each row keeps its own rank", () => {
    // Weighted: ash-u1 1, me-c1 2, me-c2 3, me-p1 4 and me-c3 4 (rank 1 first), me-p2 5.
    expect(active("none", handicaps)).toEqual([["ash-u1#1", "me-c1#1", "me-c2#2", "me-p1#1", "me-c3#3", "me-p2#2"]]);
  });

  test("none published: the order is the one it always was", () => {
    expect(active("none", null)).toEqual([["me-c1#1", "me-p1#1", "ash-u1#1", "me-c2#2", "me-p2#2", "me-c3#3"]]);
    expect(active("none", {})).toEqual(active("none", null));
  });

  test("within one workspace the order does not move", () => {
    expect(active("workspace", handicaps)).toEqual(active("workspace", null));
  });
});

describe("hidden workspaces", () => {
  const hidden = ["team:codecast", "team:alpha"];

  test("leave every grouping", () => {
    for (const groupBy of ["workspace_person", "workspace"] as const) {
      const s = buildSections(ROWS, opts({ hidden, groupBy }));
      expect(s.sections.map((x) => ("key" in x ? x.key : ""))).toEqual(["team:union", `user:${ME}`]);
    }
    const s = buildSections(ROWS, opts({ hidden, groupBy: "person_workspace" }));
    if (s.groupBy !== "person_workspace") throw new Error(s.groupBy);
    expect(s.sections.map((p) => p.owner)).toEqual(["Jason", "ashot"]);
    expect(s.sections.flatMap((p) => p.workspaces.map((w) => w.key))).not.toContain("team:codecast");
  });

  test("the count is everyone's active priorities in the workspaces shown", () => {
    expect(visibleCount(ROWS, [])).toBe(10);
    expect(visibleCount(ROWS, hidden)).toBe(3);
  });

  test("their chips stay, so they can be turned back on", () => {
    const c = pageControls(ROWS, opts({ hidden }));
    expect(c.workspaces).toEqual([
      { key: "team:union", name: "union", count: 2 },
      { key: "team:alpha", name: "Alpha", count: 1 },
      { key: "team:codecast", name: "Codecast", count: 6 },
      { key: `user:${ME}`, name: "Personal", count: 1 },
    ]);
    expect(c.showChips).toBe(true);
  });

  test("a teammate only in a hidden workspace hides Group by", () => {
    expect(pageControls(ROWS, opts({ hidden: ["team:codecast", "team:union"] })).showGroupBy).toBe(false);
  });
});

describe("showsFaces", () => {
  test("faces show only while the page holds more than one person: none for the viewer alone or one picked person", () => {
    const everyone = pageControls(ROWS, opts());
    expect(everyone.showGroupBy).toBe(true);
    expect(showsFaces(everyone, { people: [] })).toBe(true);
    expect(showsFaces(everyone, { people: [ME, "someone"] })).toBe(true);
    expect(showsFaces(everyone, { people: [ME] })).toBe(false);
    expect(showsFaces(everyone, { people: ["someone"] })).toBe(false);
    expect(showsFaces(pageControls(ROWS, opts({ hidden: ["team:codecast", "team:union"] })), { people: [] })).toBe(false);
  });
});

describe("page controls", () => {
  test("many workspaces with teammates: chips, headings, every grouping", () => {
    expect(pageControls(ROWS, opts())).toMatchObject({
      showChips: true,
      showGroupBy: true,
      groupByOptions: ["workspace_person", "person_workspace", "workspace", "none"],
      showSectionHeadings: true,
    });
  });

  test("one workspace: no chips, no heading, no Person then workspace", () => {
    const one = ROWS.filter((r) => r.workspace === "team:codecast");
    expect(pageControls(one, opts())).toMatchObject({
      showChips: false,
      showGroupBy: true,
      groupByOptions: ["workspace_person", "workspace", "none"],
      showSectionHeadings: false,
    });
  });

  test("a lone workspace cannot be hidden into an empty page", () => {
    const union = ROWS.filter((r) => r.workspace === "team:union");
    const hidden = ["team:union"];
    const s = buildSections(union, opts({ hidden }));
    if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
    expect(s.sections.map((x) => x.key)).toEqual(["team:union"]);
    expect(visibleCount(union, hidden)).toBe(2);
    expect(pageControls(union, opts({ hidden }))).toMatchObject({ showChips: false, showGroupBy: true, showSectionHeadings: false });
  });

  test("a workspace name missing from the map reads as its key", () => {
    const s = buildSections([row({ workspace: "team:new" })], opts());
    if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
    expect(s.sections[0].name).toBe("team:new");
  });

  test("a workspace holding only merged rows is not on the page", () => {
    const rows = [row({ short_id: "a" }), row({ short_id: "b", workspace: "team:union", status: "merged" })];
    expect(pageControls(rows, opts()).showChips).toBe(false);
  });

  test("only the viewer's own priorities: no Group by", () => {
    expect(pageControls(ROWS.filter((r) => r.mine), opts()).showGroupBy).toBe(false);
  });

  test("one workspace left visible: no headings, no Person then workspace", () => {
    const c = pageControls(ROWS, opts({ hidden: ["team:codecast", "team:alpha", `user:${ME}`] }));
    expect(c.showSectionHeadings).toBe(false);
    expect(c.groupByOptions).toEqual(["workspace_person", "workspace", "none"]);
  });
});

describe("fallbacks", () => {
  test("an unknown or missing Group by reads as Workspace, then person", () => {
    expect(effectiveGroupBy("person", { workspaces: 3, teammates: true })).toBe("workspace_person");
    expect(effectiveGroupBy(undefined, { workspaces: 3, teammates: true })).toBe("workspace_person");
    expect(buildSections(ROWS, opts({ groupBy: "flat" })).groupBy).toBe("workspace_person");
  });

  test("Person then workspace with one workspace shown reads as the default", () => {
    expect(effectiveGroupBy("person_workspace", { workspaces: 1, teammates: true })).toBe("workspace_person");
    expect(buildSections(ROWS.filter((r) => r.workspace === "team:codecast"), opts({ groupBy: "person_workspace" })).groupBy).toBe("workspace_person");
    expect(effectiveGroupBy("person_workspace", { workspaces: 2, teammates: true })).toBe("person_workspace");
    expect(effectiveGroupBy("workspace", { workspaces: 1, teammates: true })).toBe("workspace");
  });

  test("with no teammate shown, a stored grouping reads as the default, so drag to rank works", () => {
    expect(effectiveGroupBy("workspace", { workspaces: 3, teammates: false })).toBe("workspace_person");
    const mineOnly = ROWS.filter((r) => r.mine);
    const s = buildSections(mineOnly, opts({ groupBy: "workspace" }));
    expect(s.groupBy).toBe("workspace_person");
    expect(rankDraggable(s.groupBy, mineOnly.find((r) => r.status === "active")!)).toBe(true);
    expect(buildSections(ROWS, opts({ groupBy: "workspace", hidden: ["team:codecast", "team:union"] })).groupBy).toBe("workspace_person");
  });

  test("no rows: no sections", () => {
    expect(buildSections([], opts()).sections).toEqual([]);
    expect(pageControls([], opts())).toMatchObject({ workspaces: [], showChips: false, showGroupBy: false, showSectionHeadings: false });
  });
});

describe("rankDraggable", () => {
  const mine = row({ short_id: "m" });
  test("the viewer's own active rows in the nested groupings", () => {
    expect(rankDraggable("workspace_person", mine)).toBe(true);
    expect(rankDraggable("person_workspace", mine)).toBe(true);
  });
  test("in every grouping, Workspace and None included; never a teammate's, a past or a sleeping row", () => {
    expect(rankDraggable("workspace", mine)).toBe(true);
    expect(rankDraggable("none", mine)).toBe(true);
    expect(rankDraggable("workspace_person", row({ user_id: "ashot" }))).toBe(false);
    expect(rankDraggable("workspace_person", row({ status: "done" }))).toBe(false);
    expect(rankDraggable("none", row({ snoozed_until: Date.now() + 60_000 }))).toBe(false);
    expect(rankDraggable("none", row({ snoozed_until: Date.now() - 60_000 }))).toBe(true);
  });
});

describe("the Sleeping fold", () => {
  const soon = Date.now() + 3_600_000;
  const later = Date.now() + 7_200_000;
  const rows = [
    row({ short_id: "a", person_pos: 1 }),
    row({ short_id: "b", person_pos: 2, snoozed_until: later }),
    row({ short_id: "c", person_pos: 3, snoozed_until: soon }),
    row({ short_id: "d", person_pos: 4 }),
    row({ short_id: "e", status: "set_aside" }),
    row({ short_id: "f", person_pos: 5, snoozed_until: Date.now() - 1 }),
  ];
  test("a sleeping row leaves the ranked list for its group's Sleeping fold, soonest to wake first, keyed above Stashed", () => {
    const o = opts();
    const items = sectionItems(buildSections(rows, o), { headings: false, people: false });
    expect(items.map((i) => (i.kind === "past" ? `${i.key}:${i.fold}:${ids(i.rows).join(",")}` : i.key))).toEqual([
      "a", "d", "f", "ws:team:codecast/person:u-me/sleeping:sleeping:c,b", "ws:team:codecast/person:u-me/past:stashed:e",
    ]);
    // Every grouping folds it the same way.
    for (const groupBy of ["workspace", "none"]) {
      const flat = sectionItems(buildSections([...rows, row({ short_id: "t1", user_id: "ashot", rank: 1 })], opts({ groupBy })), { headings: false, people: true });
      expect(flat.filter((i) => i.kind === "past").map((i) => (i.kind === "past" ? i.fold : ""))).toEqual(["sleeping", "stashed"]);
    }
    // It counts as no open priority.
    expect(visibleCount(rows, [])).toBe(3);
  });
  test("a status filter lists it with the rest, unfolded", () => {
    const items = sectionItems(buildSections(rows, { ...opts(), filters: { ...DEFAULT_FILTERS, statuses: ["active"] } }), { headings: false, people: false });
    expect(items.every((i) => i.kind === "row")).toBe(true);
    expect(items.map((i) => i.key).sort()).toEqual(["a", "b", "c", "d", "f"]);
  });
});

describe("sectionItems: one flat keyed list", () => {
  const items = (groupBy: string, hidden: string[] = [], rows = ROWS) => {
    const o = opts({ groupBy, hidden });
    const controls = pageControls(rows, o);
    return sectionItems(buildSections(rows, o), { headings: controls.showSectionHeadings, people: controls.showGroupBy });
  };
  const said = (list: SectionItem[]) => list.map((i) =>
    i.kind === "heading" ? `${i.level === "section" ? "#" : "-"} ${i.key}${i.count != null ? ` ${i.count}` : ""}`
    : i.kind === "past" ? `${i.key} [${i.under.join(" ")}] ${i.rows.length}`
    : `${i.key}${i.face ? " @" : ""} [${i.under.join(" ")}]`);

  test("Workspace, then person: ws: headings, person groups nested under them, each fold keyed by its group", () => {
    expect(said(items("workspace_person", ["team:alpha", `user:${ME}`]))).toEqual([
      "# ws:team:union 2", "- ws:team:union/person:u-me", "me-u1 [ws:team:union ws:team:union/person:u-me]",
      "- ws:team:union/person:ashot", "ash-u1 [ws:team:union ws:team:union/person:ashot]",
      "# ws:team:codecast 6",
      "- ws:team:codecast/person:u-me", "me-c1 [ws:team:codecast ws:team:codecast/person:u-me]", "me-c2 [ws:team:codecast ws:team:codecast/person:u-me]", "me-c3 [ws:team:codecast ws:team:codecast/person:u-me]",
      "ws:team:codecast/person:u-me/past [ws:team:codecast ws:team:codecast/person:u-me] 2",
      "- ws:team:codecast/person:ashot", "ash-c1 [ws:team:codecast ws:team:codecast/person:ashot]", "ash-c2 [ws:team:codecast ws:team:codecast/person:ashot]",
      "- ws:team:codecast/person:Zoe", "zoe-c1 [ws:team:codecast ws:team:codecast/person:Zoe]",
    ]);
  });

  test("Person, then workspace: person: sections, ws: groups inside; heading marks are the person's face and the workspace", () => {
    const list = items("person_workspace", ["team:alpha", `user:${ME}`]);
    expect(said(list)).toEqual([
      "# person:u-me 4", "- person:u-me/ws:team:union", "me-u1 [person:u-me person:u-me/ws:team:union]",
      "- person:u-me/ws:team:codecast", "me-c1 [person:u-me person:u-me/ws:team:codecast]", "me-c2 [person:u-me person:u-me/ws:team:codecast]", "me-c3 [person:u-me person:u-me/ws:team:codecast]",
      "person:u-me/ws:team:codecast/past [person:u-me person:u-me/ws:team:codecast] 2",
      "# person:ashot 3", "- person:ashot/ws:team:union", "ash-u1 [person:ashot person:ashot/ws:team:union]",
      "- person:ashot/ws:team:codecast", "ash-c1 [person:ashot person:ashot/ws:team:codecast]", "ash-c2 [person:ashot person:ashot/ws:team:codecast]",
      "# person:Zoe 1", "- person:Zoe/ws:team:codecast", "zoe-c1 [person:Zoe person:Zoe/ws:team:codecast]",
    ]);
    expect(list[0]).toMatchObject({ mark: { face: { owner: "Jason" } }, name: "You" });
    expect(list[1]).toMatchObject({ mark: { workspace: "team:union" }, name: "union" });
  });

  test("Workspace grouping: every row and fold carries the face, under its workspace heading", () => {
    expect(said(items("workspace", ["team:alpha", `user:${ME}`, "team:union"]))).toEqual([
      "me-c1 @ []", "ash-c1 @ []", "zoe-c1 @ []", "me-c2 @ []", "ash-c2 @ []", "me-c3 @ []", "ws:team:codecast/past [] 2",
    ]);
  });

  test("None: no headings, every row carries the face, one fold of the past", () => {
    const list = items("none", ["team:alpha", `user:${ME}`]);
    expect(list.some((i) => i.kind === "heading")).toBe(false);
    expect(said(list)).toEqual([
      "me-u1 @ []", "ash-u1 @ []", "ash-c1 @ []", "zoe-c1 @ []", "me-c1 @ []", "ash-c2 @ []", "me-c2 @ []", "me-c3 @ []", "all/past [] 2",
    ]);
  });

  test("a row keeps its key across groupings, so it keeps its identity; folded rows are in itemRows", () => {
    const keys = (list: SectionItem[]) => list.filter((i) => i.kind === "row").map((i) => i.key).sort();
    expect(keys(items("workspace_person"))).toEqual(keys(items("person_workspace")));
    expect(keys(items("workspace"))).toEqual(keys(items("workspace_person")));
    expect(keys(items("none"))).toEqual(keys(items("workspace_person")));
    expect(itemRows(items("workspace")).map((r) => r.short_id).sort()).toEqual(ids(ROWS.filter((r) => r.status !== "merged" && r.status !== "done")).sort());
  });

  test("the viewer alone in one workspace: no heading, rows under nothing", () => {
    expect(said(items("workspace_person", [], ROWS.filter((r) => r.mine && r.workspace === "team:alpha")))).toEqual(["me-a1 []"]);
  });
});

describe("filters and sorts (lib/priorityFilters)", () => {
  const F = (over: Partial<PriorityFilters> = {}): PriorityFilters => ({ ...DEFAULT_FILTERS, ...over });
  const withView = (groupBy: string, view: SectionView, hidden: string[] = []) => buildSections(ROWS, { ...opts({ groupBy, hidden }), ...view });

  test("filtered rows first: a workspace or person left with nothing has no section or group", () => {
    const s = withView("workspace_person", { filters: F({ people: ["ashot"] }) });
    if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
    expect(s.sections.map((x) => x.key)).toEqual(["team:union", "team:codecast"]);
    expect(s.sections.map((x) => x.people.map((p) => p.owner))).toEqual([["ashot"], ["ashot"]]);
    // No status filter: the fold keeps the person's past rows that pass (their done one is the timeline's).
    expect(ids(s.sections[1].people[0].past)).toEqual([]);
  });

  test("the grouping is chosen over the chips' rows, so filtering to one person keeps it", () => {
    expect(withView("workspace", { filters: F({ people: [ME] }) }).groupBy).toBe("workspace");
  });

  test("a status filter lists every matching row, open by rank first then the past order, and drops the fold; Completed stays in the timeline", () => {
    const s = withView("workspace_person", { filters: F({ statuses: ["active", "completed", "quiet"] }) });
    if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
    const me = s.sections.find((x) => x.key === "team:codecast")!.people[0];
    expect(ids(me.active)).toEqual(["me-c1", "me-c2", "me-c3", "me-cquiet"]);
    expect(me.past).toEqual([]);
    const w = withView("workspace", { filters: F({ statuses: ["active", "completed"] }) });
    if (w.groupBy !== "workspace") throw new Error(w.groupBy);
    expect(ranked(w.sections.find((x) => x.key === "team:codecast")!.active)).toEqual(["me-c1#1", "ash-c1#1", "zoe-c1#1", "me-c2#2", "ash-c2#2", "me-c3#3"]);
    expect(w.sections.every((x) => x.past.length === 0)).toBe(true);
  });

  test("a sort other than rank orders each group's list; the rank shown stays the owner's", () => {
    const at: Record<string, number> = { "me-c1": 1, "me-c2": 3, "me-c3": 2, "ash-c1": 5, "ash-c2": 9, "zoe-c1": 7 };
    const rows = ROWS.map((r) => ({ ...r, last_active_at: at[r.short_id] ?? 0 }));
    const s = buildSections(rows, { ...opts(), sort: "recent" });
    if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
    const codecast = s.sections.find((x) => x.key === "team:codecast")!;
    expect(codecast.people.map((p) => ids(p.active))).toEqual([["me-c2", "me-c3", "me-c1"], ["ash-c2", "ash-c1"], ["zoe-c1"]]);
    // In Workspace grouping the whole section sorts by the key, no interleave by rank.
    const w = buildSections(rows, { ...opts({ groupBy: "workspace" }), sort: "recent" });
    if (w.groupBy !== "workspace") throw new Error(w.groupBy);
    expect(ranked(w.sections.find((x) => x.key === "team:codecast")!.active)).toEqual(["ash-c2#2", "zoe-c1#1", "ash-c1#1", "me-c2#null", "me-c3#null", "me-c1#null"]);
  });

  test("drag to rank only under rank sort with no status filter", () => {
    const mine = row({});
    expect(rankDraggable("workspace_person", mine, { sort: "rank", filters: F({ people: [ME] }) })).toBe(true);
    expect(rankDraggable("workspace_person", mine, { sort: "recent" })).toBe(false);
    expect(rankDraggable("workspace_person", mine, { filters: F({ statuses: ["active"] }) })).toBe(false);
  });

  test("chips count what the filters would list in each workspace", () => {
    expect(pageControls(ROWS, { ...opts(), workspaceCounts: { "team:codecast": 2 } }).workspaces.find((w) => w.key === "team:codecast")!.count).toBe(2);
  });
});

describe("a done priority", () => {
  const rows = [
    row({ short_id: "o1", person_pos: 1 }),
    row({ short_id: "c2", person_pos: 2, status: "done", done_at: 5, counts: { critical_done: 2, critical_total: 2 } }),
    row({ short_id: "o3", person_pos: 3 }),
  ];

  test("leaves its owner's ranked list and the counts for the Completed timeline, whatever place it held", () => {
    const s = buildSections(rows, opts());
    if (s.groupBy !== "workspace_person") throw new Error(s.groupBy);
    expect(ids(s.sections[0].people[0].active)).toEqual(["o1", "o3"]);
    expect(s.sections[0].people[0].past).toEqual([]);
    expect(visibleCount(rows, [])).toBe(2);
    expect(pageControls(rows, opts()).workspaces[0].count).toBe(2);
  });
});
