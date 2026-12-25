import { describe, expect, test } from "bun:test";
import {
  CODECAST_TRACKER, compareTrackers, keepsTrackerScope, mixesTrackers, parseTrackerFilter, rowTrackerMarks, tasksForTracker, trackerCounts, trackerOf, trackerScopeCounts, trackerScopeNoun, trackerScopes, trackerScopesOf, unlistedPlaceLabel, usedTrackers,
} from "../taskTracker";

const ORDER = ["github", "linear", "kaneo"];
const own = { id: "own" };
const gh = (repo: string) => ({ id: `gh-${repo}`, external: { provider: "github", repo } });
const lin = (team_key: string, project_id?: string) => ({ id: `lin-${team_key}`, external: { provider: "linear", team_key, team_id: `t-${team_key}`, project_id } });

describe("which tracker a task is in", () => {
  test("a task with no external is codecast's own; a synced one is its provider's", () => {
    expect(trackerOf(own)).toBe(CODECAST_TRACKER);
    expect(trackerOf(gh("a/b"))).toBe("github");
    expect(trackerOf({ external: null })).toBe(CODECAST_TRACKER);
  });

  test("its places are the repo, or the project and team, that the row records", () => {
    expect(trackerScopesOf(gh("a/b"))).toEqual(["a/b"]);
    expect(trackerScopesOf(lin("ENG", "p1"))).toEqual(["p1", "t-ENG", "ENG"]);
    expect(trackerScopesOf({ external: { provider: "kaneo", project_id: "p9" } })).toEqual(["p9"]);
    expect(trackerScopesOf({ external: { provider: "kaneo" } })).toEqual([]);
    expect(trackerScopesOf(own)).toEqual([]);
  });
});

describe("the Tracker filter", () => {
  const rows = [own, gh("a/b"), gh("c/d"), lin("ENG", "p1")];

  test("no pick keeps every row, the same array", () => {
    expect(tasksForTracker(rows, "")).toBe(rows);
  });

  test("several can be picked", () => {
    expect(tasksForTracker(rows, "codecast,linear")).toEqual([own, rows[3]]);
  });

  test("one narrows to a container, and the narrowing only applies to a single pick", () => {
    expect(tasksForTracker(rows, "github", "c/d")).toEqual([rows[2]]);
    expect(tasksForTracker(rows, "github,linear", "c/d")).toEqual([rows[1], rows[2], rows[3]]);
  });

  test("a Linear issue is found under its project and under its team", () => {
    for (const place of ["p1", "t-ENG"]) expect(tasksForTracker(rows, "linear", place)).toEqual([rows[3]]);
    expect(trackerScopeCounts([rows[3], lin("ENG")], "linear")).toEqual({ p1: 1, "t-ENG": 2, ENG: 2 });
  });

  test("a value is a comma list", () => {
    expect(parseTrackerFilter("a,,b")).toEqual(["a", "b"]);
    expect(parseTrackerFilter(undefined)).toEqual([]);
  });
});

describe("which trackers a workspace uses", () => {
  test("none connected and no synced row: nothing, so the control is not drawn", () => {
    expect(usedTrackers([own, own], [], ORDER)).toEqual([]);
  });

  test("a source counts before any task has landed, and codecast comes first", () => {
    expect(usedTrackers([own], [{ provider: "linear" }], ORDER)).toEqual(["codecast", "linear"]);
  });

  test("a source that is gone while its tasks remain keeps its tracker", () => {
    expect(usedTrackers([own, gh("a/b")], [], ORDER)).toEqual(["codecast", "github"]);
  });

  test("follows the shared provider order, and a provider it does not know goes last by name", () => {
    expect(usedTrackers([lin("E"), gh("a/b"), { external: { provider: "zeta" } }, { external: { provider: "alpha" } }], [], ORDER)).toEqual(["codecast", "github", "linear", "alpha", "zeta"]);
    expect(compareTrackers(ORDER, "codecast", "github")).toBeLessThan(0);
  });

  test("a provider added to the shared list is offered with no other edit", () => {
    expect(usedTrackers([own], [{ provider: "jira" }], [...ORDER, "jira"])).toEqual(["codecast", "jira"]);
  });
});

describe("what a row draws and what the options say", () => {
  test("counts per tracker", () => {
    expect(trackerCounts([own, own, gh("a/b")])).toEqual({ codecast: 2, github: 1 });
  });

  test("a list mixes trackers only when its rows are in two of them", () => {
    expect(mixesTrackers([])).toBe(false);
    expect(mixesTrackers([own, own])).toBe(false);
    expect(mixesTrackers([gh("a/b"), gh("c/d")])).toBe(false);
    expect(mixesTrackers([own, gh("a/b")])).toBe(true);
  });
});

