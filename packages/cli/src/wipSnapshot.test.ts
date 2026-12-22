import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildSnapshotMessage,
  CLOUD_SEED_EXCLUDES,
  createWipSnapshot,
  createWipSnapshotStrict,
  defaultRemote,
  parseSnapshotTrailer,
  remoteSnapshotScript,
  applySnapshotFastForward,
  isPermanentPushFailure,
  knownValuesInPush,
  pushWipSnapshot,
  restoreWipSnapshot,
  snapshotAdd,
  snapshotAdds,
  snapshotTree,
  wipRef,
} from "./wipSnapshot.js";
import { knownValueNames, setKnownValuesForTest } from "./knownValueRedaction.js";
import { createTurnSnapshot } from "./treeSnapshot.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

// Real git per test, several commands each: building one repo took over 30s at
// a load of 500, so the 5s default times out under load.
setDefaultTimeout(180_000);

// Real git repos, not mocks: this module is git plumbing, and the properties that
// matter (a temp index leaves the real one alone, .gitignore excludes secrets,
// untracked files travel) are behaviors OF git. A mock would only assert that I
// can restate my own assumptions.

const tmps: string[] = [];
function tmpdir(name: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `wipsnap-${name}-`));
  tmps.push(d);
  return d;
}
afterEach(() => {
  while (tmps.length) {
    try { fs.rmSync(tmps.pop()!, { recursive: true, force: true }); } catch {}
  }
});

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();

/** A repo with a commit, a gitignored secret, and a remote to push to. */
function repo(): { cwd: string; remote: string } {
  const cwd = tmpdir("src");
  const remote = tmpdir("remote") + "/origin.git";
  // Never inherit init.defaultBranch from the developer/runner. The fixture
  // pushes main below, so the bare remote's HEAD must name main as well or a
  // plain clone has no checkout (Git's built-in default is still master).
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(cwd, ["init", "-q", "-b", "main"]);
  git(cwd, ["config", "user.email", "t@t.t"]);
  git(cwd, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "v1\n");
  fs.writeFileSync(path.join(cwd, ".env"), "SECRET=leak\n");
  git(cwd, ["add", ".gitignore", "tracked.txt"]);
  git(cwd, ["commit", "-qm", "base"]);
  git(cwd, ["remote", "add", "origin", remote]);
  git(cwd, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  return { cwd, remote: "origin" };
}

describe("createWipSnapshot", () => {
  test("is invisible to the source: branch, HEAD, index and status are untouched", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(cwd, "new.txt"), "untracked\n");
    // A staged-but-uncommitted change is the sharpest case: a shared index would
    // corrupt it.
    fs.writeFileSync(path.join(cwd, "staged.txt"), "staged\n");
    git(cwd, ["add", "staged.txt"]);

    const before = {
      branch: git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
      head: git(cwd, ["rev-parse", "HEAD"]),
      status: git(cwd, ["status", "--porcelain"]),
      index: git(cwd, ["diff", "--cached", "--name-only"]),
    };

    const snap = (await createWipSnapshot(cwd))!;
    expect(snap).not.toBeNull();

    expect(git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(before.branch);
    expect(git(cwd, ["rev-parse", "HEAD"])).toBe(before.head);
    expect(git(cwd, ["status", "--porcelain"])).toBe(before.status);
    expect(git(cwd, ["diff", "--cached", "--name-only"])).toBe(before.index);
  });

  test("the snapshot's parent is the real HEAD", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty\n");
    const snap = (await createWipSnapshot(cwd))!;
    expect(snap.base).toBe(git(cwd, ["rev-parse", "HEAD"]));
    expect(git(cwd, ["rev-parse", `${snap.sha}^`])).toBe(snap.base);
  });

  test("captures uncommitted edits AND untracked files", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "edited\n");
    fs.writeFileSync(path.join(cwd, "new.txt"), "brand new\n");
    const snap = (await createWipSnapshot(cwd))!;
    const files = git(cwd, ["ls-tree", "-r", "--name-only", snap.sha]).split("\n");
    expect(files).toContain("tracked.txt");
    expect(files).toContain("new.txt");
    expect(git(cwd, ["show", `${snap.sha}:tracked.txt`])).toBe("edited");
    expect(snap.dirty).toBe(true);
  });

  test("a gitignored secret NEVER enters the snapshot", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty\n");
    const snap = (await createWipSnapshot(cwd))!;
    const files = git(cwd, ["ls-tree", "-r", "--name-only", snap.sha]).split("\n");
    expect(files).not.toContain(".env");
    // The file is really there on disk — it's git that refuses it, not a filter.
    expect(fs.existsSync(path.join(cwd, ".env"))).toBe(true);
  });

  test("a clean tree still snapshots (the branch and unpushed commits must travel)", async () => {
    const { cwd } = repo();
    const snap = (await createWipSnapshot(cwd))!;
    expect(snap.dirty).toBe(false);
    expect(snap.base).toBe(git(cwd, ["rev-parse", "HEAD"]));
    // Same tree as HEAD: nothing to reapply, but the ref still names the branch.
    expect(snap.tree).toBe(git(cwd, ["rev-parse", "HEAD^{tree}"]));
  });

  test("records the branch it was taken on", async () => {
    const { cwd } = repo();
    git(cwd, ["checkout", "-q", "-b", "feature/x"]);
    const snap = (await createWipSnapshot(cwd))!;
    expect(snap.branch).toBe("feature/x");
    const msg = git(cwd, ["show", "-s", "--format=%B", snap.sha]);
    expect(parseSnapshotTrailer(msg, "codecast-branch")).toBe("feature/x");
  });

  test("returns null outside a repo and in a repo with no commits", async () => {
    expect(await createWipSnapshot(tmpdir("empty"))).toBeNull();
    const fresh = tmpdir("nocommits");
    git(fresh, ["init", "-q"]);
    expect(await createWipSnapshot(fresh)).toBeNull();
  });
});

