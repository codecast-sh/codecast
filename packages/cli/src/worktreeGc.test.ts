import { afterEach, beforeEach, describe, expect, spyOn, test, setDefaultTimeout } from "bun:test";

// Seeded-worktree cases read whole trees with the sync program (cloud/syncSide.ts); a loaded machine needs the room.
setDefaultTimeout(60_000);
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { createGitCapabilityStore } from "./gitCapability";
import { functionBlock } from "./test-helpers/sourceRegion";
import { contentKeepReason, keepReason, lockHolds, probeWorktree, releaseSessionMadeWorktrees, releaseSessionWorktree, releaseTree, runTreesInUseVia, type WorktreeProbe } from "./worktreeGc";
import { sweepLockPath, sweepTrashDetached, TRASH_PREFIX, worktreeRoots, WORKTREES_DIR } from "./workspace/trash";
import { acquireWorkspace } from "./workspace/lifecycle";
import { recordAgentFiles } from "./workspace/agentFiles";
import { readState, recordWorkspaceSession, writeState } from "./workspace/contract";

// The sync program requires its modules, so a read made to fail is mocked on what require returns.
const fsHere: typeof fs = createRequire(import.meta.url)("node:fs");
const fspHere = fsHere.promises;

let savedCodecastDir: string | undefined;
const repos: string[] = [];
beforeEach(() => {
  savedCodecastDir = process.env.CODECAST_DIR;
  // The git capability cache is a host file; keep the suite out of the user's.
  process.env.CODECAST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "wtgc-home-"));
});
afterEach(() => {
  for (const dir of [process.env.CODECAST_DIR!, ...repos.splice(0)]) fs.rmSync(dir, { recursive: true, force: true });
  if (savedCodecastDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedCodecastDir;
});

test("daemon GC is opt-in for retirement, never account or agent recycling", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  const kill = source.slice(source.indexOf("async function killConversationBackends("), source.indexOf("async function killConversationBackendsForAgentSwitch("));
  expect(kill).toContain("retireWorkspace = false");
  expect(kill).toContain("if (retireWorkspace && gcCwd && (teardown.killedAppServer || teardown.killedSdk || teardownPlan.reapPidTree)");
  // Only the explicit kill command retires, and a kill that says the worktree is
  // someone else's (a workflow station's, shared by its run) keeps it.
  expect(source.match(/killConversationBackends\(\w+, [\w("]+\)?"?, \w+, [^\n]*?\)(?=;)/g)).toEqual([
    "killConversationBackends(conversationId, fateOfKill(parsed), sessionIdHint, parsed.keep_workspace !== true)",
  ]);
  // An account switch stops a session to resume it: neither of its two ways out asks for retirement.
  expect(fs.readFileSync(path.join(import.meta.dir, "accountSwitchRestart.ts"), "utf8")).not.toMatch(/retire|releaseSession/);
  expect(source).toContain("killConversationBackends(conversationId, \"continues\", sessionId, false, { ready })");
  expect(source).toContain("restartForAccountSwitch(convId, sessionIds[convId])");
});

describe("keepReason", () => {
  test("clean and on origin → release", () => {
    expect(keepReason({ dirty: false, aheadOfOrigin: 0, contentInBase: true })).toBeNull();
  });
  test("dirty, ahead, or unknown → keep, with the reason", () => {
    expect(keepReason({ dirty: true, aheadOfOrigin: 0, contentInBase: true })).toBe("uncommitted changes");
    expect(keepReason({ dirty: false, aheadOfOrigin: 2, contentInBase: false })).toBe("2 commit(s) not on origin");
    expect(keepReason({ dirty: false, aheadOfOrigin: null, contentInBase: false })).toMatch(/cannot tell/);
  });
  test("content already on the base outranks the commit count", () => {
    expect(keepReason({ dirty: false, aheadOfOrigin: 3, contentInBase: true })).toBeNull();
    expect(keepReason({ dirty: false, aheadOfOrigin: null, contentInBase: true })).toBeNull();
  });
  test("a seeded worktree: no host-only work releases even when dirty and ahead; host-only work keeps; unknown falls through (ct-49433)", () => {
    expect(keepReason({ dirty: true, aheadOfOrigin: 3, contentInBase: false, hostOnlyWork: false })).toBeNull();
    expect(keepReason({ dirty: true, aheadOfOrigin: 3, contentInBase: false, hostOnlyWork: true })).toBe("changes since the laptop seed");
    expect(keepReason({ dirty: true, aheadOfOrigin: 3, contentInBase: false, hostOnlyWork: null })).toBe("uncommitted changes");
  });
});

function sh(cwd: string, cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repo with an "origin" clone, so origin/main exists and worktrees can be probed. */
function makeRepo(): { origin: string; repo: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wtgc-"));
  repos.push(dir);
  const origin = path.join(dir, "origin");
  fs.mkdirSync(origin);
  sh(origin, "git", ["init", "-q", "-b", "main"]);
  sh(origin, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]);
  const repo = path.join(dir, "repo");
  sh(dir, "git", ["clone", "-q", origin, repo]);
  return { origin, repo };
}

function commit(cwd: string, message: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), body);
  sh(cwd, "git", ["add", "-A"]);
  sh(cwd, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message]);
}

/** A worktree of `repo` at `.codecast/worktrees/<name>`, on its own branch. */
function addWorktree(repo: string, name: string): string {
  const wt = path.join(repo, ".codecast", "worktrees", name);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  sh(repo, "git", ["worktree", "add", "-q", "-b", `codecast/${name}`, wt]);
  return wt;
}

