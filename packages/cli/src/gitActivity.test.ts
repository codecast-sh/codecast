import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitActivityPass, GitActivityTailer, classifyHeadEntry, classifyRemoteEntry, parseReflogLine } from "./gitActivity.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const line = (action: string, message = "") => `${SHA_A} ${SHA_B} Tess Ter <t@t> 1788700000 -0400\t${action}${message ? `: ${message}` : ""}`;

describe("parseReflogLine and classification", () => {
  test("splits a reflog line into its parts", () => {
    expect(parseReflogLine(line("commit", "fix: the thing"))).toEqual({
      old_sha: SHA_A, new_sha: SHA_B, actor_name: "Tess Ter", actor_email: "t@t", at: 1788700000000, action: "commit", message: "fix: the thing",
    });
    expect(parseReflogLine("garbage")).toBeNull();
  });
  test("names the commands a reader cares about and drops the rest", () => {
    const kinds = (action: string, message = "") => classifyHeadEntry(parseReflogLine(line(action, message))!)?.kind ?? null;
    expect(kinds("commit", "x")).toBe("commit");
    expect(kinds("commit (initial)", "x")).toBe("commit");
    expect(kinds("commit (amend)", "x")).toBe("amend");
    expect(kinds("checkout", "moving from main to feature")).toBe("checkout");
    expect(kinds("merge origin/main", "Fast-forward")).toBe("merge");
    expect(kinds("pull", "Fast-forward")).toBe("pull");
    expect(kinds("pull --rebase origin main", "checkout something")).toBe("pull");
    expect(kinds("rebase (finish)", "returning to refs/heads/feature")).toBe("rebase");
    expect(kinds("rebase (pick)", "x")).toBeNull();
    expect(kinds("reset", "moving to HEAD~1")).toBe("reset");
    expect(kinds("cherry-pick", "x")).toBe("cherry_pick");
    expect(kinds("revert", "Revert x")).toBe("revert");
    expect(kinds("clone", "from git@github.com:a/b")).toBeNull();
  });
  test("a checkout carries both branches; a merge its source; a reset its target", () => {
    expect(classifyHeadEntry(parseReflogLine(line("checkout", "moving from main to feat/x"))!)).toMatchObject({ from_ref: "main", to_ref: "feat/x", ref: "feat/x" });
    expect(classifyHeadEntry(parseReflogLine(line("merge feat/x", "Merge made by the 'ort' strategy."))!)).toMatchObject({ kind: "merge", ref: "feat/x" });
    expect(classifyHeadEntry(parseReflogLine(line("reset", "moving to origin/main"))!)).toMatchObject({ kind: "reset", ref: "origin/main" });
  });
  test("a remote-tracking log counts pushes, not fetches", () => {
    expect(classifyRemoteEntry(parseReflogLine(line("update by push"))!, "main")).toMatchObject({ kind: "push", ref: "main" });
    expect(classifyRemoteEntry(parseReflogLine(line("fetch origin main", "fast-forward"))!, "main")).toBeNull();
  });
});

