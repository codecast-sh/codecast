// `cast ws destroy` on a name no workspace record covers (lifecycle.ts destroyWorkspace). A folder under the worktrees
// root can outlive its record or never have had one (a hand's own `git worktree add`, a killed one): on Dec 1 a Union
// line host kept 24 such onefix trees, about 21 GB, 17 of them half made with no .git, where git reaches the main
// checkout. destroy printed "destroyed" for each, exited 0, and left every one in place. Real git throughout.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readState } from "./contract.js";
import { acquireWorkspace, destroyWorkspace } from "./lifecycle.js";
import { sweepTrashDetached } from "./trash.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

// An acquire and a destroy start about 30 git processes: past bun's 5 s on a busy machine, whose timeout then removed the
// repository under the case still running (ENOENT between tests in Local CI, ct-117206).
setDefaultTimeout(60_000);

let repoRoot: string;
let savedDir: string | undefined;
let savedLockDir: string | undefined;
const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const worktrees = () => path.join(repoRoot, ".codecast", "worktrees");
const trash = () => fs.readdirSync(worktrees()).filter((n) => n.startsWith("_trash-"));

beforeEach(() => {
  repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-destroy-")));
  savedDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repoRoot, "host-state");
  // A sweep starts nothing while another delete holds the lock, and other test files delete beside this one.
  savedLockDir = process.env.CODECAST_TRASH_SWEEP_LOCK_DIR;
  process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = process.env.CODECAST_DIR;
  fs.mkdirSync(process.env.CODECAST_DIR);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "test\n");
  git("add", ".");
  git("commit", "-qm", "init");
});

afterEach(() => {
  try { git("worktree", "prune"); } catch {}
  fs.rmSync(repoRoot, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
  if (savedLockDir === undefined) delete process.env.CODECAST_TRASH_SWEEP_LOCK_DIR;
  else process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = savedLockDir;
});

/** `cast ws destroy <name>` as a person runs it, in the checkout (or in another worktree of it). */
async function destroy(name: string, cwd = repoRoot, ...flags: string[]) {
  const child = Bun.spawn([process.execPath, "-e", `
    import { Command } from "commander";
    import { registerWorkspaceCommand } from ${JSON.stringify(path.join(import.meta.dir, "cli.ts"))};
    process.chdir(${JSON.stringify(cwd)});
    const program = new Command();
    registerWorkspaceCommand(program);
    await program.parseAsync(["bun", "cast", "workspace", "destroy", ${JSON.stringify(name)}, ...${JSON.stringify(flags)}]);
  `], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), code };
}

