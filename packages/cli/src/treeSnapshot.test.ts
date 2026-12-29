import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHAIN_DEPTH_CAP, STALE_INDEX_LOCK_MS, chainHead, createTurnSnapshot, diffSnapshots, listChain, snapshotStateDir, snapshotToPush } from "./treeSnapshot.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { restoreWipSnapshot, pushWipSnapshot, snapshotAdd, snapshotSlots } from "./wipSnapshot.js";

// Real git per test, several commands each: past the 5s default on a loaded machine.
setDefaultTimeout(180_000);

const tmps: string[] = [];
function tmpdir(name: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `turnsnap-${name}-`));
  tmps.push(d);
  return d;
}
afterEach(() => {
  while (tmps.length) {
    try { fs.rmSync(tmps.pop()!, { recursive: true, force: true }); } catch {}
  }
});
const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();
const status = (cwd: string) => execFileSync("git", ["-C", cwd, "status", "--porcelain"], { encoding: "utf-8" }).split("\n").filter(Boolean).sort();

function repo(): { cwd: string; remote: string } {
  const cwd = tmpdir("src");
  const remote = tmpdir("remote") + "/origin.git";
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(cwd, ["init", "-q", "-b", "main"]);
  git(cwd, ["config", "user.email", "t@t.t"]);
  git(cwd, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "v1\n");
  fs.writeFileSync(path.join(cwd, "doomed.txt"), "v1\n");
  fs.writeFileSync(path.join(cwd, ".env"), "SECRET=leak\n");
  git(cwd, ["add", ".gitignore", "tracked.txt", "doomed.txt"]);
  git(cwd, ["commit", "-qm", "base"]);
  git(cwd, ["remote", "add", "origin", remote]);
  git(cwd, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  return { cwd, remote: "origin" };
}

describe("createTurnSnapshot", () => {
  test("a directory inside .git has no working tree: null, without running add", async () => {
    const { cwd } = repo();
    const scratch = path.join(cwd, ".git", "cast-line", "change-ct-1", "present");
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, "page.html"), "<p>scratch</p>\n");
    expect(await createTurnSnapshot(scratch)).toBeNull();
  });

  test("a lock left on the private index by a killed git is cleared once stale; a fresh one is respected", async () => {
    const { cwd } = repo();
    expect(await createTurnSnapshot(cwd)).not.toBeNull();
    const lock = path.join((await snapshotStateDir(cwd))!, "wip.index.lock");
    fs.writeFileSync(lock, "");
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "after the crash\n");
    await expect(createTurnSnapshot(cwd)).rejects.toThrow(/index\.lock/);
    const old = (Date.now() - STALE_INDEX_LOCK_MS - 60_000) / 1000;
    fs.utimesSync(lock, old, old);
    const snap = await createTurnSnapshot(cwd);
    expect(snap?.changedPaths).toContain("tracked.txt");
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("a same-size edit in the same second as the real index is still seen (racy-git survives the index copy)", async () => {
    // git trusts an entry's stat only when its mtime is older than the index
    // file. The persistent index is seeded by copying the real one; stamped
    // now, the copy vouched for an edit made in the index's own second.
    for (let attempt = 0; attempt < 5; attempt++) {
      const { cwd } = repo();
      git(cwd, ["update-index", "-q", "--refresh"]);
      const indexSecond = Math.floor(fs.statSync(path.join(cwd, ".git", "index")).mtimeMs / 1000);
      fs.writeFileSync(path.join(cwd, "tracked.txt"), "v2\n");
      if (Math.floor(fs.statSync(path.join(cwd, "tracked.txt")).mtimeMs / 1000) !== indexSecond) continue;
      await new Promise((r) => setTimeout(r, 1100));
      const snap = await createTurnSnapshot(cwd);
      expect(snap?.changedPaths).toContain("tracked.txt");
      return;
    }
  });

  test("first snapshot: parent is HEAD, tree carries the dirty edit and the untracked file, never the ignored secret", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(cwd, "new.txt"), "untracked\n");
    const snap = await createTurnSnapshot(cwd);
    expect(snap).not.toBeNull();
    expect(snap!.depth).toBe(1);
    expect(snap!.prev).toBeUndefined();
    expect(snap!.dirty).toBe(true);
    expect(snap!.unchanged).toBe(false);
    expect(git(cwd, ["rev-parse", `${snap!.sha}^`])).toBe(git(cwd, ["rev-parse", "HEAD"]));
    const files = git(cwd, ["ls-tree", "-r", "--name-only", snap!.sha]).split("\n");
    expect(files).toContain("new.txt");
    expect(files).not.toContain(".env");
    expect(git(cwd, ["show", `${snap!.sha}:tracked.txt`])).toBe("dirty");
    expect(snap!.changedPaths.sort()).toEqual(["new.txt", "tracked.txt"]);
    expect(snap!.changedCount).toBe(2);
    // The real index, HEAD and status are untouched.
    expect(git(cwd, ["rev-parse", "HEAD"])).toBe(snap!.base);
    expect(status(cwd)).toEqual([" M tracked.txt", "?? new.txt"]);
    expect(git(cwd, ["diff", "--cached", "--name-only"])).toBe("");
  });

  test("second snapshot chains: first parent HEAD, second parent the previous snapshot, changed paths relative to it", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const one = (await createTurnSnapshot(cwd))!;
    fs.writeFileSync(path.join(cwd, "b.txt"), "2\n");
    const two = (await createTurnSnapshot(cwd))!;
    expect(two.depth).toBe(2);
    expect(two.prev).toBe(one.sha);
    expect(git(cwd, ["rev-parse", `${two.sha}^1`])).toBe(git(cwd, ["rev-parse", "HEAD"]));
    expect(git(cwd, ["rev-parse", `${two.sha}^2`])).toBe(one.sha);
    expect(two.changedPaths).toEqual(["b.txt"]);
    const chain = await listChain(cwd, two.sha);
    expect(chain.map((c) => c.sha)).toEqual([two.sha, one.sha]);
    expect(chain[0].takenAt).toBeGreaterThan(0);
    expect(await chainHead(cwd)).toEqual({ sha: two.sha, tree: two.tree, depth: 2 });
    expect(await diffSnapshots(cwd, one.sha, two.sha, { stat: true })).toContain("b.txt");
  });

  test("a scratch file excluded after a snapshot took it leaves the next snapshot; an ignored file HEAD tracks stays", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "[id]"), "probe output\n");
    fs.mkdirSync(path.join(cwd, "live-reads"));
    fs.writeFileSync(path.join(cwd, "live-reads", "a.out"), "log\n");
    const first = await createTurnSnapshot(cwd);
    expect(git(cwd, ["ls-tree", "-r", "--name-only", first!.tree])).toContain("[id]");
    fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "/[[]id]\n/live-reads/\n/tracked.txt\n");
    const second = await createTurnSnapshot(cwd);
    const names = git(cwd, ["ls-tree", "-r", "--name-only", second!.tree]).split("\n");
    expect(names).not.toContain("[id]");
    expect(names).not.toContain("live-reads/a.out");
    expect(names).toContain("tracked.txt");
  });

  /** Every path in every commit the remote's hidden ref reaches. */
  const sentPaths = (cwd: string, conv: string) =>
    git(git(cwd, ["remote", "get-url", "origin"]), ["log", "-m", "--format=", "--name-only", `refs/codecast/wip/${conv}`]).split("\n");
  const send = async (cwd: string, sha: string, conv: string) =>
    expect((await pushWipSnapshot(cwd, { remote: "origin", conversationIds: [conv], sha })).ok).toBe(true);

  test("a file captured before it was ignored is not sent by a later push, though the chain tip no longer holds it", async () => {
    const { cwd } = repo();
    fs.mkdirSync(path.join(cwd, "app"));
    fs.writeFileSync(path.join(cwd, "app", "token.local"), "TOKEN=abc\n");
    fs.writeFileSync(path.join(cwd, "work.txt"), "kept\n");
    await createTurnSnapshot(cwd);
    fs.appendFileSync(path.join(cwd, ".gitignore"), "token.local\n");
    const tip = (await createTurnSnapshot(cwd))!;
    await send(cwd, tip.sha, "raw");
    expect(sentPaths(cwd, "raw")).toContain("app/token.local"); // what a push of the tip carries
    // From a subdirectory too: the check covers the whole checkout.
    const out = (await snapshotToPush(path.join(cwd, "app"), tip))!;
    expect(out.depth).toBe(1);
    expect(out.tree).toBe(tip.tree);
    await send(cwd, out.sha, "checked");
    expect(sentPaths(cwd, "checked")).not.toContain("app/token.local");
    expect(sentPaths(cwd, "checked")).toContain("work.txt");
    // The new chain is the one later snapshots join.
    fs.writeFileSync(path.join(cwd, "work.txt"), "more\n");
    const next = (await createTurnSnapshot(cwd))!;
    expect(next.prev).toBe(out.sha);
    expect((await snapshotToPush(cwd, next))!.sha).toBe(next.sha);
  });

  test("an untracked .env* file nobody ignored stays out of every snapshot; one HEAD tracks is carried as HEAD has it", async () => {
    const { cwd } = repo();
    fs.mkdirSync(path.join(cwd, "app"));
    fs.writeFileSync(path.join(cwd, "app", ".env.production"), "URL=v1\n");
    git(cwd, ["add", "-f", "app/.env.production"]);
    git(cwd, ["commit", "-qm", "public settings"]);
    fs.writeFileSync(path.join(cwd, "app", ".env.production"), "URL=v2\n");
    for (const f of [".env.staging", "app/.env.preview", "app/.envrc"]) fs.writeFileSync(path.join(cwd, f), "TOKEN=abc\n");
    fs.writeFileSync(path.join(cwd, "app", "environment.ts"), "code\n");
    const names = (tree: string) => git(cwd, ["ls-tree", "-r", "--name-only", tree]).split("\n").filter((n) => n.includes("env"));
    const all = (await createTurnSnapshot(cwd))!;
    expect(names(all.tree)).toEqual(["app/.env.production", "app/environment.ts"]);
    expect(git(cwd, ["show", `${all.tree}:app/.env.production`])).toBe("URL=v1");
    fs.writeFileSync(path.join(cwd, ".env.late"), "TOKEN=abc\n");
    const named = (await createTurnSnapshot(cwd, { paths: [path.join(cwd, ".env.late")] }))!;
    expect(names(named.tree)).toEqual(["app/.env.production", "app/environment.ts"]);
  });

  test("a snapshot kept for reading here holds the .env files; a push after it starts a new chain without them", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, ".env.example"), "KEY=\n");
    const kept = (await createTurnSnapshot(cwd, { envFiles: true }))!;
    expect(git(cwd, ["ls-tree", "-r", "--name-only", kept.tree]).split("\n")).toContain(".env.example");
    const tip = (await createTurnSnapshot(cwd))!;
    expect(tip.prev).toBe(kept.sha);
    const out = (await snapshotToPush(cwd, tip))!;
    expect(out.depth).toBe(1);
    await send(cwd, out.sha, "env");
    expect(sentPaths(cwd, "env")).not.toContain(".env.example");
  });

  test("a file deleted, then ignored and written again, is not sent either", async () => {
    const { cwd } = repo();
    const token = path.join(cwd, "token.local");
    fs.writeFileSync(token, "TOKEN=abc\n");
    await createTurnSnapshot(cwd);
    fs.rmSync(token);
    await createTurnSnapshot(cwd);
    fs.appendFileSync(path.join(cwd, ".gitignore"), "token.local\n");
    fs.writeFileSync(token, "TOKEN=abc\n");
    const out = (await snapshotToPush(cwd, (await createTurnSnapshot(cwd))!))!;
    await send(cwd, out.sha, "conv");
    expect(sentPaths(cwd, "conv")).not.toContain("token.local");
  });

  test("a token written into a tracked .env that was then untracked and ignored is not sent", async () => {
    const { cwd } = repo();
    const env = path.join(cwd, ".env.local");
    fs.writeFileSync(env, "TOKEN=placeholder\n");
    git(cwd, ["add", ".env.local"]);
    git(cwd, ["commit", "-qm", "example env"]);
    git(cwd, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    fs.writeFileSync(env, "TOKEN=real\n");
    // As a version that carried a tracked one's edits left it.
    const held = (await createTurnSnapshot(cwd, { envFiles: true }))!;
    const blob = git(cwd, ["rev-parse", `${held.sha}:.env.local`]);
    git(cwd, ["rm", "-q", "--cached", ".env.local"]);
    fs.appendFileSync(path.join(cwd, ".gitignore"), ".env.local\n");
    git(cwd, ["commit", "-qam", "untrack the env"]);
    const tip = (await createTurnSnapshot(cwd))!;
    expect(tip.prev).toBe(held.sha);
    const out = (await snapshotToPush(cwd, tip))!;
    expect(out.depth).toBe(1);
    await send(cwd, out.sha, "conv");
    const remote = git(cwd, ["remote", "get-url", "origin"]);
    expect(git(remote, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).split("\n")).not.toContain(blob);
  });

  test("an .env in an unpushed commit that was squashed away is not sent as the parent of an unchanged first snapshot", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, ".env.local"), "TOKEN=abc\n");
    git(cwd, ["add", ".env.local"]);
    git(cwd, ["commit", "-qm", "oops"]);
    fs.rmSync(path.join(cwd, ".env.local"));
    fs.appendFileSync(path.join(cwd, ".gitignore"), ".env.local\n");
    git(cwd, ["commit", "-qam", "take it out"]);
    const held = (await createTurnSnapshot(cwd))!;
    git(cwd, ["reset", "-q", "--soft", "HEAD~2"]);
    git(cwd, ["commit", "-qm", "squashed"]);
    const tip = (await createTurnSnapshot(cwd))!;
    expect([tip.sha, tip.depth, tip.unchanged]).toEqual([held.sha, 1, true]);
    const out = (await snapshotToPush(cwd, tip))!;
    await send(cwd, out.sha, "conv");
    expect(sentPaths(cwd, "conv")).not.toContain(".env.local");
    // The new first snapshot sits on today's HEAD, so it is not replaced again.
    expect((await snapshotToPush(cwd, (await createTurnSnapshot(cwd))!))!.sha).toBe(out.sha);
  });

  test("an .env in a root commit since amended is not sent, whatever log.showRoot says", async () => {
    const cwd = tmpdir("root");
    const remote = tmpdir("rootremote") + "/origin.git";
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    git(cwd, ["init", "-q", "-b", "main"]);
    for (const [k, v] of [["user.email", "t@t.t"], ["user.name", "t"], ["log.showRoot", "false"]]) git(cwd, ["config", k, v]);
    git(cwd, ["remote", "add", "origin", remote]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    fs.writeFileSync(path.join(cwd, ".env.local"), "TOKEN=abc\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "root"]);
    await createTurnSnapshot(cwd);
    git(cwd, ["rm", "-q", "--cached", ".env.local"]);
    fs.writeFileSync(path.join(cwd, ".gitignore"), ".env.local\n");
    git(cwd, ["add", ".gitignore"]);
    git(cwd, ["commit", "-q", "--amend", "-m", "root"]);
    const out = (await snapshotToPush(cwd, (await createTurnSnapshot(cwd))!))!;
    await send(cwd, out.sha, "conv");
    expect(git(remote, ["log", "--root", "-m", "--format=", "--name-only", "refs/codecast/wip/conv"]).split("\n")).not.toContain(".env.local");
  });

  test("a chain with nothing ignored is sent whole, an ignored file HEAD tracks included; one git cannot read restarts", async () => {
    const { cwd } = repo();
    fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "/tracked.txt\n");
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "v2\n");
    const one = (await createTurnSnapshot(cwd))!;
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const two = (await createTurnSnapshot(cwd))!;
    expect((await snapshotToPush(cwd, two))!.sha).toBe(two.sha);
    // The first snapshot's tree is gone: git can no longer say what it held.
    fs.rmSync(path.join(cwd, ".git", "objects", one.tree.slice(0, 2), one.tree.slice(2)));
    expect((await snapshotToPush(cwd, two))!.depth).toBe(1);
  });

  test("snapshots continue when a previously captured directory becomes a symlink", async () => {
    const { cwd } = repo();
    const folder = path.join(cwd, "scratch");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "note.txt"), "first\n");
    expect(await createTurnSnapshot(cwd)).not.toBeNull();
    fs.rmSync(folder, { recursive: true });
    fs.symlinkSync("tracked.txt", folder);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "second\n");
    const second = await createTurnSnapshot(cwd);
    expect(second).not.toBeNull();
    expect(git(cwd, ["show", `${second!.sha}:tracked.txt`])).toBe("second");
    expect(git(cwd, ["ls-tree", second!.sha, "scratch"])).toStartWith("120000 ");
    expect(git(cwd, ["diff", "--cached", "--name-only"])).toBe("");
  });

  test("a worktree nested under an untracked dir is never a gitlink, and a pass runs no status inside it", async () => {
    const { cwd } = repo();
    fs.mkdirSync(path.join(cwd, "worktrees"));
    for (const n of [1, 2, 3]) git(cwd, ["worktree", "add", "-q", "-b", `w${n}`, path.join(cwd, "worktrees", `w${n}`)]);
    fs.writeFileSync(path.join(cwd, "worktrees", "notes.txt"), "real content\n");
    const idx = path.join((await snapshotStateDir(cwd))!, "wip.index");
    const gitlinks = () =>
      execFileSync("git", ["-C", cwd, "ls-files", "-s"], { encoding: "utf-8", env: { ...process.env, GIT_INDEX_FILE: idx } })
        .split("\n").filter((l) => l.startsWith("160000 "));

    const first = (await createTurnSnapshot(cwd))!;
    const names = git(cwd, ["ls-tree", "-r", "--name-only", first.tree]).split("\n");
    expect(names).toContain("worktrees/notes.txt");
    expect(names.filter((n) => /^worktrees\/w\d$/.test(n))).toEqual([]);
    expect(gitlinks()).toEqual([]);

    // An older daemon left the gitlinks in the persistent index: the next pass
    // drops them before the add, so git never runs a status inside a nested checkout.
    execFileSync("git", ["-C", cwd, "add", "-A", "--", "."], { env: { ...process.env, GIT_INDEX_FILE: idx }, stdio: "ignore" });
    expect(gitlinks().length).toBe(3);
    const trace = path.join(tmpdir("trace"), "t2.json");
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      fs.writeFileSync(path.join(cwd, "worktrees", "notes.txt"), "edited\n");
      const second = (await createTurnSnapshot(cwd))!;
      expect(second.changedPaths).toEqual(["worktrees/notes.txt"]);
      await createTurnSnapshot(cwd);
    } finally {
      delete process.env.GIT_TRACE2_EVENT;
    }
    const statusRuns = fs.readFileSync(trace, "utf8").split("\n").filter((l) => l.includes('"event":"child_start"') && l.includes('"status"'));
    expect(statusRuns).toEqual([]);
    expect(gitlinks()).toEqual([]);
  });

  test("a submodule HEAD tracks keeps its gitlink", async () => {
    const { cwd } = repo();
    const sub = tmpdir("sub");
    git(sub, ["init", "-q", "-b", "main"]);
    git(sub, ["-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "s"]);
    git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub"]);
    git(cwd, ["commit", "-qm", "add submodule"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const snap = (await createTurnSnapshot(cwd))!;
    expect(git(cwd, ["ls-tree", snap.tree, "vendor/sub"])).toMatch(/^160000 commit /);
  });

  test("a dir that becomes ignored after a snapshot leaves the index on the next pass", async () => {
    const { cwd } = repo();
    fs.mkdirSync(path.join(cwd, "cache"));
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(cwd, "cache", `f${i}`), `${i}\n`);
    const first = (await createTurnSnapshot(cwd))!;
    expect(git(cwd, ["ls-tree", "-r", "--name-only", first.tree]).split("\n").filter((n) => n.startsWith("cache/")).length).toBe(20);
    fs.appendFileSync(path.join(cwd, ".gitignore"), "/cache/\n");
    const second = (await createTurnSnapshot(cwd))!;
    expect(git(cwd, ["ls-tree", "-r", "--name-only", second.tree]).split("\n").filter((n) => n.startsWith("cache/"))).toEqual([]);
    const idx = path.join((await snapshotStateDir(cwd))!, "wip.index");
    const staged = execFileSync("git", ["-C", cwd, "ls-files"], { encoding: "utf-8", env: { ...process.env, GIT_INDEX_FILE: idx } });
    expect(staged).not.toContain("cache/");
  });

  test("an unchanged tree writes nothing new and names the existing snapshot", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const one = (await createTurnSnapshot(cwd))!;
    const again = (await createTurnSnapshot(cwd))!;
    expect(again.unchanged).toBe(true);
    expect(again.sha).toBe(one.sha);
    expect(again.depth).toBe(1);
    expect(again.changedCount).toBe(0);
  });

  test("a deletion and an edit made outside any tool are recorded", async () => {
    const { cwd } = repo();
    const one = (await createTurnSnapshot(cwd))!;
    expect(one.dirty).toBe(false);
    execFileSync("sh", ["-c", "echo shelled > tracked.txt && rm doomed.txt"], { cwd });
    const two = (await createTurnSnapshot(cwd))!;
    expect(two.changedPaths.sort()).toEqual(["doomed.txt", "tracked.txt"]);
    expect(git(cwd, ["ls-tree", "-r", "--name-only", two.sha]).split("\n")).not.toContain("doomed.txt");
    expect(git(cwd, ["show", `${two.sha}:tracked.txt`])).toBe("shelled");
  });

  test("paths: only the named paths are re-read, a change elsewhere waits for the next full pass", async () => {
    const { cwd } = repo();
    await createTurnSnapshot(cwd);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "named\n");
    fs.writeFileSync(path.join(cwd, "other.txt"), "unnamed\n");
    fs.rmSync(path.join(cwd, "doomed.txt"));
    const partial = (await createTurnSnapshot(cwd, { paths: ["tracked.txt", "missing.txt", ".env", "doomed.txt", path.join(cwd, "tracked.txt")] }))!;
    expect(partial.changedPaths.sort()).toEqual(["doomed.txt", "tracked.txt"]);
    expect(git(cwd, ["ls-tree", "-r", "--name-only", partial.sha]).split("\n")).not.toContain(".env");
    const full = (await createTurnSnapshot(cwd))!;
    expect(full.changedPaths).toEqual(["other.txt"]);
    expect(full.prev).toBe(partial.sha);
  });

  test("the chain restarts at the depth cap so an old tail can be collected", async () => {
    const { cwd } = repo();
    const dir = (await snapshotStateDir(cwd))!;
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const one = (await createTurnSnapshot(cwd))!;
    // Pretend the chain is already at the cap.
    fs.writeFileSync(path.join(dir, "wip.head"), `${one.sha} ${one.tree} ${CHAIN_DEPTH_CAP}\n`);
    fs.writeFileSync(path.join(cwd, "a.txt"), "2\n");
    const next = (await createTurnSnapshot(cwd))!;
    expect(next.depth).toBe(1);
    expect(next.prev).toBeUndefined();
    expect(git(cwd, ["rev-list", "--parents", "-n", "1", next.sha]).split(" ").length).toBe(2);
  });

  test("a stale head file (object gone) is ignored, not trusted", async () => {
    const { cwd } = repo();
    const dir = (await snapshotStateDir(cwd))!;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "wip.head"), `${"0".repeat(40)} ${"1".repeat(40)} 7\n`);
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const snap = (await createTurnSnapshot(cwd))!;
    expect(snap.depth).toBe(1);
    expect(await chainHead(cwd)).toEqual({ sha: snap.sha, tree: snap.tree, depth: 1 });
  });

  test("a chained snapshot still restores through the existing wip path", async () => {
    const { cwd, remote } = repo();
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    await createTurnSnapshot(cwd);
    fs.writeFileSync(path.join(cwd, "a.txt"), "2\n");
    const two = (await createTurnSnapshot(cwd))!;
    const conv = "conv_turnsnap";
    const push = await pushWipSnapshot(cwd, { remote, conversationIds: [conv], sha: two.sha });
    expect(push.ok).toBe(true);
    const dest = tmpdir("dest");
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", "origin"]), dest]);
    const restored = await restoreWipSnapshot(dest, { remote: "origin", conversationId: conv });
    expect(restored).not.toBeNull();
    expect(fs.readFileSync(path.join(dest, "a.txt"), "utf8")).toBe("2\n");
    // The whole chain travelled with the tip.
    expect((await listChain(dest, two.sha)).length).toBe(2);
  });

  test("concurrent calls on one checkout serialize and both see a consistent chain", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "a.txt"), "1\n");
    const [x, y] = await Promise.all([createTurnSnapshot(cwd), createTurnSnapshot(cwd)]);
    expect(x!.sha).toBe(y!.sha);
    expect((await chainHead(cwd))!.depth).toBe(1);
  });

  test("outside a repository: null", async () => {
    expect(await createTurnSnapshot(tmpdir("plain"))).toBeNull();
  });
});