describe("snapshot message trailers", () => {
  test("round-trips the branch", async () => {
    const msg = buildSnapshotMessage({ branch: "feature/x" });
    expect(parseSnapshotTrailer(msg, "codecast-branch")).toBe("feature/x");
  });

  test("carries NO per-session id — that is what lets siblings share one commit", () => {
    // A session id would make every sibling's commit a distinct object, defeating
    // git's dedup and forcing one full push per session.
    expect(buildSnapshotMessage({ branch: "main" })).not.toContain("codecast-session");
  });

  test("a missing trailer is undefined, not a throw", async () => {
    expect(parseSnapshotTrailer("just a commit message", "codecast-branch")).toBeUndefined();
  });
});

describe("push + restore round-trip", () => {
  test("the destination lands on the right branch with work restored as UNCOMMITTED", async () => {
    const { cwd, remote } = repo();
    // The full hard case: a feature branch, an unpushed commit, an uncommitted
    // edit, and an untracked file — none of which a plain clone would carry.
    git(cwd, ["checkout", "-q", "-b", "feature/work"]);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "committed-but-unpushed\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "unpushed"]);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "uncommitted\n");
    fs.writeFileSync(path.join(cwd, "new.txt"), "untracked\n");

    const snap = (await createWipSnapshot(cwd))!;
    expect((await pushWipSnapshot(cwd, { remote, conversationIds: ["conv1"], sha: snap.sha })).ok).toBe(true);

    // The destination: a plain clone, exactly as the daemon does it.
    const dest = tmpdir("dest") + "/clone";
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", remote]), dest]);
    // A plain clone gives the DEFAULT branch and none of the work — the bug.
    expect(fs.existsSync(path.join(dest, "new.txt"))).toBe(false);

    const res = (await restoreWipSnapshot(dest, { remote: "origin", conversationId: "conv1" }))!;
    expect(res).not.toBeNull();
    expect(res.branch).toBe("feature/work");
    expect(res.appliedWork).toBe(true);
    expect(res.applyError).toBeUndefined();

    // Right branch, right commit.
    expect(git(dest, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature/work");
    expect(git(dest, ["rev-parse", "HEAD"])).toBe(snap.base);
    // The unpushed commit travelled as an ancestor.
    expect(git(dest, ["log", "--oneline"])).toContain("unpushed");
    // Work is present AND still uncommitted — not silently committed.
    expect(fs.readFileSync(path.join(dest, "tracked.txt"), "utf-8")).toBe("uncommitted\n");
    expect(fs.readFileSync(path.join(dest, "new.txt"), "utf-8")).toBe("untracked\n");
    expect(git(dest, ["status", "--porcelain"])).toContain("tracked.txt");
    expect(git(dest, ["status", "--porcelain"])).toContain("new.txt");
    // And the secret did not cross.
    expect(fs.existsSync(path.join(dest, ".env"))).toBe(false);
  });

  test("the source's dirty state is reproduced exactly", async () => {
    const { cwd, remote } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "x\n");
    fs.writeFileSync(path.join(cwd, "new.txt"), "y\n");
    const snap = (await createWipSnapshot(cwd))!;
    await pushWipSnapshot(cwd, { remote, conversationIds: ["c2"], sha: snap.sha });

    const dest = tmpdir("dest2") + "/clone";
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", remote]), dest]);
    await restoreWipSnapshot(dest, { remote: "origin", conversationId: "c2" });

    const norm = (s: string) => s.split("\n").sort().join("\n");
    expect(norm(git(dest, ["status", "--porcelain"]))).toBe(norm(git(cwd, ["status", "--porcelain"])));
  });

  test("a clean source restores the branch with nothing to apply", async () => {
    const { cwd, remote } = repo();
    git(cwd, ["checkout", "-q", "-b", "clean-branch"]);
    git(cwd, ["commit", "-q", "--allow-empty", "-m", "unpushed-empty"]);
    const snap = (await createWipSnapshot(cwd))!;
    await pushWipSnapshot(cwd, { remote, conversationIds: ["c3"], sha: snap.sha });

    const dest = tmpdir("dest3") + "/clone";
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", remote]), dest]);
    const res = (await restoreWipSnapshot(dest, { remote: "origin", conversationId: "c3" }))!;
    expect(res.branch).toBe("clean-branch");
    expect(res.appliedWork).toBe(false);
    expect(git(dest, ["status", "--porcelain"])).toBe("");
    // The unpushed commit still travelled.
    expect(git(dest, ["log", "--oneline"])).toContain("unpushed-empty");
  });

  test("binary files survive the round-trip", async () => {
    const { cwd, remote } = repo();
    const bin = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x42]);
    fs.writeFileSync(path.join(cwd, "blob.bin"), bin);
    const snap = (await createWipSnapshot(cwd))!;
    await pushWipSnapshot(cwd, { remote, conversationIds: ["c4"], sha: snap.sha });

    const dest = tmpdir("dest4") + "/clone";
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", remote]), dest]);
    await restoreWipSnapshot(dest, { remote: "origin", conversationId: "c4" });
    expect(fs.readFileSync(path.join(dest, "blob.bin"))).toEqual(bin);
  });

  test("a DELETED file is reproduced as deleted, not resurrected", async () => {
    // The case a diff/apply restore silently gets wrong: the clone has the file
    // (it's in base), and only a tree-level restore removes it again.
    const { cwd, remote } = repo();
    fs.writeFileSync(path.join(cwd, "doomed.txt"), "bye\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "add doomed"]);
    git(cwd, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    fs.rmSync(path.join(cwd, "doomed.txt"));

    const snap = (await createWipSnapshot(cwd))!;
    await pushWipSnapshot(cwd, { remote, conversationIds: ["cdel"], sha: snap.sha });

    const dest = tmpdir("destdel") + "/clone";
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", remote]), dest]);
    expect(fs.existsSync(path.join(dest, "doomed.txt"))).toBe(true); // clone has it
    const res = (await restoreWipSnapshot(dest, { remote: "origin", conversationId: "cdel" }))!;
    expect(res.appliedWork).toBe(true);
    expect(fs.existsSync(path.join(dest, "doomed.txt"))).toBe(false); // deletion travelled
    expect(git(dest, ["status", "--porcelain"])).toContain("D doomed.txt");
  });

  test("no snapshot for the session: returns null so the caller keeps the plain clone", async () => {
    const { cwd, remote } = repo();
    const dest = tmpdir("dest5") + "/clone";
    execFileSync("git", ["clone", "-q", git(cwd, ["remote", "get-url", remote]), dest]);
    expect(await restoreWipSnapshot(dest, { remote: "origin", conversationId: "nope" })).toBeNull();
  });

  test("the wip ref is hidden from branch listings", async () => {
    const { cwd, remote } = repo();
    const snap = (await createWipSnapshot(cwd))!;
    await pushWipSnapshot(cwd, { remote, conversationIds: ["c6"], sha: snap.sha });
    const url = git(cwd, ["remote", "get-url", remote]);
    // Present as a ref...
    expect(execFileSync("git", ["ls-remote", url, wipRef("c6")], { encoding: "utf-8" })).toContain(snap.sha);
    // ...but not as a branch, so it can't trigger CI or clutter branch lists.
    expect(execFileSync("git", ["ls-remote", "--heads", url], { encoding: "utf-8" })).not.toContain("codecast");
  });

  test("pushing the snapshot NEVER moves the real branch on the remote", async () => {
    const { cwd, remote } = repo();
    const url = git(cwd, ["remote", "get-url", remote]);
    const mainBefore = execFileSync("git", ["ls-remote", url, "refs/heads/main"], { encoding: "utf-8" });
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "local-only\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "unpushed local commit"]);
    const snap = (await createWipSnapshot(cwd))!;
    await pushWipSnapshot(cwd, { remote, conversationIds: ["c7"], sha: snap.sha });
    // The unpushed commit is now ON the remote (as an ancestor of the wip ref),
    // but main is untouched — we never rewrite a shared branch.
    expect(execFileSync("git", ["ls-remote", url, "refs/heads/main"], { encoding: "utf-8" })).toBe(mainBefore);
  });
});

describe("defaultRemote", () => {
  test("names the repo's remote, or null when it has none", async () => {
    const { cwd } = repo();
    expect(await defaultRemote(cwd)).toBe("origin");
    const bare = tmpdir("noremote");
    git(bare, ["init", "-q"]);
    expect(await defaultRemote(bare)).toBeNull();
  });
});

// A session's repo is whatever the agent was working in — often one the user can
// read but not push. Retrying that every pass, forever, is pure noise; a genuine
// network blip must keep retrying.
describe("isPermanentPushFailure", () => {
  test("access problems are permanent — waiting never fixes them", () => {
    for (const err of [
      "remote: Permission to octocat/Hello-World.git denied to dev.",
      "remote: Repository not found.",
      "fatal: 'origin' does not appear to be a git repository",
      "remote: Write access to repository not granted. fatal: Authentication failed",
      "ERROR: Permission denied (publickey).",
      "remote: error: GH006: Forbidden",
      // A deploy key added with GitHub's default read-only setting.
      "ERROR: The key you are authenticating with has been marked as read only.\nfatal: Could not read from remote repository.",
    ]) {
      expect(isPermanentPushFailure(err)).toBe(true);
    }
  });

  test("transient failures keep retrying — the snapshot must exist before the lid closes", () => {
    for (const err of [
      "fatal: unable to access 'https://github.com/x.git': Could not resolve host: github.com",
      "ssh: connect to host github.com port 22: Operation timed out",
      "fatal: the remote end hung up unexpectedly",
      "error: RPC failed; curl 92 HTTP/2 stream 0 was not closed cleanly",
    ]) {
      expect(isPermanentPushFailure(err)).toBe(false);
    }
  });

  test("a real unpushable remote reports permanent", async () => {
    const cwd = tmpdir("nopush");
    execFileSync("git", ["init", "-q", cwd]);
    git(cwd, ["config", "user.email", "t@t.t"]);
    git(cwd, ["config", "user.name", "t"]);
    fs.writeFileSync(path.join(cwd, "f.txt"), "x\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "c"]);
    git(cwd, ["remote", "add", "origin", "/nonexistent/definitely-not-a-repo.git"]);
    const snap = (await createWipSnapshot(cwd))!;
    const res = await pushWipSnapshot(cwd, { remote: "origin", conversationIds: ["c"], sha: snap.sha });
    expect(res.ok).toBe(false);
    expect(res.permanent).toBe(true);
  });
});

// ct-39054: `cast remote move` used to call session-move's own wipSnapshot(),
// which ran `git add -A && git commit` on your REAL branch and left the junk
// commit behind forever — moving a session silently rewrote the history you were
// working on. gitPushWorktree now pushes createWipSnapshot's dangling commit
// instead. This pins the property that made the swap worth doing.
describe("the SSH move no longer pollutes the source branch (ct-39054)", () => {
  test("taking the snapshot leaves the branch, its history and its dirt untouched", async () => {
    const { cwd } = repo();
    git(cwd, ["checkout", "-q", "-b", "feature/move"]);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "uncommitted\n");
    fs.writeFileSync(path.join(cwd, "untracked.txt"), "new\n");

    const before = {
      head: git(cwd, ["rev-parse", "HEAD"]),
      log: git(cwd, ["log", "--oneline"]),
      status: git(cwd, ["status", "--porcelain"]),
    };

    const snap = (await createWipSnapshot(cwd))!;

    // The old behavior: HEAD advances onto a "wip snapshot" commit, permanently.
    expect(git(cwd, ["rev-parse", "HEAD"])).toBe(before.head);
    expect(git(cwd, ["log", "--oneline"])).toBe(before.log);
    expect(git(cwd, ["log", "--oneline"])).not.toContain("wip snapshot");
    expect(git(cwd, ["status", "--porcelain"])).toBe(before.status);

    // ...while the remote still receives the exact same tree it did before:
    // the uncommitted edit and the untracked file, parented on the branch tip.
    expect(git(cwd, ["show", `${snap.sha}:tracked.txt`])).toBe("uncommitted");
    expect(git(cwd, ["ls-tree", "-r", "--name-only", snap.sha])).toContain("untracked.txt");
    expect(git(cwd, ["rev-parse", `${snap.sha}^`])).toBe(before.head);
  });
});

// ct-39063: `cast remote back` used to have the Mac `git add -A && git commit` its
// work, then fast-forward that commit onto YOUR branch — so bringing a session
// home left a junk commit behind and turned the agent's uncommitted work into a
// commit you never made. The Mac now builds a dangling snapshot (remoteSnapshotScript,
// the same recipe in shell) and we replay it here as uncommitted work.
describe("applySnapshotFastForward (cast remote back)", () => {
  /** Stand in for the Mac: a clone with its own commits + uncommitted work. */
  async function remoteWithWork(): Promise<{ local: string; remoteRepo: string; ref: string }> {
    const { cwd: local } = repo();
    const remoteRepo = tmpdir("mac") + "/checkout";
    execFileSync("git", ["clone", "-q", local, remoteRepo]);
    git(remoteRepo, ["config", "user.email", "m@m.m"]);
    git(remoteRepo, ["config", "user.name", "mac"]);
    return { local, remoteRepo, ref: "refs/codecast/back/main" };
  }

  /** Run the real shell recipe, as gitPullWorktree does over ssh. */
  const runRemoteScript = (cwd: string, ref: string) =>
    execFileSync("sh", ["-c", remoteSnapshotScript({ cwd, ref })], { encoding: "utf-8" }).trim();

  test("the remote's shell recipe produces the same shape as createWipSnapshot", async () => {
    const { remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "mac edit\n");
    fs.writeFileSync(path.join(remoteRepo, "mac-new.txt"), "made on the mac\n");
    const sha = runRemoteScript(remoteRepo, ref);

    expect(git(remoteRepo, ["rev-parse", ref])).toBe(sha);
    // Non-destructive there too: the Mac's own branch is untouched.
    expect(git(remoteRepo, ["log", "--oneline"])).not.toContain("wip snapshot");
    expect(git(remoteRepo, ["status", "--porcelain"])).toContain("mac-new.txt");
    // Same message contract the TS twin writes, so parsing works either way.
    const msg = git(remoteRepo, ["show", "-s", "--format=%B", sha]);
    expect(parseSnapshotTrailer(msg, "codecast-branch")).toBe("main");
    // ...and .gitignore is still respected by the shell path.
    expect(git(remoteRepo, ["ls-tree", "-r", "--name-only", sha])).not.toContain(".env");
  });

  test("the Mac's uncommitted work lands here as UNCOMMITTED, with no junk commit", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    // The Mac commits something AND leaves work uncommitted.
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "committed on mac\n");
    git(remoteRepo, ["add", "-A"]);
    git(remoteRepo, ["commit", "-qm", "real work on the mac"]);
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "still editing\n");
    fs.writeFileSync(path.join(remoteRepo, "mac-new.txt"), "untracked on mac\n");
    runRemoteScript(remoteRepo, ref);

    // Fetch it home exactly as gitPullWorktree does.
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // The Mac's real commit fast-forwarded in...
    expect(git(local, ["log", "--oneline"])).toContain("real work on the mac");
    // ...with NO junk commit (the old bug).
    expect(git(local, ["log", "--oneline"])).not.toContain("wip snapshot");
    // ...and its uncommitted work is uncommitted here.
    expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("still editing\n");
    expect(fs.readFileSync(path.join(local, "mac-new.txt"), "utf-8")).toBe("untracked on mac\n");
    expect(git(local, ["status", "--porcelain"])).toContain("tracked.txt");
    expect(res.appliedWork).toBe(true);
  });

  test("local commits made meanwhile: the host's change still comes home, on top of them", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "mac\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "local-only.txt"), "mine\n");
    git(local, ["add", "-A"]);
    git(local, ["commit", "-qm", "local only commit"]);
    const head = git(local, ["rev-parse", "HEAD"]);

    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok && res.conflicts).toEqual([]);
    expect(git(local, ["rev-parse", "HEAD"])).toBe(head);
    expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("mac\n");
    expect(fs.existsSync(path.join(local, "local-only.txt"))).toBe(true);
  });

  test("a shared folder: another session's uncommitted edit stays exactly as it is", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "from the mac\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "other-session.txt"), "someone else's work in progress\n");

    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok && res.appliedWork).toBe(true);
    expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("from the mac\n");
    expect(fs.readFileSync(path.join(local, "other-session.txt"), "utf-8")).toBe("someone else's work in progress\n");
    expect(git(local, ["log", "--oneline"])).not.toContain("wip snapshot");
  });

  test("the same lines edited on both sides: merged three-way, the conflict named, nothing reset", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "mac line\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "tracked.txt"), "laptop line\n");

    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok && res.conflicts).toEqual(["tracked.txt"]);
    const merged = fs.readFileSync(path.join(local, "tracked.txt"), "utf-8");
    expect(merged).toContain("laptop line");
    expect(merged).toContain("mac line");
  });

  test("a move that pushed a wip snapshot: the branch never lands on it, and only the host's own edits come home", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    // The move: the laptop's uncommitted work travels as a snapshot the host checks out.
    fs.writeFileSync(path.join(local, "tracked.txt"), "laptop work before the move\n");
    const pushed = (await createWipSnapshot(local))!;
    git(remoteRepo, ["fetch", "-q", local, pushed.sha]);
    git(remoteRepo, ["reset", "-q", "--hard", pushed.sha]);
    // On the host the session adds a file; meanwhile a sibling here edits another.
    fs.writeFileSync(path.join(remoteRepo, "made-on-host.txt"), "host work\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "sibling.txt"), "sibling work\n");
    const head = git(local, ["rev-parse", "HEAD"]);

    for (const start of [pushed.sha, undefined]) {
      fs.rmSync(path.join(local, "made-on-host.txt"), { force: true });
      const res = await applySnapshotFastForward(local, ref, { start });
      expect(res.ok && res.conflicts).toEqual([]);
      expect(git(local, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(local, ["log", "--oneline"])).not.toContain("wip snapshot");
      expect(fs.readFileSync(path.join(local, "made-on-host.txt"), "utf-8")).toBe("host work\n");
      expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("laptop work before the move\n");
      expect(fs.readFileSync(path.join(local, "sibling.txt"), "utf-8")).toBe("sibling work\n");
    }
  });

  test("an overlap alongside a file only the host has: both land, the overlap is named", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "mac line\n");
    fs.writeFileSync(path.join(remoteRepo, "host-only.txt"), "new on host\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "tracked.txt"), "laptop line\n");
    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok && res.conflicts).toEqual(["tracked.txt"]);
    expect(fs.readFileSync(path.join(local, "host-only.txt"), "utf-8")).toBe("new on host\n");
    expect(git(local, ["diff", "--cached", "--name-only"])).toBe("");
  });

  test("a file the host created that this folder already has: identical is skipped, different is merged with markers, the rest still lands", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "same.txt"), "same\n");
    fs.writeFileSync(path.join(remoteRepo, "notes.md"), "host notes\n");
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "host edit\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "same.txt"), "same\n");
    fs.writeFileSync(path.join(local, "notes.md"), "laptop notes\n");

    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok && res.conflicts).toEqual(["notes.md"]);
    expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("host edit\n");
    expect(fs.readFileSync(path.join(local, "same.txt"), "utf-8")).toBe("same\n");
    const notes = fs.readFileSync(path.join(local, "notes.md"), "utf-8");
    expect(notes).toContain("laptop notes");
    expect(notes).toContain("host notes");
  });

  test("files the config mirror wrote on the host stay this folder's: a newer copy here is kept, the rest still lands", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    fs.writeFileSync(path.join(remoteRepo, "AGENTS.md"), "mirror copy from earlier\n");
    fs.writeFileSync(path.join(remoteRepo, "tracked.txt"), "host edit\n");
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "AGENTS.md"), "edited here since\n");
    const res = await applySnapshotFastForward(local, ref, { skip: ["AGENTS.md"] });
    expect(res.ok && res.conflicts).toEqual([]);
    expect(fs.readFileSync(path.join(local, "AGENTS.md"), "utf-8")).toBe("edited here since\n");
    expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("host edit\n");
  });

  test("a host that changed nothing changes nothing here", async () => {
    const { local, remoteRepo, ref } = await remoteWithWork();
    runRemoteScript(remoteRepo, ref);
    git(local, ["fetch", "--force", remoteRepo, `${ref}:${ref}`]);
    fs.writeFileSync(path.join(local, "tracked.txt"), "local edit\n");
    const res = await applySnapshotFastForward(local, ref);
    expect(res.ok && res.appliedWork).toBe(false);
    expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf-8")).toBe("local edit\n");
  });

  test("a missing/garbage ref reports rather than throws", async () => {
    const { cwd } = repo();
    const res = await applySnapshotFastForward(cwd, "refs/codecast/back/nope");
    expect(res.ok).toBe(false);
  });
});

