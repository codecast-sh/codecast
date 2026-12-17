// `cast ws destroy` on a name no workspace record covers (lifecycle.ts destroyWorkspace). A folder under the worktrees
// root can outlive its record or never have had one (a hand's own `git worktree add`, a killed one): on Dec 1 a Union
// line host kept 24 such onefix trees, about 21 GB, 17 of them half made with no .git, where git reaches the main
// checkout. destroy printed "destroyed" for each, exited 0, and left every one in place. Real git throughout.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readState } from "./contract.js";
import { acquireWorkspace, destroyWorkspace } from "./lifecycle.js";
import { sweepTrashDetached } from "./trash.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

let repoRoot: string;
let savedDir: string | undefined;
const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const worktrees = () => path.join(repoRoot, ".codecast", "worktrees");
const trash = () => fs.readdirSync(worktrees()).filter((n) => n.startsWith("_trash-"));

beforeEach(() => {
  repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-destroy-")));
  savedDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repoRoot, "host-state");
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
});

/** `cast ws destroy <name>` as a person runs it, in the checkout (or in another worktree of it). */
async function destroy(name: string, cwd = repoRoot) {
  const child = Bun.spawn([process.execPath, "-e", `
    import { Command } from "commander";
    import { registerWorkspaceCommand } from ${JSON.stringify(path.join(import.meta.dir, "cli.ts"))};
    process.chdir(${JSON.stringify(cwd)});
    const program = new Command();
    registerWorkspaceCommand(program);
    await program.parseAsync(["bun", "cast", "workspace", "destroy", ${JSON.stringify(name)}]);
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

    for (const [name, dir] of [["onefix-ct-1", half], ["onefix-ct-2", whole], ["onefix-ct-3", unlinked]] as const) {
      expect(await destroy(name)).toEqual({ stdout: `destroyed: ${name} (no workspace record; its folder went to the trash)`, stderr: "", code: 0 });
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
  test("run from another worktree of the repository, destroys the workspace recorded under the main checkout", async () => {
    const { workspace } = await acquireWorkspace(repoRoot, "proof", { skipSetup: true, skipHooks: true, skipPool: true });
    const other = path.join(worktrees(), "change-ct-1");
    git("worktree", "add", "-q", "-b", "codecast/change-ct-1", other);
    expect(await destroy("proof", other)).toEqual({ stdout: "destroyed: proof", stderr: "", code: 0 });
    expect(fs.existsSync(workspace.path)).toBe(false);
    expect(readState(repoRoot, "proof")).toBeNull();
    expect(fs.existsSync(other)).toBe(true);
  }, 580_000);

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
    expect(await destroyWorkspace(repoRoot, "onefix-ct-4")).toBe("unrecorded");
    const longAgo = new Date(Date.now() - 60 * 60_000);
    for (const t of trash()) fs.utimesSync(path.join(worktrees(), t), longAgo, longAgo);
    // The in-process delete (the path without the priority tool): it, like rm -rf, removes the link and never follows it.
    expect(sweepTrashDetached(worktrees(), (_f, _a, removePlain) => removePlain())).toHaveLength(1);
    await pollUntil(() => trash().length === 0, "the detached rm deletes the trashed folder");
    expect(fs.readFileSync(path.join(shared, "dep.js"), "utf8")).toBe("kept");
  });
});