/** Take both snapshot slots; the returned call gives them back. */
function holdSlots(): () => Promise<unknown> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = [snapshotSlots.run(() => gate), snapshotSlots.run(() => gate)];
  return () => { release(); return Promise.all(held); };
}
async function untilQueued(count: number): Promise<void> {
  await pollUntil(() => snapshotSlots.waiting() >= count, `${count} snapshots to queue for a slot`);
}

describe("queued snapshots share two slots", () => {
  test("each add runs single-threaded on its own index", async () => {
    const { cwd } = repo();
    const dir = tmpdir("indexes");
    const before = git(cwd, ["write-tree"]);
    const trace = (i: number) => path.join(dir, `trace-${i}`);
    const adds = [0, 1].map(async (i) => {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, `index-${i}`), GIT_TRACE2_EVENT: trace(i), GIT_TRACE2_CONFIG_PARAMS: "core.preloadindex,index.threads" };
      await snapshotAdd(cwd, ["add", "-A", "--", "."], env);
      return execFileSync("git", ["-C", cwd, "write-tree"], { encoding: "utf-8", env: { ...process.env, GIT_INDEX_FILE: env.GIT_INDEX_FILE } }).trim();
    });
    expect(await Promise.all(adds)).toEqual([before, before]);
    for (const i of [0, 1]) {
      const events = fs.readFileSync(trace(i), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const settings = Object.fromEntries(events.filter((e) => e.event === "def_param" && e.scope === "command").map((e) => [e.param, e.value]));
      expect(settings).toMatchObject({ "core.preloadindex": "false", "index.threads": "1" });
    }
    expect(git(cwd, ["write-tree"])).toBe(before);
  });

  // The daemon stops a checkout's turn snapshots for 10 minutes when one took over 5 s (noteSnapshotCost).
  for (const paths of [undefined, ["tracked.txt"]]) test(`a queued turn snapshot of ${paths ? "named paths" : "the whole tree"} leaves the wait out of its cost`, async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "v2\n");
    const release = holdSlots();
    const started = Date.now();
    const index = path.join((await snapshotStateDir(cwd))!, "wip.index");
    const pending = createTurnSnapshot(cwd, { paths, queue: true });
    let indexWhileQueued = false;
    let waited = 0;
    try {
      await untilQueued(1);
      // Even the first ignore scan needs the private index.
      indexWhileQueued = fs.existsSync(index);
      const queuedAt = Date.now();
      await Bun.sleep(500);
      waited = Date.now() - queuedAt;
    } finally {
      await release();
    }
    const snap = (await pending)!;
    expect(snap.changedPaths).toEqual(["tracked.txt"]);
    expect(indexWhileQueued).toBe(false);
    expect(snap.tookMs).toBeLessThanOrEqual(Date.now() - started - waited);
  });

  // A prompt's snapshot must hold the tree from before the agent writes; "Rewind to here" and the sweep take the same path.
  test("a snapshot that does not queue waits for no slot, and takes its own checkout's queued one with it", async () => {
    const [mine, other] = [repo(), repo()];
    fs.writeFileSync(path.join(mine.cwd, "tracked.txt"), "v2\n");
    const release = holdSlots();
    let otherDone = false;
    const background = createTurnSnapshot(other.cwd, { queue: true }).then((s) => { otherDone = true; return s; });
    try {
      await untilQueued(1);
      const earlier = createTurnSnapshot(mine.cwd, { queue: true });
      await untilQueued(2);
      // Both slots stay held throughout: these two resolve without one.
      const asked = createTurnSnapshot(mine.cwd);
      const [first, second] = await Promise.all([earlier, asked]);
      expect(first!.changedPaths).toEqual(["tracked.txt"]);
      expect(second).toMatchObject({ sha: first!.sha, unchanged: true });
      expect({ otherDone, waiting: snapshotSlots.waiting() }).toEqual({ otherDone: false, waiting: 1 });
      // The checkout's next turn end queues again.
      const later = createTurnSnapshot(mine.cwd, { queue: true });
      await untilQueued(2);
      await release();
      expect((await later)!.unchanged).toBe(true);
    } finally {
      await release();
    }
    expect(await background).not.toBeNull();
  });
});