// The bug this guards: ~50 sessions on this machine live in ~6 checkouts. Keying
// snapshots per session meant N identical trees snapshotted and N near-identical
// commits pushed to N refs — and any agent's edit invalidated every sibling's
// cached tree hash at once, so the throttle never engaged and a given repo's
// snapshot could go hours stale despite pushing constantly.
describe("sessions sharing a checkout share one snapshot", () => {
  test("two snapshots of the same tree are the SAME commit object", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "shared\n");
    const a = (await createWipSnapshot(cwd))!;
    const b = (await createWipSnapshot(cwd))!;
    // Identical sha is what lets one upload serve every sibling session.
    expect(b.sha).toBe(a.sha);
    expect(b.tree).toBe(a.tree);
  });

  test("one push fans the same commit out to every sibling's ref", async () => {
    const { cwd, remote } = repo();
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "shared\n");
    const snap = (await createWipSnapshot(cwd))!;
    const ids = ["convA", "convB", "convC"];
    expect((await pushWipSnapshot(cwd, { remote, conversationIds: ids, sha: snap.sha })).ok).toBe(true);

    const url = git(cwd, ["remote", "get-url", remote]);
    for (const id of ids) {
      const out = execFileSync("git", ["ls-remote", url, wipRef(id)], { encoding: "utf-8" });
      expect(out).toContain(snap.sha);
    }
  });

  test("an empty session list is a no-op, not a malformed push", async () => {
    const { cwd, remote } = repo();
    const snap = (await createWipSnapshot(cwd))!;
    expect((await pushWipSnapshot(cwd, { remote, conversationIds: [], sha: snap.sha })).ok).toBe(true);
  });
});