describe("releaseSessionWorktree", () => {
  test("keeps shared worktrees and fails closed when the session roster is unavailable", async () => {
    const { repo } = makeRepo();
    const wt = path.join(repo, ".codecast", "worktrees", "shared");
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    sh(repo, "git", ["worktree", "add", "-q", "-b", "codecast/shared", wt]);
    expect(await releaseSessionWorktree(wt, () => {}, async () => true)).toMatchObject({ action: "kept", reason: "another session uses this worktree" });
    expect(await releaseSessionWorktree(wt, () => {}, async () => { throw new Error("offline"); })).toMatchObject({ action: "kept", reason: "cannot verify exclusive session ownership" });
    expect(fs.existsSync(wt)).toBe(true);
    expect(await releaseSessionWorktree(wt, () => {}, async () => false)).toMatchObject({ action: "released" });
  }, 30_000);
  test("a session that continues keeps the worktree a program it left running sits in, until that program is gone", async () => {
    const { processSittingIn } = await import("./daemon");
    const { repo } = makeRepo();
    const wt = addWorktree(repo, "dev-server");
    fs.mkdirSync(path.join(wt, "app"));
    const program = spawn("sleep", ["900"], { cwd: path.join(wt, "app"), stdio: "ignore" });
    const release = () => releaseSessionWorktree(wt, () => {}, async () => false, undefined, processSittingIn);
    expect(await release()).toMatchObject({ action: "kept", reason: "a running process sits in it" });
    const gone = new Promise((r) => program.once("exit", r));
    program.kill("SIGKILL");
    await gone;
    expect(await release()).toMatchObject({ action: "released" });
    expect(fs.existsSync(wt)).toBe(false);
  }, 30_000);
  test("ignores paths that are not codecast worktrees", async () => {
    expect(await releaseSessionWorktree(undefined)).toEqual({ action: "skipped", reason: "no cwd" });
    expect((await releaseSessionWorktree("/tmp/plain")).action).toBe("skipped");
  });

  test("releases a clean worktree whose branch is on origin, keeps a dirty one", async () => {
    const { repo } = makeRepo();
    const wtDir = path.join(repo, ".codecast", "worktrees");
    fs.mkdirSync(wtDir, { recursive: true });
    const clean = path.join(wtDir, "clean-one");
    const dirty = path.join(wtDir, "dirty-one");
    sh(repo, "git", ["worktree", "add", "-q", "-b", "codecast/clean-one", clean]);
    sh(repo, "git", ["worktree", "add", "-q", "-b", "codecast/dirty-one", dirty]);
    fs.writeFileSync(path.join(dirty, "scratch.txt"), "work in progress");

    expect(await probeWorktree(clean)).toEqual({ dirty: false, aheadOfOrigin: 0, contentInBase: true });
    const released = await releaseSessionWorktree(path.join(clean, "packages"));
    expect(released.action).toBe("released");
    expect(fs.existsSync(clean)).toBe(false);

    const kept = await releaseSessionWorktree(dirty);
    expect(kept).toMatchObject({ action: "kept", reason: "uncommitted changes" });
    expect(fs.existsSync(dirty)).toBe(true);
  }, 30_000);

  test("keeps a worktree whose content is not on origin", async () => {
    const { repo } = makeRepo();
    const wt = addWorktree(repo, "ahead");
    commit(wt, "local work", { "feature.txt": "unmerged work\n" });
    expect(await probeWorktree(wt)).toMatchObject({ aheadOfOrigin: 1, contentInBase: false });
    const kept = await releaseSessionWorktree(wt);
    expect(kept).toMatchObject({ action: "kept", reason: "1 commit(s) not on origin" });
    expect(fs.existsSync(wt)).toBe(true);
  }, 30_000);

  test("releases a branch whose commits were squash merged into origin", async () => {
    const { origin, repo } = makeRepo();
    const wt = addWorktree(repo, "squashed");
    commit(wt, "step one", { "feature.txt": "half\n" });
    commit(wt, "step two", { "feature.txt": "half\nwhole\n" });
    // The merge lands on origin as one new commit: the branch stays 2 ahead.
    commit(origin, "squash merge (#1)", { "feature.txt": "half\nwhole\n" });

    // probeWorktree fetches, so the clone has not seen the merge yet.
    const probe = await probeWorktree(wt);
    expect(probe).toMatchObject({ dirty: false, aheadOfOrigin: 2, contentInBase: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
    expect(fs.existsSync(wt)).toBe(false);
  }, 30_000);

  test("releases a branch that was rebased onto a moved base before merging", async () => {
    const { origin, repo } = makeRepo();
    const wt = addWorktree(repo, "rebased");
    commit(wt, "feature", { "feature.txt": "work\n" });
    commit(origin, "someone else", { "other.txt": "unrelated\n" });
    commit(origin, "feature (rebased)", { "feature.txt": "work\n" });

    expect(await probeWorktree(wt)).toMatchObject({ aheadOfOrigin: 1, contentInBase: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
    expect(fs.existsSync(wt)).toBe(false);
  }, 30_000);

  test("a conflicting branch is content, not a merge proof", async () => {
    const { origin, repo } = makeRepo();
    const wt = addWorktree(repo, "conflict");
    commit(wt, "mine", { "feature.txt": "mine\n" });
    commit(origin, "theirs", { "feature.txt": "theirs\n" });

    expect(await probeWorktree(wt)).toMatchObject({ aheadOfOrigin: 1, contentInBase: false });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept" });
    expect(fs.existsSync(wt)).toBe(true);
  }, 30_000);
});

describe("fetching origin", () => {
  test("one fetch per repo covers a burst of releases", async () => {
    const { origin, repo } = makeRepo();
    const wt = addWorktree(repo, "burst");
    commit(wt, "work", { "feature.txt": "work\n" });
    expect(await probeWorktree(wt, { repoKey: repo })).toMatchObject({ aheadOfOrigin: 1, contentInBase: false });

    commit(origin, "merge the branch", { "feature.txt": "work\n" });
    // The next worktree of the same repo reuses that fetch, so it still reads
    // the origin refs from before the merge.
    expect(await probeWorktree(wt, { repoKey: repo })).toMatchObject({ aheadOfOrigin: 1, contentInBase: false });
    // A different repo is a different remote to refresh, and it sees the merge.
    expect(await probeWorktree(wt, { repoKey: `${repo}-other` })).toMatchObject({ contentInBase: true });
  }, 30_000);

  test("a failed fetch answers from the origin refs already on disk", async () => {
    const { origin, repo } = makeRepo();
    const wt = addWorktree(repo, "offline");
    sh(repo, "git", ["remote", "set-url", "origin", path.join(path.dirname(origin), "gone")]);

    expect(await probeWorktree(wt)).toEqual({ dirty: false, aheadOfOrigin: 0, contentInBase: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
    expect(fs.existsSync(wt)).toBe(false);
  }, 30_000);
});

describe("old git without merge-tree --write-tree", () => {
  /** A `git` that rejects `--write-tree` the way pre-2.38 git does, and logs the attempt. */
  function shimOldGit(dir: string, log: string): string {
    const realGit = execFileSync("command", ["-v", "git"], { encoding: "utf8", shell: "/bin/sh" }).trim();
    const bin = path.join(dir, "old-git-bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--write-tree" ]; then
    echo attempt >> ${JSON.stringify(log)}
    echo "error: unknown option \\\`write-tree'" >&2
    exit 129
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    return bin;
  }

  /** Probe in a child process, because a PATH shim only reaches a fresh spawn. */
  async function probeOnHost(worktree: string, env: Record<string, string>): Promise<WorktreeProbe> {
    const child = Bun.spawn(
      [process.execPath, "-e", `
        import { probeWorktree } from ${JSON.stringify(path.join(import.meta.dir, "worktreeGc.ts"))};
        console.log(JSON.stringify(await probeWorktree(${JSON.stringify(worktree)})));
      `],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } },
    );
    const out = await new Response(child.stdout).text();
    await child.exited;
    return JSON.parse(out.trim()) as WorktreeProbe;
  }

  test("falls back to the commit count, without retrying the rejected option each run", async () => {
    const { origin, repo } = makeRepo();
    const wt = addWorktree(repo, "old-host");
    commit(wt, "step one", { "feature.txt": "done\n" });
    commit(origin, "squash merge (#2)", { "feature.txt": "done\n" });

    const log = path.join(repo, "write-tree-attempts.log");
    const env = {
      PATH: `${shimOldGit(repo, log)}:${process.env.PATH}`,
      // This host's capability cache belongs to this host's git, shim included.
      CODECAST_DIR: path.join(repo, "old-host-home"),
    };
    const first = await probeOnHost(wt, env);
    expect(first).toMatchObject({ aheadOfOrigin: 1, contentInBase: false });
    expect(keepReason(first)).toBe("1 commit(s) not on origin");
    // A second run is a second process: it reads the cache instead of the option.
    expect(await probeOnHost(wt, env)).toMatchObject({ aheadOfOrigin: 1, contentInBase: false });
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["attempt"]);

    // The same cache file, seen by an upgraded git: a different version is a
    // different key, so the capability is probed again and the merge is visible.
    const cachePath = path.join(env.CODECAST_DIR, "git-capabilities.json");
    expect(JSON.parse(fs.readFileSync(cachePath, "utf8")).capabilities).toEqual({ "merge-tree-write-tree": false });
    const upgraded = createGitCapabilityStore({ cachePath, gitVersion: "git version 99.0.0" });
    expect(await probeWorktree(wt, { capabilities: upgraded })).toMatchObject({ aheadOfOrigin: 1, contentInBase: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
  }, 30_000);
});

describe("seeded worktrees (ct-49433): released when the laptop still holds all of it", () => {
  const opts = { skipSetup: true, skipHooks: true, skipBrowser: true, skipPool: true };
  let savedDir: string | undefined;
  beforeEach(() => { savedDir = process.env.CODECAST_DIR; });
  afterEach(() => { if (savedDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = savedDir; });

  /** A repo whose "laptop seed" is a feature commit ahead of origin/main plus a snapshot with an untracked file. */
  async function seeded(name: string, before?: (repo: string) => void) {
    const { repo } = makeRepo();
    before?.(repo);
    process.env.CODECAST_DIR = path.join(repo, "host-state");
    sh(repo, "git", ["checkout", "-qb", "feat/x"]);
    fs.writeFileSync(path.join(repo, "feature.txt"), "feature\n");
    sh(repo, "git", ["add", "feature.txt"]);
    sh(repo, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "feature"]);
    const base = sh(repo, "git", ["rev-parse", "HEAD"]);
    sh(repo, "git", ["checkout", "-q", "main"]);
    const idx = path.join(repo, "seed-index");
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    execFileSync("git", ["-C", repo, "read-tree", base], { env, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "wip.txt"), "wip\n");
    execFileSync("git", ["-C", repo, "add", "wip.txt"], { env, stdio: "ignore" });
    const tree = execFileSync("git", ["-C", repo, "write-tree"], { env, encoding: "utf-8" }).trim();
    fs.rmSync(path.join(repo, "wip.txt"));
    // commit-tree writes a commit, so it needs an identity like every other
    // commit here: a CI runner has none configured and git refuses outright.
    const snapshot = sh(repo, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", tree, "-p", base, "-m", "codecast wip snapshot"]);
    const ref = `refs/codecast/cloud/${name}`;
    sh(repo, "git", ["update-ref", ref, snapshot]);
    const r = await acquireWorkspace(repo, name, { ...opts, branch: "feat/x-" + name, startPoint: ref });
    sh(r.workspace.path, "git", ["reset", "-q", "--mixed", base]);
    return { repo, wt: r.workspace.path, base, ref };
  }

  test("HEAD at the seed base and a tree equal to the snapshot → released, and the seed ref + branch go with it", async () => {
    const { repo, wt, ref } = await seeded("s1");
    expect(sh(wt, "git", ["status", "--porcelain"])).toBe("?? wip.txt");
    const probe = await probeWorktree(wt, readState(repo, "s1"));
    expect(probe).toMatchObject({ dirty: true, aheadOfOrigin: 1, hostOnlyWork: false });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
    expect(fs.existsSync(wt)).toBe(false);
    expect(spawnSyncOk(repo, ["show-ref", "--verify", "--quiet", ref])).toBe(false);
    expect(sh(repo, "git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).split("\n")).not.toContain("feat/x-s1");
  });

  test("an extra edit or a new commit is host-only work → kept with 'changes since the laptop seed'", async () => {
    const edited = await seeded("s2");
    fs.writeFileSync(path.join(edited.wt, "extra.txt"), "host edit\n");
    expect(await releaseSessionWorktree(edited.wt)).toMatchObject({ action: "kept", reason: "changes since the laptop seed" });
    expect(fs.existsSync(edited.wt)).toBe(true);
    const committed = await seeded("s3");
    sh(committed.wt, "git", ["add", "wip.txt"]);
    sh(committed.wt, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "host commit"]);
    expect(await releaseSessionWorktree(committed.wt)).toMatchObject({ action: "kept", reason: "changes since the laptop seed" });
  });

  test("a setup file the start copied is no work until the host edits it; a credential file made on the host is", async () => {
    const { repo, wt } = await seeded("s5");
    const work = async () => (await probeWorktree(wt, readState(repo, "s5"))).hostOnlyWork;
    const write = (root: string, rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    for (const root of [path.join(repo, ".codecast/workspaces/s5/inputs"), wt]) write(root, "app/.env", "V=1\n");
    expect(await work()).toBe(false);
    write(wt, "app/.env", "V=2\n");
    expect(await work()).toBe(true);
    write(wt, "app/.env", "V=1\n");
    write(wt, "new.key", "K\n");
    expect(await work()).toBe(true);
    fs.rmSync(path.join(wt, "new.key"));
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
  });

  test("a file no snapshot carries keeps the worktree and is named, unless the start brought it", async () => {
    const { repo, wt } = await seeded("s7");
    const inputs = path.join(repo, ".codecast/workspaces/s7/inputs");
    fs.mkdirSync(inputs, { recursive: true });
    const probe = async () => keepReason(await probeWorktree(wt, readState(repo, "s7")));
    for (const at of [inputs, wt]) fs.writeFileSync(path.join(at, "intro.mp4"), "came\n");
    for (const f of ["server.pid", "app.sqlite-shm"]) fs.writeFileSync(path.join(wt, f), "1\n");
    fs.mkdirSync(path.join(wt, "node_modules/x"), { recursive: true });
    fs.writeFileSync(path.join(wt, "node_modules/x/demo.mp4"), "x\n");
    expect(await probe()).toBeNull();
    fs.writeFileSync(path.join(wt, "intro.mp4"), "cut\n");
    expect(await probe()).toBe("files that are only here: intro.mp4");
    fs.writeFileSync(path.join(wt, "intro.mp4"), "came\n");
    for (const f of ["clip.mp4", "app.sqlite-wal"]) {
      fs.writeFileSync(path.join(wt, f), "new\n");
      expect(await probe()).toBe(`files that are only here: ${f}`);
      fs.rmSync(path.join(wt, f));
    }
    // As big as the largest file a snapshot takes, and one byte more; sparse, so it costs no disk.
    fs.writeFileSync(path.join(wt, "dump.bin"), "");
    fs.truncateSync(path.join(wt, "dump.bin"), 101 * 1024 * 1024);
    expect(await probe()).toBe("files that are only here: dump.bin");
    fs.rmSync(path.join(wt, "dump.bin"));
    fs.mkdirSync(path.join(wt, "lib"));
    sh(path.join(wt, "lib"), "git", ["init", "-q"]);
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept", reason: "files that are only here: lib/" });
    fs.rmSync(path.join(wt, "lib"), { recursive: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
  });

  test("instructions and skills an agent wrote only here keep the worktree and are named; what the start brought does not", async () => {
    const agent = [".claude/settings.json", ".claude/skills/old/SKILL.md", "CLAUDE.local.md"];
    const write = (root: string, rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    const { repo, wt } = await seeded("s9", (root) => agent.forEach((f) => write(root, f, "{\"v\": 1}\n")));
    const probe = async () => keepReason(await probeWorktree(wt, readState(repo, "s9")));
    for (const f of agent) expect(fs.readFileSync(path.join(wt, f), "utf8")).toBe("{\"v\": 1}\n");
    expect(await probe()).toBeNull();
    // The mirror changes the main checkout's copies later; this worktree's are still what it was given.
    for (const f of agent) write(repo, f, "{\"v\": 2}\n");
    expect(await probe()).toBeNull();
    // What agent programs write for themselves.
    for (const f of [".claude/settings.json", ".claude/settings.local.json", ".claude/scheduled_tasks.lock", ".claude/todos/1.json", "app/.codex/sessions/1.jsonl", ".claude/skills/old/node_modules/x/a.js"]) write(wt, f, "own\n");
    expect(await probe()).toBeNull();
    for (const f of ["AGENTS.md", "app/AGENTS.md", ".claude/skills/new/SKILL.md", ".claude/skills/old/SKILL.md", "CLAUDE.local.md", ".codex/config.toml", ".mcp.json"]) {
      const was = fs.existsSync(path.join(wt, f)) ? fs.readFileSync(path.join(wt, f), "utf8") : null;
      write(wt, f, "written here\n");
      expect(await probe()).toBe(`files that are only here: ${f}`);
      if (was === null) fs.rmSync(path.join(wt, f)); else write(wt, f, was);
    }
    // A worktree from before the record is compared with the main checkout.
    fs.rmSync(path.join(repo, ".codecast/workspaces/s9/agent-files.json"));
    // Both named and nothing else, in whichever order the file system lists them.
    const [said, names] = (await probe())!.split(": ");
    expect(said).toBe("files that are only here");
    expect(names.split(", ").sort()).toEqual([".claude/skills/old/SKILL.md", "CLAUDE.local.md"]);
    for (const f of agent) write(repo, f, "{\"v\": 1}\n");
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
  });

  test("a clean, merged worktree stays while its agent files cannot be read, or are only there and git ignores them", async () => {
    const { repo, wt, ref } = await seeded("s10");
    fs.rmSync(path.join(wt, "wip.txt"));
    sh(wt, "git", ["reset", "-q", "--hard", "origin/main"]);
    fs.appendFileSync(path.join(repo, ".git/info/exclude"), ".claude/\n");
    const state = { ...readState(repo, "s10")!, seedBase: sh(wt, "git", ["rev-parse", "HEAD"]) };
    writeState(repo, state);
    sh(repo, "git", ["update-ref", "-d", ref]);
    const plans = path.join(wt, ".claude/plans");
    fs.mkdirSync(plans, { recursive: true });
    fs.writeFileSync(path.join(plans, "next.md"), "plan\n");
    expect(await probeWorktree(wt, state)).toMatchObject({ dirty: false, contentInBase: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept", reason: "files that are only here: .claude/plans/next.md" });
    // Root reads any folder, so the read is made to fail.
    const read = spyOn(fsHere, "readdirSync").mockImplementation(((real: typeof fs.readdirSync) => (at: string, ...rest: never[]) => {
      if (at === plans) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return real(at, ...rest);
    })(fsHere.readdirSync) as never);
    try {
      expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept", reason: "cannot tell which files are only here" });
    } finally { read.mockRestore(); }
    fs.rmSync(path.join(wt, ".claude"), { recursive: true });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "released" });
  });

  test("a file the seed holds and a snapshot leaves out keeps the worktree, also unchanged", async () => {
    const { repo, wt, ref } = await seeded("s14");
    fs.writeFileSync(path.join(wt, "came.mp4"), "came\n");
    sh(wt, "git", ["add", "-A"]);
    const seed = sh(wt, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", sh(wt, "git", ["write-tree"]), "-p", "HEAD", "-m", "seed"]);
    sh(wt, "git", ["reset", "-q"]);
    sh(repo, "git", ["update-ref", ref, seed]);
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept", reason: "changes since the laptop seed" });
  });

  test("a submodule at its recorded commit is no work; one with changes is", async () => {
    const { wt } = await seeded("s8");
    const lib = path.join(wt, "lib");
    fs.mkdirSync(lib);
    sh(lib, "git", ["init", "-q"]);
    fs.writeFileSync(path.join(lib, "a.txt"), "a\n");
    const commit = (at: string, m: string) => sh(at, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", m]);
    sh(lib, "git", ["add", "-A"]);
    commit(lib, "lib");
    sh(wt, "git", ["update-index", "--add", "--cacheinfo", `160000,${sh(lib, "git", ["rev-parse", "HEAD"])},lib`]);
    commit(wt, "with lib");
    const seedBase = sh(wt, "git", ["rev-parse", "HEAD"]);
    fs.rmSync(path.join(wt, "wip.txt"));
    const probe = async () => keepReason(await probeWorktree(wt, { startPoint: seedBase, seedBase }));
    expect(await probe()).toBeNull();
    fs.writeFileSync(path.join(lib, "b.txt"), "b\n");
    expect(await probe()).toBe("files that are only here: lib/");
    sh(lib, "git", ["add", "-A"]);
    commit(lib, "local");
    sh(lib, "git", ["reset", "-q", "--hard", "HEAD~1"]);
    expect(await probe()).toBe("files that are only here: lib/");
  });

  /** Write a file, its folders with it. */
  const put = (root: string, rel: string, body: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  const ignore = (repo: string, ...lines: string[]) => fs.appendFileSync(path.join(repo, ".git/info/exclude"), lines.map((l) => `${l}\n`).join(""));
  const commitAll = (at: string, m: string) => {
    sh(at, "git", ["add", "-A"]);
    sh(at, "git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", m]);
  };
  const reason = (repo: string, wt: string) => contentKeepReason(wt, repo, { fetch: false });
  /** A seeded worktree at origin/main with nothing changed. */
  async function cleanSeeded(name: string) {
    const made = await seeded(name);
    fs.rmSync(path.join(made.wt, "wip.txt"));
    sh(made.wt, "git", ["reset", "-q", "--hard", "origin/main"]);
    writeState(made.repo, { ...readState(made.repo, name)!, seedBase: sh(made.wt, "git", ["rev-parse", "HEAD"]) });
    sh(made.repo, "git", ["update-ref", made.ref, "origin/main"]);
    return made;
  }

  test("an ignored file that is only here is named whatever became of the seed ref or HEAD", async () => {
    const { repo, wt, ref } = await cleanSeeded("s20");
    ignore(repo, "*.mp4", "notes.txt");
    expect(await reason(repo, wt)).toBeNull();
    put(wt, "a.mp4", "cut\n");
    expect(await reason(repo, wt)).toBe("files that are only here: a.mp4");
    sh(repo, "git", ["update-ref", "-d", ref]);
    expect(await reason(repo, wt)).toBe("files that are only here: a.mp4");
    fs.renameSync(path.join(wt, "a.mp4"), path.join(wt, "notes.txt"));
    expect(await reason(repo, wt)).toBe("files that are only here: notes.txt");
    commitAll(wt, "host commit");
    expect(await reason(repo, wt)).toBe("files that are only here: notes.txt");
    fs.rmSync(path.join(wt, "notes.txt"));
    expect(await reason(repo, wt)).toBe("changes since the laptop seed");
  });

  test("a folder that cannot be read keeps the worktree", async () => {
    const { repo, wt } = await cleanSeeded("s21");
    ignore(repo, "locked/");
    put(wt, "locked/a.txt", "a\n");
    // Root reads any folder, so the read is made to fail.
    const real = fspHere.readdir;
    const read = spyOn(fspHere, "readdir").mockImplementation(((at: string, ...rest: never[]) =>
      at === path.join(wt, "locked") ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })) : real(at, ...rest)) as never);
    try {
      expect(await reason(repo, wt)).toMatch(/^cannot tell /);
    } finally { read.mockRestore(); }
  });

  test("a merge-back releases only what the parent's copy holds", async () => {
    const { repo, wt } = await cleanSeeded("s22");
    ignore(repo, "*.mp4", ".claude/");
    put(wt, "done.txt", "done\n");
    commitAll(wt, "work");
    sh(repo, "git", ["update-ref", "refs/codecast/merged/s22", sh(wt, "git", ["rev-parse", "HEAD"])]);
    expect(await reason(repo, wt)).toBeNull();
    for (const f of ["a.mp4", ".claude/skills/x/SKILL.md"]) {
      put(wt, f, "only here\n");
      expect(await reason(repo, wt)).toBe(`files that are only here: ${f}`);
      fs.rmSync(path.join(wt, f));
    }
    put(wt, ".claude/skills/x/SKILL.md", "only here\n");
    const real = fsHere.readdirSync;
    const read = spyOn(fsHere, "readdirSync").mockImplementation(((at: string, ...rest: never[]) => {
      if (at === path.join(wt, ".claude/skills/x")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return real(at, ...rest);
    }) as never);
    try {
      expect(await reason(repo, wt)).toBe("changes since the laptop seed");
    } finally { read.mockRestore(); }
  });

  test("a repository in an agent's folder keeps the worktree by its history alone, unless the start brought it so", async () => {
    const { repo, wt } = await cleanSeeded("s23");
    const lib = ".claude/skills/lib";
    fs.mkdirSync(path.join(wt, lib), { recursive: true });
    sh(path.join(wt, lib), "git", ["init", "-q"]);
    commitAll(path.join(wt, lib), "local");
    expect(await reason(repo, wt)).toBe(`files that are only here: ${lib}/`);
    await recordAgentFiles(repo, "s23", wt);
    expect(await reason(repo, wt)).toBeNull();
    commitAll(path.join(wt, lib), "more");
    expect(await reason(repo, wt)).toBe(`files that are only here: ${lib}/`);
    // Taken off its branch, the commit is still only here.
    sh(path.join(wt, lib), "git", ["reset", "-q", "--hard", "HEAD~1"]);
    expect(await reason(repo, wt)).toBe(`files that are only here: ${lib}/`);
    fs.rmSync(path.join(wt, lib), { recursive: true });
    fs.mkdirSync(path.join(wt, lib));
    sh(path.join(wt, lib), "git", ["init", "-q", "--bare"]);
    expect(await reason(repo, wt)).toBe(`files that are only here: ${lib}/`);
  });

  test("what the project excludes and what is rebuilt keep nothing, in an agent's folder too", async () => {
    const { repo, wt } = await cleanSeeded("s24");
    put(wt, ".codecast/workspace.toml", '[sync]\nnever = ["renders/"]\n');
    commitAll(wt, "exclude renders");
    const at = sh(wt, "git", ["rev-parse", "HEAD"]);
    sh(repo, "git", ["update-ref", "refs/codecast/cloud/s24", at]);
    sh(repo, "git", ["update-ref", "refs/remotes/origin/main", at]);
    writeState(repo, { ...readState(repo, "s24")!, seedBase: at });
    for (const f of ["renders/a.mp4", ".claude/skills/foo/renders/b.mp4", ".claude/skills/foo/dist/bundle.js"]) put(wt, f, "x\n");
    expect(await reason(repo, wt)).toBeNull();
    // A skill or a command may itself be called build or dist.
    for (const f of [".claude/skills/build/SKILL.md", ".claude/commands/dist/go.md", ".claude/skills/pack/build/SKILL.md"]) {
      put(wt, f, "written here\n");
      expect(await reason(repo, wt)).toBe(`files that are only here: ${f}`);
      fs.rmSync(path.join(wt, f));
    }
  });

  test("a compiled program is named whatever its size", async () => {
    const { repo, wt } = await cleanSeeded("s25");
    put(wt, "tool", Buffer.concat([Buffer.from("7f454c46", "hex"), Buffer.alloc(64)]));
    expect(await reason(repo, wt)).toBe("files that are only here: tool");
  });

  test("a missing seed ref falls through to today's rules (dirty → kept)", async () => {
    const { repo, wt, ref } = await seeded("s4");
    sh(repo, "git", ["update-ref", "-d", ref]);
    expect(await probeWorktree(wt, readState(repo, "s4"))).toMatchObject({ dirty: true, hostOnlyWork: null });
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept", reason: "uncommitted changes" });
  });
});

function spawnSyncOk(repo: string, args: string[]): boolean {
  try { execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" }); return true; } catch { return false; }
}

// Two of Acme's line hosts filled their disks with 202 and 222 run worktrees
// (agentwatch-ct-N) of failed, dissolved and unmerged runs, each kept for
// holding work not on origin (2026-10-24).
describe("line run worktrees: released once no live run or session works in them", () => {
  /** A run tree as a line run leaves it: its run dir, a commit not on origin, an uncommitted leftover. */
  function runTree(repo: string, name: string, runId: string): string {
    sh(repo, "git", ["config", "user.email", "t@t"]);
    sh(repo, "git", ["config", "user.name", "t"]);
    const wt = addWorktree(repo, name);
    commit(wt, "the run's fix", { "fix.txt": "unmerged fix\n" });
    fs.writeFileSync(path.join(wt, "scratch.log"), "left by the run");
    const runs = path.join(repo, ".git", "cast-line", name, "runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, `${runId}.json`), JSON.stringify({ run_id: runId, node_id: "build", context: { worktree: name } }));
    return wt;
  }

  test("a finished run's tree goes, its branch and commits stay, and what it left uncommitted is committed onto the branch first", async () => {
    const { repo } = makeRepo();
    const wt = runTree(repo, "agentwatch-ct-1", "run_done");
    const tip = sh(wt, "git", ["rev-parse", "HEAD"]);
    const verdict = await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => new Set(["run_other"])));
    expect(verdict).toMatchObject({ action: "released" });
    expect(fs.existsSync(wt)).toBe(false);
    expect(sh(repo, "git", ["rev-parse", "codecast/agentwatch-ct-1~1"])).toBe(tip);
    expect(sh(repo, "git", ["show", "codecast/agentwatch-ct-1:scratch.log"])).toBe("left by the run");
  }, 30_000);

  // ct-99146: the sweep never commits to any branch but the run's own; a tree off it keeps the content rule.
  test("a finished run's tree on another branch with uncommitted work is kept, and nothing is committed", async () => {
    const { repo } = makeRepo();
    const wt = runTree(repo, "agentwatch-ct-3", "run_done");
    sh(wt, "git", ["switch", "-q", "-c", "feature/elsewhere"]);
    const tip = sh(wt, "git", ["rev-parse", "HEAD"]);
    const verdict = await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => new Set(["run_other"])));
    expect(verdict).toMatchObject({ action: "kept", reason: "uncommitted changes" });
    expect(sh(wt, "git", ["rev-parse", "HEAD"])).toBe(tip);
    expect(sh(wt, "git", ["status", "--porcelain"])).toBe("?? scratch.log");
  }, 30_000);

  test("kept while its run is live, while a session works in it, and when the live runs cannot be read", async () => {
    const { repo } = makeRepo();
    const wt = runTree(repo, "agentwatch-ct-2", "run_live");
    expect(await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => new Set(["run_live"])))).toMatchObject({ action: "kept", reason: "a live run works in it" });
    expect(await releaseSessionWorktree(wt, () => {}, async () => true, runTreesInUseVia(async () => new Set()))).toMatchObject({ action: "kept", reason: "another session uses this worktree" });
    expect(await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => null))).toMatchObject({ action: "kept", reason: "cannot tell whether a live run works in it" });
    expect(fs.existsSync(wt)).toBe(true);
  }, 30_000);

  // ct-114604: a session ships from its own tree and is killed once its change lands, while the run's Go live still
  // waits in that tree for the deploy. Its tree is the run's as long as the run is live.
  test("a session's tree a live run started from is kept, also when the server cannot say; released once the run ends", async () => {
    const { repo } = makeRepo();
    const wt = addWorktree(repo, "session-shipped");
    const runs = path.join(repo, ".git", "cast-line", "change-ct-7", "runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, "run_golive.json"), JSON.stringify({ run_id: "run_golive", context: { worktree: "change-ct-7", project_path: wt } }));
    expect(await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => new Set(["run_golive"])))).toMatchObject({ action: "kept", reason: "a live run started from it" });
    const pids = path.join(process.env.CODECAST_DIR ?? path.join(os.homedir(), ".codecast"), "workflow-runs");
    fs.mkdirSync(pids, { recursive: true });
    fs.writeFileSync(path.join(pids, "run_golive.pid"), JSON.stringify({ pid: process.pid, at: Date.now() }));
    try {
      expect(await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => null))).toMatchObject({ action: "kept", reason: "a live run started from it" });
    } finally {
      fs.rmSync(path.join(pids, "run_golive.pid"), { force: true });
    }
    expect(fs.existsSync(wt)).toBe(true);
    expect(await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => new Set(["run_other"])))).toMatchObject({ action: "released" });
  }, 30_000);

  test("an ordinary session worktree keeps today's rule", async () => {
    const { repo } = makeRepo();
    const wt = addWorktree(repo, "session-abc");
    commit(wt, "local work", { "feature.txt": "unmerged work\n" });
    expect(await releaseSessionWorktree(wt, () => {}, async () => false, runTreesInUseVia(async () => new Set()))).toMatchObject({ action: "kept", reason: "1 commit(s) not on origin" });
  }, 30_000);
});

