import { describe, expect, test } from "bun:test";
import { resolveLocalDestination, sameOrigin } from "./io.js";
import { isWriteConflict } from "../cliHttp.js";

// Where a session coming back from the cloud lands, and how two origins are
// judged to be one repository. Pure functions; the SSH/git around them are
// exercised live.

describe("sameOrigin", () => {
  test("protocol, user, .git and case do not matter", () => {
    expect(sameOrigin("git@github.com:acme/repo.git", "https://github.com/acme/repo")).toBe(true);
    expect(sameOrigin("ssh://git@github.com/acme/repo.git", "GitHub.com/Acme/Repo/")).toBe(true);
    expect(sameOrigin("git@github.com:acme/repo.git", "git@github.com:acme/other.git")).toBe(false);
    expect(sameOrigin(null, "x")).toBe(false);
    expect(sameOrigin("x", undefined)).toBe(false);
  });
});

describe("resolveLocalDestination", () => {
  const exists = (paths: string[]) => (p: string) => paths.includes(p);
  const roots = [
    { root: "/Users/me/src/other", origin: "git@github.com:acme/other.git" },
    { root: "/Users/me/src/repo", origin: "git@github.com:acme/repo.git" },
  ];

  const rootsOf = (list: typeof roots) => ({
    localRoots: list.map((r) => r.root),
    originOf: (root: string) => list.find((r) => r.root === root)?.origin ?? null,
  });

  // ~/src held 241 folders on 2026-12-26: a git call for each, one at a time, kept a stopped session waiting over four minutes.
  test("only the folder named like the repo is asked for its origin when it is the one", () => {
    const many = [...Array.from({ length: 200 }, (_, i) => ({ root: `/Users/me/src/p${i}`, origin: `git@github.com:acme/p${i}.git` })), ...roots];
    const asked: string[] = [];
    const { localRoots, originOf } = rootsOf(many);
    const count = (root: string) => { asked.push(root); return originOf(root); };
    const at = { sessionId: "s", remoteCwd: "/home/ubuntu/src/repo", remoteOrigin: "git@github.com:acme/repo.git", worktreeName: null, localRoots, originOf: count };
    expect(resolveLocalDestination({ ...at, recordedLocalCwd: null, exists: exists([]) })).toEqual({ localCwd: "/Users/me/src/repo" });
    expect(asked).toEqual(["/Users/me/src/repo"]);
    asked.length = 0;
    resolveLocalDestination({ ...at, recordedLocalCwd: "/Users/me/src/repo", exists: exists(["/Users/me/src/repo"]) });
    expect(asked).toEqual([]);
  });

  test("a checkout with the right origin beats a same-named folder of another repository", () => {
    const local = [{ root: "/Users/me/src/repo", origin: "git@github.com:else/repo.git" }, { root: "/Users/me/src/mine", origin: "git@github.com:acme/repo.git" }];
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/src/repo/.codecast/worktrees/w", remoteOrigin: "git@github.com:acme/repo.git",
      worktreeName: "w", recordedLocalCwd: null, ...rootsOf(local), exists: exists([]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/mine/.codecast/worktrees/w", createIn: "/Users/me/src/mine" });
  });

  test("the path it left from wins when it still exists", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/a", remoteOrigin: null, worktreeName: null,
      recordedLocalCwd: "/Users/me/src/repo/.codecast/worktrees/a", ...rootsOf(roots),
      exists: exists(["/Users/me/src/repo/.codecast/worktrees/a"]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/.codecast/worktrees/a" });
  });

  test("a cloud-born worktree lands under the local checkout of the same origin, created if missing", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/repo/.codecast/worktrees/cloud-1a2b3c", remoteOrigin: "https://github.com/acme/repo",
      worktreeName: "cloud-1a2b3c", recordedLocalCwd: null, ...rootsOf(roots), exists: exists([]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/.codecast/worktrees/cloud-1a2b3c", createIn: "/Users/me/src/repo" });
  });

  test("an existing local worktree is reused, not recreated", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/repo/.codecast/worktrees/w", remoteOrigin: "git@github.com:acme/repo.git",
      worktreeName: "w", recordedLocalCwd: null, ...rootsOf(roots), exists: exists(["/Users/me/src/repo/.codecast/worktrees/w"]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/.codecast/worktrees/w" });
  });

  test("without an origin match the directory name decides", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/repo/.codecast/worktrees/w", remoteOrigin: null,
      worktreeName: null, recordedLocalCwd: null, localRoots: roots.map((r) => r.root), originOf: () => null, exists: exists([]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/.codecast/worktrees/w", createIn: "/Users/me/src/repo" });
  });

  test("a session in a subfolder of the host's main checkout lands in that subfolder of the checkout named like the repo", () => {
    const local = [{ root: "/Users/me/src/repo-wt-old", origin: "git@github.com:acme/repo.git" }, ...roots];
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/src/repo/server", remoteRoot: "/home/ubuntu/src/repo", remoteOrigin: "git@github.com:acme/repo.git",
      worktreeName: null, recordedLocalCwd: null, ...rootsOf(local), exists: exists([]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/server" });
  });

  test("a subfolder of a host worktree lands in the same subfolder of the local worktree, created at its top", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/src/repo/.codecast/worktrees/w/server", remoteRoot: "/home/ubuntu/src/repo/.codecast/worktrees/w", remoteOrigin: "git@github.com:acme/repo.git",
      worktreeName: "w", recordedLocalCwd: null, ...rootsOf(roots), exists: exists([]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/.codecast/worktrees/w/server", worktree: "/Users/me/src/repo/.codecast/worktrees/w", createIn: "/Users/me/src/repo" });
  });

  test("a host folder in no repository lands at the same place under this home, even inside a differently named repo", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/src/repo/server", remoteOrigin: null, worktreeName: null,
      recordedLocalCwd: null, ...rootsOf(roots), exists: exists(["/Users/me/src/repo/server"]),
      homes: { remote: "/home/ubuntu", local: "/Users/me" },
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/server" });
  });

  test("a session that ran in the host's home folder itself lands in this machine's home", () => {
    for (const remoteCwd of ["/home/ubuntu", "/home/ubuntu/"]) {
      const r = resolveLocalDestination({
        sessionId: "s", remoteCwd, remoteOrigin: null, worktreeName: null,
        recordedLocalCwd: null, ...rootsOf(roots), exists: exists([]),
        homes: { remote: "/home/ubuntu", local: "/Users/me" },
      });
      expect(r).toEqual({ localCwd: "/Users/me" });
    }
  });

  test("a host folder in no repository with no twin here still falls back to the name match", () => {
    expect(() => resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/src/repo/server", remoteOrigin: null, worktreeName: null,
      recordedLocalCwd: null, ...rootsOf(roots), exists: exists([]),
      homes: { remote: "/home/ubuntu", local: "/Users/me" },
    })).toThrow(/no local checkout of server/);
  });

  test("a session that ran in the host's main checkout comes back to the local root itself", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/repo", remoteOrigin: "git@github.com:acme/repo.git",
      worktreeName: null, recordedLocalCwd: null, ...rootsOf(roots), exists: exists(["/Users/me/src/repo"]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo" });
  });

  test("a worktree pushed whole by cast remote move (basename under the base dir) becomes a local worktree of its repo", () => {
    const r = resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/feature-x", remoteOrigin: "git@github.com:acme/repo.git",
      worktreeName: null, recordedLocalCwd: null, ...rootsOf(roots), exists: exists([]),
    });
    expect(r).toEqual({ localCwd: "/Users/me/src/repo/.codecast/worktrees/feature-x", createIn: "/Users/me/src/repo" });
  });

  test("no local checkout at all is a clear error", () => {
    expect(() => resolveLocalDestination({
      sessionId: "s", remoteCwd: "/home/ubuntu/work/unknown/.codecast/worktrees/w", remoteOrigin: "git@github.com:acme/unknown.git",
      worktreeName: "w", recordedLocalCwd: null, ...rootsOf(roots), exists: exists([]),
    })).toThrow(/no local checkout of git@github.com:acme\/unknown.git/);
  });
});

test("a lost optimistic-concurrency race is a write conflict worth sending again; other failures are not", () => {
  expect(isWriteConflict(new Error('{"code":"OptimisticConcurrencyControlFailure","message":"Documents read from or written to the \\"sync_heads\\" table changed"}'))).toBe(true);
  expect(isWriteConflict(new Error('Documents read from or written to the "sync_heads" table changed while this mutation was being run and on every subsequent retry'))).toBe(true);
  expect(isWriteConflict(new Error("row is queued"))).toBe(false);
});