describe("createWipSnapshotStrict (the cloud seed, ct-49433)", () => {
  test("ignored workspace parents do not break a snapshot or include secrets", async () => {
    const { cwd } = repo();
    fs.appendFileSync(path.join(cwd, ".gitignore"), ".codecast/\n");
    fs.mkdirSync(path.join(cwd, ".codecast"));
    fs.writeFileSync(path.join(cwd, ".codecast/tracked.txt"), "old");
    git(cwd, ["add", "-f", ".codecast/tracked.txt"]);
    git(cwd, ["commit", "-qm", "tracked ignored fixture"]);
    fs.writeFileSync(path.join(cwd, ".codecast/tracked.txt"), "new");
    fs.mkdirSync(path.join(cwd, ".codecast/workspaces/private"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast/workspaces/private/Cookies"), "private cookie");
    fs.writeFileSync(path.join(cwd, " literal[1].txt"), "literal path\n");
    fs.unlinkSync(path.join(cwd, "tracked.txt"));
    const index = fs.readFileSync(path.join(cwd, ".git/index"));
    const snap = (await createWipSnapshotStrict(cwd, { exclude: CLOUD_SEED_EXCLUDES }))!;
    expect(git(cwd, ["show", `${snap.sha}: literal[1].txt`])).toBe("literal path");
    const files = git(cwd, ["ls-tree", "-r", "--name-only", snap.sha]);
    expect(files).not.toContain(".env");
    expect(files).not.toContain("Cookies");
    expect(files.split("\n")).not.toContain("tracked.txt");
    expect(git(cwd, ["show", `${snap.sha}:.codecast/tracked.txt`])).toBe("new");
    expect(fs.readFileSync(path.join(cwd, ".git/index")).equals(index)).toBe(true);
  });

  test("excludes the workspace state dirs even when .gitignore does not, and keeps a tracked .codecast file as HEAD has it", async () => {
    const { cwd } = repo();
    // A tracked file under .codecast stays as committed; the excluded dirs never enter.
    fs.mkdirSync(path.join(cwd, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast", "workspace.toml"), "[setup]\n");
    git(cwd, ["add", ".codecast/workspace.toml"]);
    git(cwd, ["commit", "-qm", "manifest"]);
    fs.writeFileSync(path.join(cwd, ".codecast", "workspace.toml"), "[setup]\ninstall = ['x']\n"); // modified, must travel
    fs.mkdirSync(path.join(cwd, ".codecast/workspaces/w1/chrome-profile"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast/workspaces/w1/chrome-profile/Cookies"), "COOKIE_JAR");
    fs.mkdirSync(path.join(cwd, ".codecast/worktrees/w2"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast/worktrees/w2/f"), "another session's tree");
    fs.mkdirSync(path.join(cwd, ".codecast/logs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast/logs/setup.log"), "install output");
    fs.writeFileSync(path.join(cwd, "work.txt"), "untracked work");
    expect(git(cwd, ["status", "--porcelain"])).toContain(".codecast/workspaces/"); // not ignored on the laptop
    const snap = (await createWipSnapshotStrict(cwd, { exclude: CLOUD_SEED_EXCLUDES }))!;
    const files = git(cwd, ["ls-tree", "-r", "--name-only", snap.sha]).split("\n");
    expect(files).toContain("work.txt");
    expect(files).toContain(".codecast/workspace.toml");
    expect(git(cwd, ["show", `${snap.sha}:.codecast/workspace.toml`])).toBe("[setup]\ninstall = ['x']");
    expect(files.some((f) => f.includes("Cookies") || f.startsWith(".codecast/worktrees/") || f.startsWith(".codecast/logs/"))).toBe(false);
    expect(files).not.toContain(".env");
    expect(snap.dirty).toBe(true);
    expect(git(cwd, ["status", "--porcelain"])).toContain(".codecast/workspaces/"); // the laptop is untouched
  });

  test("dirty is what the snapshot carries: untracked content under an excluded dir alone is clean", async () => {
    const { cwd } = repo();
    fs.mkdirSync(path.join(cwd, ".codecast/workspaces/w1/chrome-profile"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast/workspaces/w1/chrome-profile/Cookies"), "COOKIE_JAR");
    fs.mkdirSync(path.join(cwd, ".codecast/logs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codecast/logs/setup.log"), "install output");
    expect(git(cwd, ["status", "--porcelain"])).toContain(".codecast/");
    const snap = (await createWipSnapshotStrict(cwd, { exclude: CLOUD_SEED_EXCLUDES }))!;
    expect(snap.tree).toBe(git(cwd, ["rev-parse", "HEAD^{tree}"]));
    expect(snap.dirty).toBe(false);
    expect(await snapshotTree(cwd, CLOUD_SEED_EXCLUDES)).toBe(snap.tree);
    // Without the excludes the same tree is dirty, and a staged change counts too.
    expect((await createWipSnapshotStrict(cwd))!.dirty).toBe(true);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "staged\n");
    git(cwd, ["add", "tracked.txt"]);
    expect((await createWipSnapshotStrict(cwd, { exclude: CLOUD_SEED_EXCLUDES }))!.dirty).toBe(true);
  });

  test("a worktree nested under an untracked dir is not recorded as a gitlink; files beside it are", async () => {
    const { cwd } = repo();
    fs.mkdirSync(path.join(cwd, "worktrees"));
    git(cwd, ["worktree", "add", "-q", "-b", "w1", path.join(cwd, "worktrees", "w1")]);
    fs.writeFileSync(path.join(cwd, "worktrees", "notes.txt"), "real\n");
    const snap = (await createWipSnapshotStrict(cwd))!;
    expect(git(cwd, ["ls-tree", "-r", snap.tree]).split("\n").filter((l) => l.startsWith("160000 "))).toEqual([]);
    expect(git(cwd, ["ls-tree", "-r", "--name-only", snap.tree]).split("\n")).toContain("worktrees/notes.txt");
  });

  test("returns null only for no HEAD; a clean tree snapshots to HEAD's own tree", async () => {
    const empty = tmpdir("empty");
    git(empty, ["init", "-q", "-b", "main"]);
    expect(await createWipSnapshotStrict(empty)).toBeNull();
    expect(await createWipSnapshotStrict(tmpdir("plain"))).toBeNull();
    const { cwd } = repo();
    const snap = (await createWipSnapshotStrict(cwd))!;
    expect(snap.dirty).toBe(false);
    expect(snap.tree).toBe(git(cwd, ["rev-parse", "HEAD^{tree}"]));
    expect(git(cwd, ["rev-parse", `${snap.sha}^`])).toBe(snap.base);
  });

  test("a git failure after HEAD resolves throws with git's stderr, where the lenient variant returns null", async () => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, "locked.txt"), "unreadable");
    fs.chmodSync(path.join(cwd, "locked.txt"), 0o000);
    try {
      let error: any;
      try { await createWipSnapshotStrict(cwd); } catch (e) { error = e; }
      expect(error).toBeDefined();
      expect(String(error.stderr ?? error.message)).toMatch(/locked\.txt|Permission denied/);
      expect(await createWipSnapshot(cwd)).toBeNull();
    } finally {
      fs.chmodSync(path.join(cwd, "locked.txt"), 0o644);
    }
  });
});

describe("knownValuesInPush", () => {
  const VALUE = "zz-Vault-Value-7731qx";
  afterEach(() => setKnownValuesForTest(null));

  test("names the file and the secret for a value in any turn the push carries, even one deleted since", async () => {
    const { cwd } = repo();
    setKnownValuesForTest([{ value: VALUE, name: "zz-key", vault: true }]);
    fs.writeFileSync(path.join(cwd, "creds.json"), `{"token":"${VALUE}"}\n`);
    const first = (await createTurnSnapshot(cwd))!;
    fs.rmSync(path.join(cwd, "creds.json"));
    fs.writeFileSync(path.join(cwd, "notes.txt"), "nothing secret\n");
    const tip = (await createTurnSnapshot(cwd))!;
    expect(tip.prev).toBe(first.sha);
    const found = await knownValuesInPush(cwd, tip.sha, [tip.base], knownValueNames);
    expect(found).toEqual([{ path: "creds.json", names: ["zz-key"] }]);
    expect(JSON.stringify(found)).not.toContain(VALUE);
    // Pushed already: only what is new since then is read.
    expect(await knownValuesInPush(cwd, tip.sha, [tip.base, first.sha], knownValueNames)).toEqual([]);
    // A last pushed snapshot git has since dropped is ignored, not an error.
    expect(await knownValuesInPush(cwd, tip.sha, [tip.base, "0".repeat(40)], knownValueNames)).toHaveLength(1);
  });

  test("a binary file holding the value and a plain text file are not reported", async () => {
    const { cwd } = repo();
    setKnownValuesForTest([{ value: VALUE, name: "zz-key", vault: true }]);
    fs.writeFileSync(path.join(cwd, "blob.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(VALUE)]));
    fs.writeFileSync(path.join(cwd, "plain.txt"), "hello\n");
    const snap = (await createTurnSnapshot(cwd))!;
    expect(await knownValuesInPush(cwd, snap.sha, [snap.base], knownValueNames)).toEqual([]);
  });
});

/** Take both snapshot slots; the returned call gives them back. */
function holdSlots(): () => Promise<unknown> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = [snapshotAdds.run(() => gate), snapshotAdds.run(() => gate)];
  return () => { release(); return Promise.all(held); };
}
async function untilQueued(count: number): Promise<void> {
  await pollUntil(() => snapshotAdds.waiting() >= count, `${count} snapshot adds to queue for a slot`);
}

describe("queued snapshot adds share two slots", () => {
  test("an add past the second waits for a slot, and each runs single-threaded on its own index", async () => {
    const { cwd } = repo();
    const dir = tmpdir("indexes");
    const before = git(cwd, ["write-tree"]);
    const trace = (i: number) => path.join(dir, `trace-${i}`);
    const release = holdSlots();
    const adds = [0, 1].map(async (i) => {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, `index-${i}`), GIT_TRACE2_EVENT: trace(i), GIT_TRACE2_CONFIG_PARAMS: "core.preloadindex,index.threads" };
      await snapshotAdd(cwd, ["add", "-A", "--", "."], env, new AbortController().signal);
      return execFileSync("git", ["-C", cwd, "write-tree"], { encoding: "utf-8", env: { ...process.env, GIT_INDEX_FILE: env.GIT_INDEX_FILE } }).trim();
    });
    try {
      await untilQueued(2);
      await Bun.sleep(100);
      // Neither git has started: no trace, and both still queued.
      expect([0, 1].map((i) => fs.existsSync(trace(i)))).toEqual([false, false]);
      expect(snapshotAdds.waiting()).toBe(2);
    } finally {
      await release();
    }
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
    const pending = createTurnSnapshot(cwd, { paths, queue: true });
    let waited = 0;
    try {
      await untilQueued(1);
      const queuedAt = Date.now();
      await Bun.sleep(500);
      waited = Date.now() - queuedAt;
    } finally {
      await release();
    }
    const snap = (await pending)!;
    expect(snap.changedPaths).toEqual(["tracked.txt"]);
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
      expect({ otherDone, waiting: snapshotAdds.waiting() }).toEqual({ otherDone: false, waiting: 1 });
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