describe("cast ws destroy on a name with no workspace record", () => {
  test("moves the folder at the name to the trash, half made or whole, keeps the branch, and a second destroy fails", async () => {
    // Half made: a killed `git worktree add` left a folder with no .git, and git in it reaches this checkout.
    const half = path.join(worktrees(), "onefix-ct-1");
    fs.mkdirSync(path.join(half, "outreach"), { recursive: true });
    fs.writeFileSync(path.join(half, "outreach", "app.ts"), "export const v = 1;\n");
    expect(execFileSync("git", ["-C", half, "rev-parse", "--show-toplevel"], { encoding: "utf-8" }).trim()).toBe(repoRoot);
    // Whole, with uncommitted work, and never recorded.
    const whole = path.join(worktrees(), "onefix-ct-2");
    git("worktree", "add", "-q", "-b", "codecast/onefix-ct-2", whole);
    fs.writeFileSync(path.join(whole, "wip.txt"), "uncommitted");
    // Its .git names an admin directory that is gone, as ct-73852's did.
    const unlinked = path.join(worktrees(), "onefix-ct-3");
    git("worktree", "add", "-q", "-b", "codecast/onefix-ct-3", unlinked);
    fs.rmSync(path.join(repoRoot, ".git", "worktrees", "onefix-ct-3"), { recursive: true, force: true });

    // Each holds what git cannot vouch for, or uncommitted work: refused, then removed with --force.
    for (const [name, dir] of [["onefix-ct-1", half], ["onefix-ct-2", whole], ["onefix-ct-3", unlinked]] as const) {
      expect(await destroy(name)).toMatchObject({ code: 1, stdout: "" });
      const forced = await destroy(name, repoRoot, "--force");
      expect(forced).toMatchObject({ stderr: "", code: 0 });
      expect(forced.stdout).toEndWith(`destroyed: ${name} (no workspace record; its folder went to the trash)`);
      expect(fs.existsSync(dir)).toBe(false);
    }
    // In the trash until a sweep past its grace, as a recorded tree is; git's entry goes, the branches stay.
    expect(trash()).toHaveLength(3);
    expect(trash().some((t) => fs.existsSync(path.join(worktrees(), t, "outreach", "app.ts")))).toBe(true);
    expect(git("worktree", "list")).not.toContain("onefix-ct");
    expect(git("branch", "--list", "codecast/onefix-ct-*").split("\n").map((b) => b.trim())).toEqual(["codecast/onefix-ct-2", "codecast/onefix-ct-3"]);

    expect(await destroy("onefix-ct-1")).toEqual({ stdout: "", stderr: `destroy failed: no workspace record for 'onefix-ct-1', and no folder at ${half}`, code: 1 });
  }, 60_000);

  test("a recorded workspace is released as before", async () => {
    const { workspace } = await acquireWorkspace(repoRoot, "recorded", { skipSetup: true, skipHooks: true, skipPool: true });
    expect(await destroyWorkspace(repoRoot, "recorded")).toBe("released");
    expect(fs.existsSync(workspace.path)).toBe(false);
    expect(readState(repoRoot, "recorded")).toBeNull();
  });

  // jx7a59b2 on Dec 17 ran it from a change flow's worktree and was told "no workspace record for 'top-sourcing-proof',
  // and no folder at <that worktree>/.codecast/worktrees/top-sourcing-proof"; from the main checkout it worked.
  test("run from another worktree of the repository, destroys the one under the main checkout", async () => {
    const proof = path.join(worktrees(), "proof");
    git("worktree", "add", "-q", "-b", "codecast/proof", proof);
    const other = path.join(worktrees(), "change-ct-1");
    git("worktree", "add", "-q", "-b", "codecast/change-ct-1", other);
    expect(await destroy("proof", other)).toEqual({ stdout: "destroyed: proof (no workspace record; its folder went to the trash)", stderr: "", code: 0 });
    expect(fs.existsSync(proof)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
  }, 60_000);

  test("refuses a name outside the worktrees root, or one of the root's own, and moves nothing", async () => {
    fs.mkdirSync(path.join(repoRoot, ".codecast", "elsewhere"), { recursive: true });
    fs.mkdirSync(path.join(worktrees(), "_trash-kept"), { recursive: true });
    await expect(destroyWorkspace(repoRoot, "../elsewhere")).rejects.toThrow("'../elsewhere' is not a workspace name");
    await expect(destroyWorkspace(repoRoot, "_trash-kept")).rejects.toThrow("'_trash-kept' is not a workspace name");
    expect(fs.existsSync(path.join(repoRoot, ".codecast", "elsewhere"))).toBe(true);
    expect(trash()).toEqual(["_trash-kept"]);
  });

  test("a link in the folder goes with it, and the sweep never follows it into what it points at", async () => {
    const shared = path.join(repoRoot, "shared-deps");
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, "dep.js"), "kept");
    const half = path.join(worktrees(), "onefix-ct-4");
    fs.mkdirSync(half, { recursive: true });
    fs.symlinkSync(shared, path.join(half, "node_modules"));
    expect(await destroyWorkspace(repoRoot, "onefix-ct-4", { force: true })).toBe("unrecorded");
    const longAgo = new Date(Date.now() - 60 * 60_000);
    for (const t of trash()) fs.utimesSync(path.join(worktrees(), t), longAgo, longAgo);
    // The in-process delete (the path without the priority tool): it, like rm -rf, removes the link and never follows it.
    expect(sweepTrashDetached(worktrees(), (_f, _a, removePlain) => removePlain())).toHaveLength(1);
    await pollUntil(() => trash().length === 0, "the detached rm deletes the trashed folder");
    expect(fs.readFileSync(path.join(shared, "dep.js"), "utf8")).toBe("kept");
  });
});

