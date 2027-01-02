import { expect, test } from "bun:test";
import { groupSyncSkipped, mirrorLaptops, repoNameOf, syncFetchable } from "./localMirror";

const now = 1_000_000;
const devices = [
  { device_id: "host", is_remote: true, last_seen: now, local_project_roots: ["/home/ubuntu/work/codecast"] },
  { device_id: "old-mac", last_seen: now - 10 * 60_000, local_project_roots: ["/Users/a/src/codecast"] },
  { device_id: "mac", last_seen: now - 1000, local_project_roots: ["/Users/a/src/codecast", "/Users/a/src/codecast/.codecast/worktrees/x", "/Users/a/src/other"] },
  { device_id: "seeder", last_seen: now - 2000, local_project_roots: ["/Users/b/code/codecast"] },
  { device_id: "no-repo", last_seen: now, local_project_roots: ["/Users/c/src/else"] },
];

test("the repo's name comes from the remote url, else the host checkout path", () => {
  expect(repoNameOf("git@github.com:codecast-sh/codecast.git", null)).toBe("codecast");
  expect(repoNameOf(null, "/home/ubuntu/work/codecast/.codecast/worktrees/cloud-1")).toBe("codecast");
});

test("laptops holding the repo, online first, the seeding laptop first among the online, never the host or a worktree root", () => {
  const conv = { git_remote_url: "https://github.com/codecast-sh/codecast", project_path: "/home/ubuntu/work/codecast/.codecast/worktrees/cloud-1", cloud_seed: { device_id: "seeder", laptop_root: "/Users/b/code/codecast" } };
  expect(mirrorLaptops(devices, conv, now, 120_000)).toEqual([
    { device_id: "seeder", root: "/Users/b/code/codecast", online: true },
    { device_id: "mac", root: "/Users/a/src/codecast", online: true },
    { device_id: "old-mac", root: "/Users/a/src/codecast", online: false },
  ]);
});

test("a credential file is named however many larger files stayed, and is never offered for fetching", () => {
  const key = { path: "packages/convex/.env.local", reason: "credential" as const };
  const films = Array.from({ length: 9 }, (_, i) => ({ path: `${i}.mp4`, reason: "media" as const, bytes: 1048576 * (i + 1) }));
  const g = groupSyncSkipped([...films, key]);
  expect(g.named.map((s) => s.path)).toEqual([key.path, "8.mp4", "7.mp4", "6.mp4", "5.mp4", "4.mp4", "3.mp4", "2.mp4"]);
  expect(g.more).toBe(2);
  expect([syncFetchable(films), syncFetchable([...films, key]), syncFetchable([key])]).toEqual(["all", "some", "none"]);
});
