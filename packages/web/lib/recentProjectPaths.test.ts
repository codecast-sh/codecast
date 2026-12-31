import { describe, expect, test } from "bun:test";
import {
  browseProjectOrder,
  frequentProjectChips,
  mergeRecentProjectPaths,
  padWithMachineRoots,
  projectRootOf,
  recentProjectPathsFromSessionKeys,
  recentProjectPathsFromSessions,
  recentProjectSessionKey,
  recentProjectSessionKeys,
  rootHolder,
} from "./recentProjectPaths";
import { deepestRootHolding } from "@codecast/shared/contracts";

describe("recentProjectPathsFromSessions", () => {
  test("recovers and ranks the current user's recent folders", () => {
    expect(recentProjectPathsFromSessions([
      { user_id: "me", project_path: "/Users/me/dev/codecast", updated_at: 10 },
      { user_id: "me", project_path: "/Users/me/dev/union/union-mobile", updated_at: 30 },
      { user_id: "me", git_root: "/Users/me/dev/codecast", updated_at: 20 },
      { user_id: "teammate", project_path: "/Users/them/private", updated_at: 99 },
    ], "me")).toEqual([
      { path: "/Users/me/dev/union/union-mobile", count: 1, lastActive: 30 },
      { path: "/Users/me/dev/codecast", count: 2, lastActive: 20 },
    ]);
  });

  test("drops home, temp, and foreign-user rows", () => {
    expect(recentProjectPathsFromSessions([
      { user_id: "me", project_path: "/Users/me", updated_at: 30 },
      { user_id: "me", project_path: "/private/tmp/test", updated_at: 20 },
      { user_id: "them", project_path: "/Users/them/dev/app", updated_at: 10 },
    ], "me")).toEqual([]);
  });
});

describe("mergeRecentProjectPaths", () => {
  test("local sessions including workers cannot outrank personal counts", () => {
    const local = [{ path: "/local/worker", count: 50, lastActive: 30 }];
    const merged = mergeRecentProjectPaths([{ path: "/server/mine", count: 6, lastActive: 20 }], local);
    expect(merged.map((p) => p.path)).toEqual(["/server/mine", "/local/worker"]);
    expect(frequentProjectChips(merged).map((p) => p.path)).toEqual(["/server/mine"]);
    expect(mergeRecentProjectPaths([], local)).toEqual(local);
  });

  test("preserves server ranking and appends missing local paths", () => {
    expect(mergeRecentProjectPaths(
      [{ path: "/server/a", count: 2, lastActive: 20 }],
      [
        { path: "/local/b", count: 1, lastActive: 30 },
        { path: "/server/a", count: 1, lastActive: 10 },
      ],
    ).map((project) => project.path)).toEqual(["/server/a", "/local/b"]);
  });
});