describe("the containers one tracker can narrow to", () => {
  const sources = [
    { external_id: "acme/api", provider: "github", kind: "github_repo", name: "acme/api" },
    { external_id: "acme/web", provider: "github", kind: "github_repo", name: "acme/web" },
    { external_id: "t-ENG", provider: "linear", kind: "linear_team", name: "Engineering" },
    { external_id: "p1", provider: "linear", kind: "linear_project", name: "Launch" },
  ];

  test("named by the source, sorted, and a source with no row still lists", () => {
    expect(trackerScopes([gh("acme/web")], sources, "github")).toEqual([
      { key: "acme/api", label: "acme/api" },
      { key: "acme/web", label: "acme/web" },
    ]);
  });

  test("a task of a listed place adds no second entry for it, however it was linked", () => {
    expect(trackerScopes([lin("ENG"), lin("ENG", "p1")], sources, "linear")).toEqual([
      { key: "t-ENG", label: "Engineering" },
      { key: "p1", label: "Launch" },
    ]);
  });

  test("a place keeps its key when its source is removed and connected again", () => {
    const again = sources.map((s) => ({ ...s, _id: "new" }));
    expect(trackerScopes([], again, "linear")).toEqual(trackerScopes([], sources, "linear"));
  });

  test("a row whose source is gone lists under what the row itself records", () => {
    expect(trackerScopes([gh("old/repo"), lin("OLD")], [], "github")).toEqual([{ key: "old/repo", label: "old/repo" }]);
    expect(trackerScopes([lin("OLD", "p7")], [], "linear")).toEqual([{ key: "OLD", label: "OLD" }]);
  });

  test("codecast has no containers", () => {
    expect(trackerScopes([own], sources, CODECAST_TRACKER)).toEqual([]);
  });

  test("the container's noun follows the source kinds", () => {
    expect(trackerScopeNoun(sources, "github")).toBe("Repository");
    expect(trackerScopeNoun(sources, "linear")).toBe("Place");
    expect(trackerScopeNoun([], "linear")).toBe("Place");
    expect(trackerScopeNoun(sources.slice(2, 3), "linear")).toBe("Team");
    expect(trackerScopeNoun([{ provider: "kaneo", kind: "kaneo_project" }], "kaneo")).toBe("Project");
  });

  test("a place no source names reads as its repository or team, and a project as a removed one, never as a raw id", () => {
    const id = "0b1c2d3e-aaaa-bbbb-cccc-0123456789ab";
    expect(unlistedPlaceLabel([], "github", "acme/api")).toBe("acme/api");
    expect(unlistedPlaceLabel([], "linear", "ENG")).toBe("ENG");
    expect(unlistedPlaceLabel([lin("eng", id)], "linear", "eng")).toBe("eng");
    expect(unlistedPlaceLabel([lin("ENG", id)], "linear", "t-ENG")).toBe("ENG");
    expect(unlistedPlaceLabel([lin("ENG", id)], "linear", id)).toBe("Removed project");
    expect(unlistedPlaceLabel([], "linear", id)).toBe("Removed project");
    const kaneo = { external: { provider: "kaneo", project_id: "k7f3q" } };
    expect(trackerScopes([kaneo], [], "kaneo")).toEqual([{ key: "k7f3q", label: "Removed project" }]);
  });
});

describe("what a change of the tracker pick does to the scope", () => {
  test("the scope stays only while the same one tracker is the only pick", () => {
    expect(keepsTrackerScope("github", "github")).toBe(true);
    expect(keepsTrackerScope("github", "github,linear")).toBe(false);
    expect(keepsTrackerScope("github", "linear")).toBe(false);
    expect(keepsTrackerScope("github", "")).toBe(false);
  });

  test("a scope cannot carry over from a wider pick or from none", () => {
    expect(keepsTrackerScope("github,linear", "github")).toBe(false);
    expect(keepsTrackerScope("", "github")).toBe(false);
  });
});

describe("whether rows name their tracker", () => {
  const rows = [own, gh("a/b")];

  test("a list that mixes trackers names every row's", () => {
    expect(rowTrackerMarks(rows, { grouped: false, picked: 0 })).toBe(true);
    expect(rowTrackerMarks(rows, { grouped: false, picked: 2 })).toBe(true);
  });

  test("grouped by tracker, or narrowed to one, no row does", () => {
    expect(rowTrackerMarks(rows, { grouped: true, picked: 0 })).toBe(false);
    expect(rowTrackerMarks(rows, { grouped: false, picked: 1 })).toBe(false);
  });

  test("a list of one tracker leaves its rows as they were", () => {
    expect(rowTrackerMarks([gh("a/b"), gh("c/d")], { grouped: false, picked: 0 })).toBeUndefined();
    expect(rowTrackerMarks([], { grouped: false, picked: 0 })).toBeUndefined();
  });
});