// `cast ws destroy` on codecast-browser on Dec 21 left three trees, about 9.5 GB, as trash under the worktrees they were
// made in: each sweep read only the root of the checkout it ran from, and none ran from those parents again.
describe("trash of a tree destroyed under a kept worktree", () => {
  const bare = { skipSetup: true, skipHooks: true, skipPool: true };
  const longAgo = new Date(Date.now() - 60 * 60_000);
  const trashUnder = (dir: string) => fs.readdirSync(path.join(dir, ".codecast", "worktrees")).filter((n) => n.startsWith("_trash-"));
  const nestedDestroyed = async () => {
    const parent = (await acquireWorkspace(repoRoot, "parent", bare)).workspace.path;
    const inner = (await acquireWorkspace(parent, "inner", bare)).workspace.path;
    fs.writeFileSync(path.join(inner, "big.bin"), "bytes");
    expect(await destroy("inner", parent, "--force")).toMatchObject({ code: 0 });
    const [left] = trashUnder(parent);
    return { parent, left: path.join(parent, ".codecast", "worktrees", left!) };
  };

  test("goes with a later destroy in the main checkout, once past its grace; the parent stays", async () => {
    const { parent, left } = await nestedDestroyed();
    await acquireWorkspace(repoRoot, "other", bare);
    expect(await destroy("other")).toMatchObject({ code: 0 });
    expect(fs.existsSync(path.join(left, "big.bin"))).toBe(true); // within its grace: recoverable
    fs.utimesSync(left, longAgo, longAgo);
    await acquireWorkspace(repoRoot, "another", bare);
    expect(await destroy("another")).toMatchObject({ code: 0 });
    await pollUntil(() => trashUnder(parent).length === 0, "the nested trash is deleted");
    expect(fs.existsSync(path.join(parent, "README.md"))).toBe(true);
  }, 60_000);

  test("goes when its parent stands outside .codecast/worktrees", async () => {
    const parents = [path.join(repoRoot, ".conductor", "p1"), path.join(repoRoot, ".claude", "worktrees", "p2")];
    for (const [i, parent] of parents.entries()) {
      git("worktree", "add", "-q", "-b", `p${i}`, parent);
      await acquireWorkspace(parent, `inner${i}`, bare);
      await destroyWorkspace(parent, `inner${i}`);
      for (const t of trashUnder(parent)) fs.utimesSync(path.join(parent, ".codecast", "worktrees", t), longAgo, longAgo);
    }
    await acquireWorkspace(repoRoot, "other", bare);
    await pollUntil(() => parents.every((p) => trashUnder(p).length === 0), "the trash under both parents is deleted");
    for (const parent of parents) expect(fs.existsSync(path.join(parent, "README.md"))).toBe(true);
  }, 60_000);

  test("an operation in the nested checkout sweeps the main checkout's trash too", async () => {
    const parent = (await acquireWorkspace(repoRoot, "parent", bare)).workspace.path;
    await acquireWorkspace(repoRoot, "gone", bare);
    await destroyWorkspace(repoRoot, "gone");
    for (const t of trash()) fs.utimesSync(path.join(worktrees(), t), longAgo, longAgo);
    await acquireWorkspace(parent, "inner", bare);
    await pollUntil(() => trash().length === 0, "the main checkout's trash is deleted");
  }, 60_000);
});

describe("a destroy that fails after its tree left its place", () => {
  const bare = { skipSetup: true, skipHooks: true, skipPool: true };

  test("puts the tree back with its uncommitted work when its record cannot be dropped, and a retry destroys it", async () => {
    const { workspace } = await acquireWorkspace(repoRoot, "held", bare);
    fs.writeFileSync(path.join(workspace.path, "wip.txt"), "only here");
    const rename = fs.renameSync;
    const fault = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).includes("_released-")) throw new Error("record held");
      return rename(from, to);
    });
    try {
      await expect(destroyWorkspace(repoRoot, "held", { force: true })).rejects.toThrow("record held");
    } finally {
      fault.mockRestore();
    }
    expect(trash()).toEqual([]);
    expect(fs.readFileSync(path.join(workspace.path, "wip.txt"), "utf8")).toBe("only here");
    expect(readState(repoRoot, "held")).not.toBeNull();
    expect(await destroyWorkspace(repoRoot, "held", { force: true })).toBe("released");
    expect(fs.existsSync(workspace.path)).toBe(false);
  });

  test("while its prune runs, another repository's acquire does not wait, and the record stays for a retry", async () => {
    await acquireWorkspace(repoRoot, "slow", bare);
    const other = path.join(repoRoot, "other-repo");
    execFileSync("git", ["clone", "-q", repoRoot, other], { stdio: "ignore" });
    const bin = path.join(repoRoot, "bin");
    fs.mkdirSync(bin);
    const [started, go] = [path.join(bin, "started"), path.join(bin, "go")];
    // The prune waits to be let go, or 10 s: an acquire held up by it returns only once the destroy is over.
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1 $2" = "worktree prune" ]; then touch ${started}; i=0; while [ ! -e ${go} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; fi\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    let over = false;
    const destroying = destroyWorkspace(repoRoot, "slow").finally(() => { over = true; });
    try {
      await pollUntil(() => fs.existsSync(started), "the prune starts");
      expect((await acquireWorkspace(other, "b", bare)).workspace.state).toBe("ready");
      expect(over).toBe(false);
      expect(readState(repoRoot, "slow")?.state).toBe("destroying");
    } finally {
      fs.writeFileSync(go, "");
      await destroying;
      process.env.PATH = PATH;
    }
    expect(readState(repoRoot, "slow")).toBeNull();
  }, 60_000);

  test("puts the tree and its record back when git cannot prune, and the retry finishes the release", async () => {
    const seed = "refs/codecast/cloud/recorded";
    git("update-ref", seed, "HEAD");
    const recorded = (await acquireWorkspace(repoRoot, "recorded", { ...bare, branch: "codecast/recorded", startPoint: seed })).workspace.path;
    const loose = path.join(worktrees(), "loose");
    git("worktree", "add", "-q", "-b", "codecast/loose", loose);
    const bin = path.join(repoRoot, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n[ "$1 $2" = "worktree prune" ] && { echo "prune refused" >&2; exit 1; }\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      for (const [name, tree] of [["recorded", recorded], ["loose", loose]] as const) {
        fs.writeFileSync(path.join(tree, "wip.txt"), "only here");
        await expect(destroyWorkspace(repoRoot, name, { force: true })).rejects.toThrow("prune refused");
        expect(execFileSync("git", ["-C", tree, "status", "--porcelain"], { encoding: "utf-8" })).toContain("wip.txt");
      }
    } finally {
      process.env.PATH = PATH;
    }
    expect(trash()).toEqual([]);
    expect(readState(repoRoot, "recorded")?.path).toBe(recorded);
    expect(await destroyWorkspace(repoRoot, "recorded", { force: true })).toBe("released");
    expect(await destroyWorkspace(repoRoot, "loose", { force: true })).toBe("unrecorded");
    expect(trash()).toHaveLength(2);
    expect(git("for-each-ref", "--format=%(refname)", seed, "refs/heads/codecast/recorded")).toBe("");
  });
});