describe("frequentProjectChips", () => {
  const projects = [
    { path: "/dev/rarely", count: 1, lastActive: 90 },
    { path: "/dev/daily", count: 30, lastActive: 80 },
    { path: "/dev/sometimes", count: 5, lastActive: 70 },
    { path: "/dev/weekly", count: 12, lastActive: 60 },
    { path: "/dev/often", count: 20, lastActive: 50 },
    { path: "/roots/unused", count: 0, lastActive: 0, suggested: true },
  ];

  test("caps at 4 most-used and never includes suggestions", () => {
    expect(frequentProjectChips(projects).map((p) => p.path)).toEqual([
      "/dev/daily",
      "/dev/often",
      "/dev/weekly",
      "/dev/sometimes",
    ]);
  });

  test("ranks the selected checkout with the four most used alternatives", () => {
    expect(frequentProjectChips(projects, "/local/weekly").map((p) => p.path)).toEqual([
      "/dev/daily", "/dev/often", "/local/weekly", "/dev/sometimes", "/dev/rarely",
    ]);
    expect(frequentProjectChips(projects, "/local/new").map((p) => p.path)).toEqual([
      "/dev/daily", "/dev/often", "/dev/weekly", "/dev/sometimes", "/local/new",
    ]);
  });

  test("selection preserves the order of equal counts", () => {
    const tied = projects.slice(0, 2).map((p) => ({ ...p, count: 16 }));
    expect(frequentProjectChips(tied, tied[0].path)).toEqual(tied);
  });

  test("recent activity outweighs a small usage gap while frequent projects beat one-offs", () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const older = { path: "/dev/older", count: 10, lastActive: week };
    const active = { path: "/dev/active", count: 6, lastActive: 2 * week };
    const once = { path: "/dev/once", count: 1, lastActive: 2 * week + 1000 };
    expect(frequentProjectChips([older, once, active], older.path)).toEqual([active, older, once]);
  });

  test("returns fewer chips when there is less real usage", () => {
    expect(frequentProjectChips([
      { path: "/roots/a", count: 0, lastActive: 0, suggested: true },
      { path: "/dev/one", count: 2, lastActive: 10 },
    ]).map((p) => p.path)).toEqual(["/dev/one"]);
  });

  test("leaves out a folder only agents started sessions in", () => {
    expect(frequentProjectChips([
      { path: "/dev/agents-only", count: 0, lastActive: 99 },
      { path: "/dev/mine", count: 3, lastActive: 10 },
    ]).map((p) => p.path)).toEqual(["/dev/mine"]);
  });
});

describe("browseProjectOrder", () => {
  test("keeps used folders first and groups suggestions at the tail", () => {
    expect(browseProjectOrder([
      { path: "/roots/a", suggested: true },
      { path: "/dev/x" },
      { path: "/roots/b", suggested: true },
      { path: "/dev/y" },
    ]).map((p) => p.path)).toEqual(["/dev/x", "/dev/y", "/roots/a", "/roots/b"]);
  });
});

describe("recentProjectSessionKey", () => {
  test("stays stable across heartbeat updates within a minute", () => {
    const before = recentProjectSessionKey({ user_id: "me", project_path: "/repo", updated_at: 120_001 });
    const after = recentProjectSessionKey({ user_id: "me", project_path: "/repo", updated_at: 179_999 });
    expect(after).toBe(before);
    expect(recentProjectPathsFromSessionKeys([after], "me")[0]?.path).toBe("/repo");
  });
});

describe("folding sessions into projects", () => {
  const roots = ["/Users/me/src/video-runs", "/Users/me/src/video", "/Users/me/src/union-mobile", "/Users/me/src/codecast"];

  test("worktrees fold into their repository", () => {
    expect(projectRootOf("/Users/me/src/union-mobile/.git/worktrees/union-mobile-ct91614")).toBe("/Users/me/src/union-mobile");
    expect(projectRootOf("/Users/me/src/union-mobile/.git/cast-line/r1/packages/app")).toBe("/Users/me/src/union-mobile");
    expect(projectRootOf("/Users/me/src/codecast/.codecast/worktrees/wt1")).toBe("/Users/me/src/codecast");
  });

  test("a plain subfolder counts toward the machine's project folder holding it", () => {
    expect(projectRootOf("/Users/me/src/video-runs/gen-04", roots)).toBe("/Users/me/src/video-runs");
    expect(projectRootOf("/Users/me/src/video/projects/x/w49-climate-3", roots)).toBe("/Users/me/src/video");
    expect(projectRootOf("/Users/me/Desktop/scratch", roots)).toBe("/Users/me/Desktop/scratch");
  });

  test("loaded sessions tally into those projects", () => {
    expect(recentProjectPathsFromSessions([
      { user_id: "me", project_path: "/Users/me/src/video-runs/gen-04", updated_at: 10 },
      { user_id: "me", project_path: "/Users/me/src/video-runs/gen-05", updated_at: 20 },
      { user_id: "me", project_path: "/Users/me/src/codecast/packages/web", updated_at: 5 },
      { user_id: "me", git_root: "/Users/me/src/codecast/.git/cast-line/r2", updated_at: 6 },
    ], "me", roots)).toEqual([
      { path: "/Users/me/src/video-runs", count: 2, lastActive: 20 },
      { path: "/Users/me/src/codecast", count: 2, lastActive: 6 },
    ]);
  });
});

