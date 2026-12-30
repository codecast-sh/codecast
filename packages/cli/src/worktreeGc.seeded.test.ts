import { afterEach, beforeEach, describe, expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { ownReservationIs } from "./test-helpers/ownReservation";
import { makeRepo, sh, useWorktreeRepos } from "./test-helpers/worktreeRepos";
import { contentKeepReason, keepReason, probeWorktree, releaseSessionWorktree } from "./worktreeGc";
import { recordAgentFiles } from "./workspace/agentFiles";
import { readState, writeState } from "./workspace/contract";
import { acquireWorkspace } from "./workspace/lifecycle";

// These read whole trees with the sync program (cloud/syncSide.ts); a loaded machine needs the room.
setDefaultTimeout(60_000);
useWorktreeRepos();

// The sync program requires its modules, so a read made to fail is mocked on what require returns.
const fsHere: typeof fs = createRequire(import.meta.url)("node:fs");
const fspHere = fsHere.promises;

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
    ownReservationIs(null);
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

  test("a local backend's database at the root keeps the worktree, and codecast's own folders do not", async () => {
    const { repo, wt } = await cleanSeeded("s26");
    ignore(repo, ".convex/", ".conductor/", ".codecast/", ".claude/worktrees/");
    for (const f of [".codecast/logs/setup.log", ".codecast/workspaces/x/state.json", ".convex/local/default/server.pid"]) put(wt, f, "x\n");
    expect(await reason(repo, wt)).toBeNull();
    for (const [f, named] of [[".convex/local/default/db.sqlite3-wal", ".convex/local/"], [".convex/local/default/db.sqlite3", ".convex/local/"], [".conductor/notes.md", ".conductor/"]]) {
      put(wt, f, "only here\n");
      expect(await reason(repo, wt)).toBe(`files that are only here: ${named}`);
      fs.rmSync(path.join(wt, f));
    }
    put(wt, ".convex/local/default/db.sqlite3", "only here\n");
    expect(await releaseSessionWorktree(wt)).toMatchObject({ action: "kept", reason: "files that are only here: .convex/local/" });
    expect(fs.existsSync(path.join(wt, ".convex/local/default/db.sqlite3"))).toBe(true);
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