// A session destroys its tree once its change lands, while the run that landed it still waits at Go live in that tree
// for the deploy: ct-114604's wait lost every read there and stopped at Deploy stuck though its deploy went live.
describe("cast ws destroy while a live run works in the tree", () => {
  /** A live run on this machine: its runner's pid file (this test's own process stands in for the runner) and the
   *  checkpoint naming the checkout it started from and its run tree. */
  function liveRun(runId: string, task: string, projectPath: string, runTree: string) {
    const runs = path.join(repoRoot, ".git", "cast-line", runTree, "runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, `${runId}.json`), JSON.stringify({ run_id: runId, context: { project_path: projectPath, worktree: runTree, task_id: task } }));
    const pids = path.join(process.env.CODECAST_DIR!, "workflow-runs");
    fs.mkdirSync(pids, { recursive: true });
    fs.writeFileSync(path.join(pids, `${runId}.pid`), JSON.stringify({ pid: process.pid, at: Date.now() }));
    return () => fs.rmSync(path.join(pids, `${runId}.pid`));
  }

  test("refuses the checkout a live run started from and its run tree, naming the run, until the run ends or --despite-runs", async () => {
    const session = path.join(worktrees(), "hosttools");
    git("worktree", "add", "-q", "-b", "codecast/hosttools", session);
    const runTree = path.join(worktrees(), "change-ct-9");
    git("worktree", "add", "-q", "-b", "codecast/change-ct-9", runTree);
    // A scratch tree a station makes inside the run tree and removes itself (Local CI's) is not the run's.
    const scratch = path.join(worktrees(), "localci-ct-9");
    git("worktree", "add", "-q", "-b", "codecast/localci-ct-9", scratch);
    const ended = liveRun("run-9", "ct-9", session, "change-ct-9");

    const refused = await destroy("hosttools");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("refused: hosttools is in use by a live run: ct-9 (run run-9).");
    expect(refused.stderr).toContain("--despite-runs");
    expect(fs.existsSync(session)).toBe(true);
    expect((await destroy("change-ct-9")).code).toBe(1);
    expect(fs.existsSync(runTree)).toBe(true);
    expect((await destroy("localci-ct-9")).code).toBe(0);

    // The override removes it with the run still live.
    expect(await destroy("change-ct-9", repoRoot, "--despite-runs")).toMatchObject({ code: 0, stdout: "destroyed: change-ct-9 (no workspace record; its folder went to the trash)" });
    // Once the run has ended, the checkout it started from goes as any other.
    ended();
    expect((await destroy("hosttools")).code).toBe(0);
    expect(fs.existsSync(session)).toBe(false);
  }, 60_000);
});