describe("GitActivityTailer", () => {
  let dir: string;
  const spies: Array<{ mockRestore(): void }> = [];
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=Tess Ter", ...args], { encoding: "utf-8" }).trim();
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitactivity-")); });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /** A checkout with one commit and an empty origin, not yet pushed. */
  const repoWithOrigin = () => {
    const remote = path.join(dir, "remote.git");
    const repo = path.join(dir, "repo");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "first");
    git(repo, "remote", "add", "origin", remote);
    return repo;
  };

  test("a private reader hands over declined and buffered pushes without its local events", async () => {
    const repo = repoWithOrigin();
    const other = path.join(dir, "shared");
    git(repo, "worktree", "add", "-q", "-b", "shared", other);
    const owners = new Map<string, Set<GitActivityTailer>>();
    const reader = new GitActivityTailer(repo);
    const next = new GitActivityTailer(other);
    await reader.init(undefined, owners);
    await next.init(undefined, owners);
    git(repo, "push", "-q", "origin", "main");
    const declined = await reader.poll();
    expect(declined.map(e => e.kind)).toEqual(["push"]);
    git(repo, "commit", "--allow-empty", "-qm", "private");
    git(repo, "push", "-q", "origin", "main");
    // The deadline wins, then the read finishes before the private reply.
    let read!: Promise<unknown>;
    class ExpiredPass extends GitActivityPass {
      override async wait<T>(work: Promise<T>): Promise<undefined> { read = work; return undefined; }
    }
    expect(await reader.poll(new ExpiredPass())).toEqual([]);
    await read;
    reader.release(owners);
    const handed = await next.poll();
    expect(handed.map(e => e.kind)).toEqual(["push", "push"]);
    expect(handed[0]).toEqual(declined[0]);
    expect(handed[1].old_sha).toBe(handed[0].new_sha);
    expect(next.conversationFor(handed[0], ["shared"])).toBeUndefined();
    expect(await next.poll()).toEqual([]);
    next.finishDelivery(handed, false);
    const retry = await next.poll();
    expect(retry).toEqual(handed);
    next.finishDelivery(retry, true);
    expect(await next.poll()).toEqual([]);
  });

  test("a removed worktree gives up the shared log before its pushes are sent", async () => {
    const repo = repoWithOrigin();
    const gone = path.join(dir, "gone");
    git(repo, "worktree", "add", "-q", "-b", "gone", gone);
    const owners = new Map<string, Set<GitActivityTailer>>();
    const first = new GitActivityTailer(gone);
    const live = new GitActivityTailer(repo);
    await first.init(undefined, owners);
    await live.init(undefined, owners);
    git(repo, "worktree", "remove", "--force", gone);
    git(repo, "commit", "--allow-empty", "-qm", "after");
    git(repo, "push", "-q", "origin", "main");
    expect(await first.poll()).toEqual([]);
    const events = await live.poll();
    expect(events.map(e => e.kind)).toEqual(["commit", "push"]);
    live.finishDelivery(events, true);
    git(repo, "commit", "--allow-empty", "-qm", "later");
    git(repo, "push", "-q", "origin", "main");
    expect((await live.poll()).map(e => e.kind)).toEqual(["commit", "push"]);
    // The sweep drops the removed worktree after the log has a new owner.
    live.release(owners);
    const back = new GitActivityTailer(repo);
    await back.init(undefined, owners);
    first.release(owners);
    expect([...owners.values()].map(peers => [...peers])).toEqual([[back]]);
  });

  test("a worktree added again at the same path is still counted and can read the shared log again", async () => {
    const repo = repoWithOrigin();
    const again = path.join(dir, "again");
    git(repo, "worktree", "add", "-q", "-b", "again", again);
    const owners = new Map<string, Set<GitActivityTailer>>();
    const a = new GitActivityTailer(again);
    const b = new GitActivityTailer(repo);
    await a.init(undefined, owners);
    await b.init(undefined, owners);
    const pushFromA = () => {
      git(again, "commit", "--allow-empty", "-qm", "work");
      git(again, "push", "-q", "origin", "again");
    };
    git(repo, "worktree", "remove", "--force", again);
    git(repo, "push", "-q", "origin", "main");
    await a.poll();
    const [moved] = await b.poll();
    expect(moved).toMatchObject({ kind: "push", ref: "main" });
    b.finishDelivery([moved], true);
    git(repo, "worktree", "add", "-q", again, "again");
    await a.poll();
    pushFromA();
    expect((await a.poll()).map(e => e.kind)).toEqual(["commit"]);
    const [push, ...rest] = await b.poll();
    expect(rest).toEqual([]);
    expect(push).toMatchObject({ kind: "push", ref: "again" });
    // Two checkouts are live, so the push is not the main checkout's session's.
    expect(b.conversationFor(push, ["main session"])).toBeUndefined();
    b.finishDelivery([push], true);
    b.release(owners);
    expect([...owners.values()].map(peers => [...peers])).toEqual([[a]]);
    pushFromA();
    const solo = await a.poll();
    expect(solo.map(e => e.kind)).toEqual(["commit", "push"]);
    expect(a.conversationFor(solo[1], ["session"])).toBe("session");
  });

  test("a failed stat of a folder that is still there does not move the reader role", async () => {
    const repo = repoWithOrigin();
    const other = path.join(dir, "busy");
    git(repo, "worktree", "add", "-q", "-b", "busy", other);
    const owners = new Map<string, Set<GitActivityTailer>>();
    const a = new GitActivityTailer(other);
    const b = new GitActivityTailer(repo);
    await a.init(undefined, owners);
    await b.init(undefined, owners);
    git(repo, "push", "-q", "origin", "main");
    const stat = fs.promises.stat;
    let failed = 0;
    spies.push(spyOn(fs.promises, "stat").mockImplementation(((target: fs.PathLike, ...rest: []) => {
      if (target !== other) return stat(target, ...rest);
      failed++;
      return Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" }));
    }) as typeof stat));
    expect((await a.poll()).map(e => e.kind)).toEqual(["push"]);
    expect(failed).toBeGreaterThan(0);
    expect([...owners.values()].map(peers => [...peers])).toEqual([[a, b]]);
  });

  test("when every folder is gone the reader still hands back the pushes", async () => {
    const repo = repoWithOrigin();
    const roots = ["one", "two"].map(name => path.join(dir, name));
    const owners = new Map<string, Set<GitActivityTailer>>();
    const tailers = roots.map(root => new GitActivityTailer(root));
    for (const [i, root] of roots.entries()) {
      git(repo, "worktree", "add", "-q", "-b", path.basename(root), root);
      await tailers[i].init(undefined, owners);
    }
    git(roots[0], "push", "-q", "origin", "one");
    for (const root of roots) git(repo, "worktree", "remove", "--force", root);
    const events = [];
    for (const tailer of [...tailers, ...tailers]) events.push(...await tailer.poll());
    expect(events.map(e => e.kind)).toEqual(["push"]);
  });

  /** Makes every listing of the remote logs outlast the passes `pollPastDeadline` uses. */
  const slowListing = () => {
    const readdir = fs.promises.readdir;
    spies.push(spyOn(fs.promises, "readdir").mockImplementation(((p: unknown, ...args: unknown[]) => new Promise((r) => setTimeout(r, 400)).then(() => (readdir as any)(p, ...args))) as any));
  };
  /** A poll whose read uses up the deadline, and then the end of that read. */
  const pollPastDeadline = async (tailer: GitActivityTailer) => {
    let read: Promise<unknown> | undefined;
    class RecordingPass extends GitActivityPass {
      override wait<T>(work: Promise<T>): Promise<T | undefined> { read ??= work; return super.wait(work); }
    }
    const events = await tailer.poll(new RecordingPass(200));
    await read;
    return events.map(e => e.kind);
  };

  for (const [folder, delay] of [["slow", 20], ["silent", 60_000]] as const) {
    test(`a read that uses up every deadline holds a push back for one poll only, with a ${folder} folder`, async () => {
      const repo = repoWithOrigin();
      const other = path.join(dir, "other");
      git(repo, "worktree", "add", "-q", "-b", "other", other);
      const owners = new Map<string, Set<GitActivityTailer>>();
      const reader = new GitActivityTailer(repo);
      await reader.init(undefined, owners);
      await new GitActivityTailer(other).init(undefined, owners);
      git(repo, "push", "-q", "origin", "main");
      slowListing();
      const stat = fs.promises.stat;
      spies.push(spyOn(fs.promises, "stat").mockImplementation(((target: fs.PathLike, ...rest: []) =>
        target === repo ? new Promise((r) => setTimeout(r, delay).unref()).then(() => stat(target, ...rest)) : stat(target, ...rest)) as typeof stat));
      expect(await pollPastDeadline(reader)).toEqual([]);
      expect(await pollPastDeadline(reader)).toEqual(["push"]);
      expect(await pollPastDeadline(reader)).toEqual([]);
    });
  }

  test("a removed worktree sends nothing when its read uses up the deadline, and the next checkout does", async () => {
    const repo = repoWithOrigin();
    const gone = path.join(dir, "gone");
    git(repo, "worktree", "add", "-q", "-b", "gone", gone);
    const owners = new Map<string, Set<GitActivityTailer>>();
    const first = new GitActivityTailer(gone);
    const live = new GitActivityTailer(repo);
    await first.init(undefined, owners);
    await live.init(undefined, owners);
    git(repo, "push", "-q", "origin", "main");
    slowListing();
    expect(await pollPastDeadline(first)).toEqual([]);
    git(repo, "worktree", "remove", "--force", gone);
    expect(await pollPastDeadline(first)).toEqual([]);
    expect(await pollPastDeadline(live)).toEqual(["push"]);
  });

  test("linked worktrees report a shared push once and keep local commits separate", async () => {
    const repo = repoWithOrigin();
    const other = path.join(dir, "other");
    git(repo, "worktree", "add", "-q", "-b", "other", other);
    const owners = new Map<string, Set<GitActivityTailer>>();
    const a = new GitActivityTailer(repo);
    const b = new GitActivityTailer(other);
    await a.init(undefined, owners);
    await b.init(undefined, owners);
    git(other, "commit", "--allow-empty", "-qm", "local");
    git(other, "push", "-q", "origin", "other");
    const [shared] = await a.poll();
    expect(shared.kind).toBe("push");
    expect(a.conversationFor(shared, ["first"])).toBeUndefined();
    a.finishDelivery([shared], true);
    const local = await b.poll();
    expect(local.map(e => e.kind)).toEqual(["commit"]);
    expect(b.conversationFor(local[0], ["second"])).toBe("second");
    a.release(owners);
    expect(await b.poll()).toEqual([]);
    git(other, "commit", "--allow-empty", "-qm", "second");
    git(other, "push", "-q", "origin", "other");
    const solo = await b.poll();
    expect(solo.map(e => e.kind)).toEqual(["commit", "push"]);
    expect(b.conversationFor(solo[1], ["second"])).toBe("second");
    expect(b.conversationFor(solo[1], ["second", "third"])).toBeUndefined();
    b.release(owners);
    expect(owners.size).toBe(0);
  });

  test("reports only what happens after it starts, with the commit described", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "history before the tailer");

    const tailer = new GitActivityTailer(repo);
    expect(await tailer.init()).toBe(true);
    expect(await tailer.poll()).toEqual([]);

    fs.writeFileSync(path.join(repo, "a.txt"), "a\nb\n");
    git(repo, "commit", "-q", "-am", "second\n\nbody here");
    git(repo, "checkout", "-q", "-b", "feature");
    const events = await tailer.poll();
    expect(events.map((e) => e.kind)).toEqual(["commit", "checkout"]);
    expect(events[0].commit).toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), message: "second\n\nbody here", author_name: "Tess Ter", files_changed: 1, insertions: 1, deletions: 0 });
    expect(events[1]).toMatchObject({ from_ref: "main", to_ref: "feature" });
    // Nothing new: nothing reported.
    expect(await tailer.poll()).toEqual([]);
  });

  test("a push shows up from the remote-tracking log", async () => {
    const repo = repoWithOrigin();
    const tailer = new GitActivityTailer(repo);
    await tailer.init();
    git(repo, "push", "-q", "-u", "origin", "main");
    const kinds = (await tailer.poll()).map((e) => `${e.kind}:${e.ref ?? ""}`);
    expect(kinds).toEqual(["push:main"]);
  });

  // Linked worktrees share their repository's remote logs, a file per remote
  // branch; one machine read them once per checkout, 46 times a pass.
  test("worktrees of one repository list its remote logs once a pass, and each sees a push", async () => {
    const repo = repoWithOrigin();
    git(repo, "push", "-q", "-u", "origin", "main");
    const trees = [repo, path.join(dir, "one"), path.join(dir, "two")];
    git(repo, "worktree", "add", "-q", "-b", "one", trees[1]);
    git(repo, "worktree", "add", "-q", "-b", "two", trees[2]);
    const readdir = fs.promises.readdir;
    const reads = spyOn(fs.promises, "readdir");
    spies.push(reads);
    const tailers = trees.map((t) => new GitActivityTailer(t));
    const setup = new GitActivityPass();
    for (const t of tailers) expect(await t.init(setup)).toBe(true);
    const shared = tailers[0].watchPaths()[1];
    expect(tailers.map((t) => t.watchPaths()[1])).toEqual([shared, shared, shared]);
    const listings = () => reads.mock.calls.filter(([p]) => String(p) === shared).length;
    expect(listings()).toBe(1);
    const pushes = (polled: Awaited<ReturnType<GitActivityTailer["poll"]>>[]) => polled.map((events) => events.map((e) => `${e.kind}:${e.ref}`));

    git(trees[1], "push", "-q", "-u", "origin", "one");
    const pass = new GitActivityPass();
    expect(pushes(await Promise.all(tailers.map((t) => t.poll(pass))))).toEqual([["push:one"], ["push:one"], ["push:one"]]);
    expect(listings()).toBe(2);

    // Polls in passes of their own (a watcher each) join the walk already under way.
    reads.mockImplementation(((p: unknown, ...args: unknown[]) => new Promise((r) => setTimeout(r, 50)).then(() => (readdir as any)(p, ...args))) as any);
    git(trees[2], "push", "-q", "-u", "origin", "two");
    expect(pushes(await Promise.all(tailers.map((t) => t.poll(new GitActivityPass()))))).toEqual([["push:two"], ["push:two"], ["push:two"]]);
    expect(listings()).toBe(3);
  });

  test("a poll waits on a disk that does not answer only until its deadline, and loses nothing", async () => {
    const repo = repoWithOrigin();
    git(repo, "push", "-q", "-u", "origin", "main");
    const tailer = new GitActivityTailer(repo);
    expect(await tailer.init()).toBe(true);
    fs.writeFileSync(path.join(repo, "a.txt"), "a\nb\n");
    git(repo, "commit", "-q", "-am", "second");
    git(repo, "push", "-q", "origin", "main");
    // The remote logs' directory does not answer until released.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const readdir = fs.promises.readdir;
    spies.push(spyOn(fs.promises, "readdir").mockImplementation(((p: unknown, ...args: unknown[]) => held.then(() => (readdir as any)(p, ...args))) as any));
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 5);
    try {
      // The checkout's own log is read first, and the loop runs while the poll waits out its deadline.
      const started = Date.now();
      const first = await tailer.poll(new GitActivityPass(2_000));
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(first.map((e) => e.kind)).toEqual(["commit"]);
      expect(ticks).toBeGreaterThan(50);
      // The read carried on; once the disk answers, the push comes back, once.
      release();
      expect((await tailer.poll()).map((e) => `${e.kind}:${e.ref}`)).toEqual(["push:main"]);
      expect(await tailer.poll()).toEqual([]);
    } finally {
      clearInterval(ticker);
      release();
    }
  });
});