// A session that runs `cast ws acquire` from the main checkout, or spawns Claude Code subagents
// with worktree isolation, makes trees its own cwd never shows; they go when it ends.
describe("releaseSessionMadeWorktrees", () => {
  const SID = "11111111-2222-3333-4444-555555555555";
  /** Push `wt`'s branch to origin's main, the way a landed change arrives. */
  const land = (repo: string, wt: string) => {
    sh(sh(repo, "git", ["remote", "get-url", "origin"]), "git", ["config", "receive.denyCurrentBranch", "ignore"]);
    sh(wt, "git", ["push", "-q", "origin", "HEAD:main"]);
    sh(repo, "git", ["fetch", "-q", "origin"]);
  };
  /** A Claude Code agent tree, locked the way Claude Code locks one, and its transcript under SID. */
  function agentTree(repo: string, projects: string, id: string, lockPid: number): string {
    const wt = path.join(repo, ".claude", "worktrees", `agent-${id}`);
    sh(repo, "git", ["worktree", "add", "-q", "-b", `worktree-agent-${id}`, wt]);
    sh(repo, "git", ["worktree", "lock", "--reason", `claude agent agent-${id} (pid ${lockPid})`, wt]);
    fs.mkdirSync(path.join(projects, "-repo", SID, "subagents"), { recursive: true });
    fs.writeFileSync(path.join(projects, "-repo", SID, "subagents", `agent-${id}.jsonl`), "");
    return wt;
  }
  const deps = (projects: string, cwds: string[] = []) => ({ claudeProjects: projects, processCwds: async () => cwds });

  test("a workspace it acquired goes once main holds it; its branch stays", async () => {
    const { repo } = makeRepo();
    const ws = (await acquireWorkspace(repo, "fix-x", { branch: "feat/fix-x", skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace;
    recordWorkspaceSession(repo, "fix-x", SID);
    commit(ws.path, "fix", { "fix.txt": "fixed\n" });
    land(repo, ws.path);
    const out = await releaseSessionMadeWorktrees(SID, repo, () => {}, deps(path.join(repo, "none")));
    expect(out).toMatchObject([{ action: "released", name: "fix-x" }]);
    expect(fs.existsSync(ws.path)).toBe(false);
    expect(sh(repo, "git", ["branch", "--list", "feat/fix-x"])).toContain("feat/fix-x");
  }, 60_000);

  test("kept: work main lacks, another session acquired it too, a process sits in it", async () => {
    const { repo } = makeRepo();
    const mk = async (name: string, sessions: string[]) => {
      const ws = (await acquireWorkspace(repo, name, { branch: `feat/${name}`, skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace;
      for (const s of sessions) recordWorkspaceSession(repo, name, s);
      return ws.path;
    };
    const unlanded = await mk("unlanded", [SID]);
    commit(unlanded, "wip", { "wip.txt": "not on main\n" });
    const shared = await mk("shared", [SID, "other-session"]);
    const busy = await mk("busy", [SID]);
    const out = await releaseSessionMadeWorktrees(SID, repo, () => {}, deps(path.join(repo, "none"), [path.join(busy, "packages")]));
    const reason = (p: string) => out.find((v) => v.action === "kept" && v.path === p && v.reason);
    expect(reason(unlanded)).toMatchObject({ reason: "1 commit(s) not on origin" });
    expect(reason(shared)).toMatchObject({ reason: "another session acquired it too" });
    expect(reason(busy)).toMatchObject({ reason: "a running process sits in it" });
    expect([unlanded, shared, busy].every((p) => fs.existsSync(p))).toBe(true);
  }, 60_000);

  test("kept when the process table could not be read", async () => {
    const { repo } = makeRepo();
    const ws = (await acquireWorkspace(repo, "unread", { branch: "feat/unread", skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace;
    recordWorkspaceSession(repo, "unread", SID);
    commit(ws.path, "fix", { "fix.txt": "fixed\n" });
    land(repo, ws.path);
    const out = await releaseSessionMadeWorktrees(SID, repo, () => {}, { claudeProjects: path.join(repo, "none"), processCwds: async () => null });
    expect(out).toMatchObject([{ action: "kept", reason: "could not read which processes sit in it" }]);
    expect(fs.existsSync(ws.path)).toBe(true);
  }, 60_000);

  test("a session working in its own workspace releases what it acquired and leaves its own tree to releaseSessionWorktree", async () => {
    const { repo } = makeRepo();
    const acquire = async (name: string) => {
      const ws = (await acquireWorkspace(repo, name, { branch: `feat/${name}`, skipPool: true, skipSetup: true, skipHooks: true, noPorts: true })).workspace;
      recordWorkspaceSession(repo, name, SID);
      return ws.path;
    };
    const own = await acquire("own");
    const other = await acquire("other");
    fs.mkdirSync(path.join(own, "src")); // the pane sits below its tree's root
    const out = await releaseSessionMadeWorktrees(SID, path.join(own, "src"), () => {}, deps(path.join(repo, "none")));
    expect(out.map((v) => v.action !== "skipped" && v.path)).toEqual([other]);
    expect(fs.existsSync(other)).toBe(false);
    expect(fs.existsSync(own)).toBe(true);
    // The daemon then releases the session's own tree the usual way.
    expect(await releaseSessionWorktree(own, () => {}, async () => false)).toMatchObject({ action: "released" });
  }, 60_000);

  test("both kill paths release the made trees before the session's own, whose release can take its cwd away", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const kill = source.slice(source.indexOf("async function killConversationBackends("), source.indexOf("async function killConversationBackendsForAgentSwitch("));
    const reap = source.slice(source.indexOf("const gcCwd = opts.gcWorktree"), source.indexOf("async function reapOrphanEngines("));
    for (const body of [kill, reap]) {
      const made = body.indexOf("releaseSessionMadeWorktrees(");
      expect(made).toBeGreaterThan(-1);
      expect(made).toBeLessThan(body.indexOf("releaseSessionWorktree(gcCwd"));
    }
  });

  test("its Claude Code agent trees go, a dead agent's lock with them, so the branch checks out again", async () => {
    const repo = fs.realpathSync(makeRepo().repo); // git lists worktrees by real path
    const projects = path.join(path.dirname(repo), "projects");
    const done = agentTree(repo, projects, "a1", 999_999);
    commit(done, "agent work", { "agent.txt": "done\n" });
    land(repo, done);
    const pending = agentTree(repo, projects, "a2", 999_999);
    commit(pending, "agent wip", { "wip.txt": "not landed\n" });
    const out = await releaseSessionMadeWorktrees(SID, repo, () => {}, deps(projects));
    expect(out.find((v) => v.action !== "skipped" && v.path === done)?.action).toBe("released");
    expect(out.find((v) => v.action !== "skipped" && v.path === pending)).toMatchObject({ action: "kept", reason: "1 commit(s) not on origin" });
    expect(sh(repo, "git", ["worktree", "list"])).not.toContain("agent-a1");
    sh(repo, "git", ["worktree", "add", "-q", path.join(path.dirname(repo), "back"), "worktree-agent-a1"]);
  }, 60_000);

  test("another session's agents and an agent still running are left alone", async () => {
    const { repo } = makeRepo();
    const projects = path.join(path.dirname(repo), "projects");
    const running = agentTree(repo, projects, "a3", process.pid); // a live pid holds the lock
    land(repo, running);
    const out = await releaseSessionMadeWorktrees("another-session", repo, () => {}, deps(projects));
    expect(out).toEqual([]);
    const mine = await releaseSessionMadeWorktrees(SID, repo, () => {}, deps(projects));
    expect(mine[0]).toMatchObject({ action: "kept", reason: expect.stringMatching(/^remove failed: locked/) });
    expect(fs.existsSync(running)).toBe(true);
  }, 60_000);
});

describe("releaseTree", () => {
  test("puts the tree back when git cannot prune", async () => {
    const { repo } = makeRepo();
    const wt = addWorktree(repo, "held");
    fs.writeFileSync(path.join(wt, "wip.txt"), "only here");
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wtgc-bin-"));
    repos.push(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *"worktree prune"*) echo "prune refused" >&2; exit 1;; esac\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      await expect(releaseTree(repo, wt)).rejects.toThrow("prune refused");
    } finally {
      process.env.PATH = PATH;
    }
    expect(sh(wt, "git", ["status", "--porcelain"])).toContain("wip.txt");
  });

  // ct-52977: `git worktree remove --force` failed halfway and left a checkout in use with 116 tracked files gone.
  test("a release that fails leaves the checkout whole", async () => {
    const { repo } = makeRepo();
    const wt = path.join(path.dirname(repo), "trees", "stuck");
    fs.mkdirSync(path.dirname(wt));
    sh(repo, "git", ["worktree", "add", "-q", "-b", "feat/stuck", wt]);
    commit(wt, "work", { "a.txt": "a\n", "b.txt": "b\n" });
    fs.chmodSync(path.dirname(wt), 0o555); // the rename into the trash is refused
    try {
      await expect(releaseTree(repo, wt)).rejects.toThrow();
    } finally {
      fs.chmodSync(path.dirname(wt), 0o755);
    }
    expect(fs.readFileSync(path.join(wt, "a.txt"), "utf-8")).toBe("a\n");
    expect(sh(wt, "git", ["status", "--porcelain"])).toBe("");
  }, 30_000);

  test("an agent's tree released while another delete runs is found by a later sweep", async () => {
    const { repo } = makeRepo();
    fs.mkdirSync(path.join(repo, WORKTREES_DIR), { recursive: true });
    const wt = path.join(repo, ".claude", "worktrees", "agent-abc");
    sh(repo, "git", ["worktree", "add", "-q", "-b", "agent-abc", wt]);
    const lock = sweepLockPath(repo)!;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    try {
      await releaseTree(repo, wt);
    } finally {
      fs.rmSync(lock);
    }
    expect(fs.readdirSync(path.dirname(wt))).toEqual([]);
    const [name] = fs.readdirSync(path.join(repo, WORKTREES_DIR)).filter((n) => n.startsWith(TRASH_PREFIX));
    const longAgo = new Date(Date.now() - 3 * 60 * 60_000);
    fs.utimesSync(path.join(repo, WORKTREES_DIR, name), longAgo, longAgo);
    const removed: string[][] = [];
    expect(sweepTrashDetached(await worktreeRoots(repo), (_f, args) => { removed.push(args); })).toHaveLength(1);
    expect(removed).toHaveLength(1);
  }, 30_000);

  test("lockHolds reads the pid out of a lock reason", () => {
    expect(lockHolds("claude agent agent-x (pid 42)", (p) => p === 42)).toBe(true);
    expect(lockHolds("pid=43", () => false)).toBe(false);
    expect(lockHolds("a person locked it", () => false)).toBe(true);
  });
});