describe("padWithMachineRoots", () => {
  test("adds every machine's unused project folders once by name, after the ranked list", () => {
    const ranked = [{ path: "/Users/me/src/codecast", count: 4, lastActive: 9 }];
    const out = padWithMachineRoots(ranked, [
      { local_project_roots: ["/Users/me/src/codecast", "/Users/me/src/zeta", "/Users/me/src/alpha"] },
      { local_project_roots: ["/home/ubuntu/work/codecast", "/home/ubuntu/work/alpha", "/home/ubuntu/work/beta"] },
    ]);
    expect(out.map((p) => p.path)).toEqual(["/Users/me/src/codecast", "/Users/me/src/alpha", "/home/ubuntu/work/beta", "/Users/me/src/zeta"]);
    expect(out.slice(1).every((p) => p.suggested && p.count === 0)).toBe(true);
  });

  test("returns the list itself when there is nothing to add", () => {
    const ranked = [{ path: "/Users/me/src/codecast", count: 4, lastActive: 9 }];
    expect(padWithMachineRoots(ranked, [{ local_project_roots: ["/Users/me/src/codecast"] }])).toBe(ranked);
  });
});

describe("recentProjectSessionKeys", () => {
  test("returns the same array for the same collection and re-keys only changed rows", () => {
    const a = { user_id: "me", project_path: "/a", updated_at: 60_000 };
    const b = { user_id: "me", project_path: "/b", updated_at: 60_000 };
    const first = { a, b };
    const keys = recentProjectSessionKeys(first);
    expect(recentProjectSessionKeys(first)).toBe(keys);
    const moved = { ...b, project_path: "/c" };
    const next = recentProjectSessionKeys({ a, b: moved });
    expect(next).not.toBe(keys);
    expect(next[0]).toBe(keys[0]);
    expect(next[1]).toBe(recentProjectSessionKey(moved));
  });
});

describe("rootHolder", () => {
  test("finds the same root deepestRootHolding does", () => {
    const roots = ["/Users/me/src/video", "/Users/me/src/video-runs/", "/Users/me/src", "~/work", "rel/dir", ""];
    const holder = rootHolder(roots);
    for (const path of [
      "/Users/me/src/video/a/b", "/Users/me/src/video-runs/gen-04", "/Users/me/src/video", "/Users/me/src/videox",
      "/Users/me/src/", "/Users/me", "/", "", "~/work/x", "~/workx", "rel/dir/y", "rel", "/tmp/x",
    ]) expect(holder(path)).toBe(deepestRootHolding(path, roots));
    expect(rootHolder([])("/Users/me/src")).toBeNull();
  });

  // The phone's new-session sheet refolds every loaded session whenever one
  // crosses a minute; against every root it froze the sheet for seconds.
  test("folding thousands of sessions against a thousand roots stays fast", () => {
    const roots = Array.from({ length: 1500 }, (_, i) => `/Users/me/src/repo-${i}`);
    const sessions = Array.from({ length: 5000 }, (_, i) => ({
      user_id: "me", project_path: `/Users/me/src/repo-${(i * 7919) % 1500}/pkg/${i % 3}`, updated_at: i,
    }));
    const t = performance.now();
    const out = recentProjectPathsFromSessions(sessions, "me", roots);
    expect(performance.now() - t).toBeLessThan(150);
    expect(out).toHaveLength(1500);
    expect(out[0]).toEqual({ path: `/Users/me/src/repo-${(4999 * 7919) % 1500}`, count: expect.any(Number), lastActive: 4999 });
  });
});
