// An old bookmark (a remote-tracking ref of a branch its remote deleted) is no proof that work is safe. Real git, with
// bare repositories as remotes.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fetchRemote, pruning } from "./gitFetch";
import { resetGitPlaneState, sweepGitPlane } from "./gitPlane";
import { moveCloneKeepReason } from "./hostDiskSweep";
import { blockedBranches, remotesNow } from "./remoteNow";
import { ownReservationIs } from "./test-helpers/ownReservation";
import { LANDED_REF } from "./remote/session-move";
import { BACKUP_REFS, DestroyRefused, fetchRemotes } from "./workspace/destroyGuard";
import { acquireWorkspace, destroyWorkspace } from "./workspace/lifecycle";
import { releaseSessionWorktree } from "./worktreeGc";
import { surveyTree } from "./worktreeSurvey";

setDefaultTimeout(60_000);
let base: string, repo: string, remote: string, saved: string | undefined;
const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const has = (cwd: string, ref: string) => { try { run(cwd, "rev-parse", "--verify", "--quiet", ref); return true; } catch { return false; } };
const commit = (cwd: string, file: string, text = file) => { fs.writeFileSync(path.join(cwd, file), text); run(cwd, "add", file); run(cwd, "commit", "-qm", `add ${file}`); return run(cwd, "rev-parse", "HEAD"); };
const make = async (name: string) => (await acquireWorkspace(repo, name, { skipSetup: true, skipHooks: true, skipPool: true })).workspace.path;
const destroy = (name: string) => destroyWorkspace(repo, name).then((r) => String(r), (e) => { expect(e).toBeInstanceOf(DestroyRefused); return (e as Error).message; });
const release = async (tree: string) => { const v = await releaseSessionWorktree(tree); return v.action === "kept" ? v.reason : v.action; };
/** Something done at the remote by someone else, seen here only when asked. */
const elsewhere = (work: (at: string) => void) => {
  const at = fs.mkdtempSync(path.join(base, "elsewhere-"));
  execFileSync("git", ["clone", "-q", remote, at], { stdio: "ignore" });
  work(at);
};
const deleteThere = (branch: string) => run(remote, "update-ref", "-d", `refs/heads/${branch}`);
/** Origin gets an address of another machine, which the sweep needs, and is served by the same folder. */
const readsAsReal = () => {
  run(repo, "remote", "set-url", "origin", "git@example.invalid:r.git");
  fs.writeFileSync(path.join(base, "serve"), `#!/bin/sh\nexec git upload-pack ${remote}\n`, { mode: 0o755 });
  run(repo, "config", "core.sshCommand", path.join(base, "serve"));
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-now-")));
  saved = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(base, "host");
  ownReservationIs(null);
  repo = path.join(base, "repo");
  remote = path.join(base, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  run(repo, "config", "user.email", "t@t");
  run(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".codecast/\n");
  commit(repo, ".gitignore", ".codecast/\n");
  run(repo, "remote", "add", "origin", remote);
  run(repo, "push", "-q", "-u", "origin", "main");
  run(repo, "remote", "set-head", "origin", "main");
  resetGitPlaneState();
});
afterEach(() => {
  if (saved === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = saved;
  fs.rmSync(base, { recursive: true, force: true });
});

describe("no fetch deletes a bookmark", () => {
  for (const pruneSet of [false, true]) {
    test(`the shared fetch, the destroy's and the sweep's${pruneSet ? ", with fetch.prune and remote.origin.prune set" : ""}`, async () => {
      if (pruneSet) for (const key of ["fetch.prune", "remote.origin.prune"]) run(repo, "config", key, "true");
      run(repo, "push", "-q", "origin", "main:refs/heads/gone", "main:refs/backup/s1");
      await fetchRemotes(repo);
      expect(has(repo, `${BACKUP_REFS}origin/s1`)).toBe(true);
      deleteThere("gone");
      run(remote, "update-ref", "-d", "refs/backup/s1");
      expect(await fetchRemotes(repo)).toBeNull();
      expect(await fetchRemote(repo, ["origin", "--quiet"])).toMatchObject({ ok: true });
      readsAsReal();
      expect((await sweepGitPlane([{ root: repo, conversationIds: [] }], { resolveCanonical: async () => undefined, onRemoteUsable: () => {}, refreshReservation: async () => {}, log: () => {} }))[0].fetch_ok).toBe(true);
      expect([has(repo, "refs/remotes/origin/gone"), has(repo, `${BACKUP_REFS}origin/s1`)]).toEqual([true, true]);
    });
  }

  test("no source of the CLI asks a fetch to prune", () => {
    const flag = `--${"prune"}`;
    const found = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((f) => !/\.test\.ts$|(^|\/)test-helpers\//.test(f) && fs.readFileSync(path.join(import.meta.dir, f), "utf-8").includes(flag));
    // The one place that can, for a caller with a plan (goneNames.ts), and it is switched off.
    expect(found).toEqual(["gitFetch.ts"]);
    expect(fs.readFileSync(path.join(import.meta.dir, "gitFetch.ts"), "utf-8").split(flag).length).toBe(2);
    expect(pruning.allowed).toBe(false);
    // A fetch of a whole remote that git runs by itself would follow the person's fetch.prune.
    const whole = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((f) => !/\.(test|testkit)\.ts$|(^|\/)test-helpers\//.test(f)).flatMap((f) => fs.readFileSync(path.join(import.meta.dir, f), "utf-8").split("\n").filter((l) => /"fetch"(, "-[^"]*")*, ("origin"|remote)\]/.test(l) && !l.includes('"--no-prune"')).map((l) => `${f}: ${l.trim()}`));
    expect(whole).toEqual([]);
    // The one that travels as source and cannot share gitFetch.ts: each of its fetches says so itself.
    const runner = fs.readFileSync(path.join(import.meta.dir, "run", "hostRunner.ts"), "utf-8").split("\n").filter((l) => l.includes('"fetch"'));
    expect(runner.length).toBeGreaterThan(0);
    expect(runner.filter((l) => !l.includes('"--no-prune"'))).toEqual([]);
  });
});

describe("commits only an old bookmark reaches", () => {
  test("a branch deleted at origin: destroy refuses, the collector keeps; while it is there, destroy lets the tree go", async () => {
    const tree = await make("work");
    commit(tree, "only-here");
    run(tree, "push", "-q", "origin", "HEAD:refs/heads/work");
    run(repo, "fetch", "-q", "origin");
    deleteThere("work");
    expect(has(repo, "refs/remotes/origin/work")).toBe(true);
    expect(await destroy("work")).toContain("1 commit on no remote");
    expect(await release(tree)).toBe("1 commit(s) not on origin");
    expect(fs.existsSync(path.join(tree, "only-here"))).toBe(true);

    run(tree, "push", "-q", "origin", "HEAD:refs/heads/work");
    expect(await destroy("work")).toBe("released");
  });

  test("a backup ref deleted at origin holds nothing", async () => {
    const tree = await make("parked");
    commit(tree, "only-here");
    run(tree, "push", "-q", "origin", "HEAD:refs/backup/s1");
    await fetchRemotes(repo);
    run(remote, "update-ref", "-d", "refs/backup/s1");
    expect(await destroy("parked")).toContain("1 commit on no remote");
    run(tree, "push", "-q", "origin", "HEAD:refs/backup/s1");
    expect(await destroy("parked")).toBe("released");
  });

  test("the default branch renamed at origin: the old name proves nothing, the new one does", async () => {
    const tree = await make("renamed");
    commit(tree, "only-here");
    const first = run(repo, "rev-parse", "main");
    run(tree, "push", "-q", "origin", "HEAD:refs/heads/main");
    // Someone starts the default branch over under another name, without this work.
    run(remote, "update-ref", "refs/heads/trunk", first);
    run(remote, "symbolic-ref", "HEAD", "refs/heads/trunk");
    deleteThere("main");
    expect(has(repo, "refs/remotes/origin/main")).toBe(true);
    expect(await destroy("renamed")).toContain("1 commit on no remote");
    expect(await release(tree)).toBe("1 commit(s) not on origin");

    const other = await make("renamed-2");
    commit(other, "landed");
    run(other, "push", "-q", "origin", "HEAD:refs/heads/trunk");
    expect(await destroy("renamed-2")).toBe("released");
  });

  test("squash-merged and its branch deleted: goes, by content, though the merge was never fetched", async () => {
    for (const [name, go] of [["squash-a", () => destroy("squash-a")], ["squash-b", () => release(path.join(repo, ".codecast", "worktrees", "squash-b"))]] as const) {
      const tree = await make(name);
      commit(tree, `${name}-1`);
      commit(tree, `${name}-2`);
      run(tree, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
      elsewhere((at) => { run(at, "merge", "-q", "--squash", `origin/${name}`); run(at, "commit", "-qm", "squashed"); run(at, "push", "-q", "origin", "HEAD:main"); });
      deleteThere(name);
      expect(await go()).toBe("released");
    }
  });

  test("a move clone: kept once the branch it pushed is deleted, gone while the work is on the remote, even below newer commits", async () => {
    const clone = path.join(base, "clone");
    execFileSync("git", ["clone", "-q", remote, clone]);
    run(clone, "update-ref", LANDED_REF, "HEAD");
    commit(clone, "made-here");
    run(clone, "push", "-q", "origin", "HEAD:refs/heads/moved");
    expect(await moveCloneKeepReason(clone)).toBeNull();
    elsewhere((at) => { run(at, "checkout", "-q", "moved"); commit(at, "on-top"); run(at, "push", "-q", "origin", "moved"); });
    expect(await moveCloneKeepReason(clone)).toBeNull();
    deleteThere("moved");
    expect(has(clone, "refs/remotes/origin/moved")).toBe(true);
    expect(await moveCloneKeepReason(clone)).toBe("commits made on this host");
  });

  test("the survey names a reset commit that only an old bookmark reaches, and reads it for secrets; one still on the remote is neither", async () => {
    const look = async (name: string, file: string, text: string, gone: boolean) => {
      const tree = await make(name);
      const oid = commit(tree, file, text);
      run(tree, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
      run(repo, "fetch", "-q", "origin");
      if (gone) deleteThere(name);
      run(tree, "reset", "-q", "--hard", "HEAD^");
      // Its own key per tree: the answer of a minute ago is from before this branch went.
      const link = path.join(base, `as-${name}`);
      fs.symlinkSync(repo, link);
      return { oid, survey: await surveyTree(link, name, tree, { idleMs: 0, now: Date.now() + 86_400_000 }) };
    };
    const secret = `-----BEGIN ${"RSA"} PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n`;
    const plain = await look("reset", "plain.txt", "x", true);
    expect(plain.survey).toMatchObject({ lost: [plain.oid] });
    expect((await look("there", "plain.txt", "y", false)).survey).toMatchObject({ lost: [] });
    expect((await look("leak", "note.txt", secret, true)).survey).toMatchObject({ stays: expect.stringContaining("looks like a secret") });
    expect((await look("leak-there", "note.txt", secret, false)).survey).toMatchObject({ lost: [] });
  });

  test("a remote that does not answer keeps everything", async () => {
    const [a, b, c] = [await make("silent-a"), await make("silent-b"), await make("silent-c")];
    for (const t of [a, b, c]) { commit(t, path.basename(t)); run(t, "push", "-q", "origin", `HEAD:refs/heads/${path.basename(t)}`); }
    const clone = path.join(base, "clone");
    execFileSync("git", ["clone", "-q", remote, clone]);
    run(clone, "update-ref", LANDED_REF, "HEAD");
    commit(clone, "made-here");
    run(clone, "push", "-q", "origin", "HEAD:refs/heads/moved");
    fs.renameSync(remote, `${remote}.away`);
    expect(await destroy("silent-a")).toContain("could not fetch origin");
    expect(await release(b)).toBe("cannot tell whether its commits are on origin");
    expect(await moveCloneKeepReason(clone)).toContain("could not ask origin");
    expect(await surveyTree(repo, "silent-c", c, { idleMs: 0, now: Date.now() + 86_400_000 })).toMatchObject({ stays: expect.stringContaining("could not ask origin") });
  });
});

describe("a branch `a/b` where the old bookmark `a` stands", () => {
  const ghost = () => {
    run(repo, "push", "-q", "origin", "main:refs/heads/a");
    deleteThere("a");
    elsewhere((at) => { commit(at, "newer"); run(at, "push", "-q", "origin", "HEAD:main", "HEAD:refs/heads/a/b"); });
  };
  const sweep = async (said: string[], now: number) => (await sweepGitPlane([{ root: repo, conversationIds: [] }], { resolveCanonical: async () => undefined, onRemoteUsable: () => {}, refreshReservation: async () => {}, mintDeviceKey: async () => { said.push("minted"); return undefined; }, log: (l) => said.push(l) }, now))[0];

  test("the fetch exits 1 with main through, and the sweep counts it as served, said once", async () => {
    ghost();
    readsAsReal();
    const said: string[] = [];
    expect(await fetchRemote(repo, ["origin", "--quiet"])).toMatchObject({ ok: false, code: 1 });
    for (const now of [600_000, 1_200_000]) {
      const state = await sweep(said, now);
      expect(state).toMatchObject({ fetch_ok: true, fetched_at: now, behind: 1 });
      expect([state.error, state.needs_access]).toEqual([undefined, undefined]);
    }
    expect(said).toEqual([expect.stringContaining("an old bookmark stands where a/b would be stored")]);
    expect(has(repo, "refs/remotes/origin/a")).toBe(true);
  });

  test("the other way round, a branch `a` where the old bookmark `a/b` stands, counts the same", async () => {
    run(repo, "push", "-q", "origin", "main:refs/heads/a/b");
    deleteThere("a/b");
    run(remote, "update-ref", "refs/heads/a", run(repo, "rev-parse", "main"));
    expect(await blockedBranches(repo, "origin")).toEqual(["a"]);
  });

  test("a fetch that could not store the default branch stays a failure", async () => {
    ghost();
    readsAsReal();
    fs.writeFileSync(path.join(repo, ".git", "refs", "remotes", "origin", "main.lock"), "");
    expect((await sweep([], 600_000)).fetch_ok).toBe(false);
  });

  test("destroy goes by what the remote has: landed work goes, commits on no remote stay, and a fetch that failed otherwise refuses both", async () => {
    const landed = await make("landed");
    commit(landed, "landed");
    run(landed, "push", "-q", "origin", "HEAD:refs/heads/landed");
    const open = await make("open");
    commit(open, "open");
    ghost();
    const lock = path.join(repo, ".git", "refs", "remotes", "origin", "main.lock");
    fs.writeFileSync(lock, "");
    expect(await destroy("landed")).toContain("could not fetch origin");
    expect(fs.existsSync(landed)).toBe(true);
    fs.rmSync(lock);
    expect(await destroy("landed")).toBe("released");
    expect(await destroy("open")).toContain("1 commit on no remote");
    expect(fs.existsSync(open)).toBe(true);
  });
});

test("remotesNow asks every remote, reads extra refspecs, and changes no ref", async () => {
  const second = path.join(base, "second.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", second]);
  run(repo, "remote", "add", "other", second);
  run(repo, "config", "--add", "remote.origin.fetch", "+refs/pull/*:refs/remotes/pull/*");
  const oid = run(repo, "commit-tree", "-m", "a pull", "HEAD^{tree}");
  run(repo, "push", "-q", "origin", `${oid}:refs/pull/7`);
  const refs = run(repo, "for-each-ref");
  const now = await remotesNow(repo);
  expect(now).toMatchObject({ main: { here: true, name: "origin/main", oid: run(repo, "rev-parse", "main") } });
  expect("tips" in now && now.tips).toContain(oid);
  expect(run(repo, "for-each-ref")).toBe(refs);
  fs.renameSync(second, `${second}.away`);
  expect(await remotesNow(repo)).toMatchObject({ failed: expect.stringContaining("could not ask other") });
});
