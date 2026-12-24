import { describe, expect, test } from "bun:test";
import {
  CODECAST_TRACKER, compareTrackers, mixesTrackers, parseTrackerFilter, tasksForTracker, trackerCounts, trackerOf, trackerScopeNoun, trackerScopeOf, trackerScopes, usedTrackers,
} from "../taskTracker";

const ORDER = ["github", "linear", "kaneo"];
const own = { id: "own" };
const gh = (repo: string, source_id?: string) => ({ id: `gh-${repo}`, external: { provider: "github", repo, source_id } });
const lin = (team_key: string, source_id?: string) => ({ id: `lin-${team_key}`, external: { provider: "linear", team_key, source_id } });

describe("which tracker a task is in", () => {
  test("a task with no external is codecast's own; a synced one is its provider's", () => {
    expect(trackerOf(own)).toBe(CODECAST_TRACKER);
    expect(trackerOf(gh("a/b"))).toBe("github");
    expect(trackerOf({ external: null })).toBe(CODECAST_TRACKER);
  });

  test("the container is the source, else the repo, team or project the row records", () => {
    expect(trackerScopeOf(gh("a/b", "src1"))).toBe("src1");
    expect(trackerScopeOf(gh("a/b"))).toBe("a/b");
    expect(trackerScopeOf(lin("ENG"))).toBe("ENG");
    expect(trackerScopeOf({ external: { provider: "kaneo", project_id: "p9" } })).toBe("p9");
    expect(trackerScopeOf({ external: { provider: "kaneo" } })).toBe("");
    expect(trackerScopeOf(own)).toBe("");
  });
});

describe("the Tracker filter", () => {
  const rows = [own, gh("a/b", "s1"), gh("c/d", "s2"), lin("ENG", "s3")];

  test("no pick keeps every row, the same array", () => {
    expect(tasksForTracker(rows, "")).toBe(rows);
  });

  test("several can be picked", () => {
    expect(tasksForTracker(rows, "codecast,linear")).toEqual([own, rows[3]]);
  });

  test("one narrows to a container, and the narrowing only applies to a single pick", () => {
    expect(tasksForTracker(rows, "github", "s2")).toEqual([rows[2]]);
    expect(tasksForTracker(rows, "github,linear", "s2")).toEqual([rows[1], rows[2], rows[3]]);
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
    { _id: "s1", provider: "github", kind: "github_repo", name: "acme/api" },
    { _id: "s2", provider: "github", kind: "github_repo", name: "acme/web" },
    { _id: "s3", provider: "linear", kind: "linear_team", name: "Engineering" },
    { _id: "s4", provider: "linear", kind: "linear_project", name: "Launch" },
  ];

  test("named by the source, sorted, and a source with no row still lists", () => {
    const rows = [gh("acme/web", "s2")];
    expect(trackerScopes(rows, sources, "github")).toEqual([
      { key: "s1", label: "acme/api" },
      { key: "s2", label: "acme/web" },
    ]);
  });

  test("a row whose source is gone lists under what the row itself records", () => {
    expect(trackerScopes([gh("old/repo", "gone")], [], "github")).toEqual([{ key: "gone", label: "old/repo" }]);
  });

  test("codecast has no containers", () => {
    expect(trackerScopes([own], sources, CODECAST_TRACKER)).toEqual([]);
  });

  test("the container's noun follows the source kinds", () => {
    expect(trackerScopeNoun(sources, "github")).toBe("Repository");
    expect(trackerScopeNoun(sources, "linear")).toBe("Source");
    expect(trackerScopeNoun(sources.slice(2, 3), "linear")).toBe("Team");
    expect(trackerScopeNoun([{ provider: "kaneo", kind: "kaneo_project" }], "kaneo")).toBe("Project");
  });
});
