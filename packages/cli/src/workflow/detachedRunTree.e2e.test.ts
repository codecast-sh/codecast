// A run's worktree an earlier run left on no branch (ct-113562): with nothing in it but commits origin's branch held it
// is made afresh on the change's branch; with anything else it refuses and stays as it was. Real git and processes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processesIn, type RunHands } from "../lineTrialBranch";
import { readState } from "../workspace/contract";
import { acquireWorkspace } from "../workspace/lifecycle";
import { putChangeInWorktree } from "./flowChange";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const saved: Record<string, string | undefined> = {};
let sandbox = "";
beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-detached-")));
  for (const [k, v] of Object.entries({ ...ENV, HOME: sandbox, CODECAST_DIR: path.join(sandbox, ".codecast") })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(sandbox, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();

const slug = "change-ct-1";
const branch = "ct-1-model";
/** A repo whose run worktree sits detached at the change's own commit. */
async function detached(name: string) {
  const here = path.join(sandbox, name);
  fs.mkdirSync(path.join(here, ".codecast"), { recursive: true });
  git(here, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(here, ".codecast/workspace.toml"), "[setup]\ninstall = []\n");
  fs.writeFileSync(path.join(here, ".gitignore"), ".codecast/worktrees/\n.codecast/workspaces/\n.codecast/logs/\n");
  git(here, "add", "-A");
  git(here, "commit", "-qm", "base");
  git(here, "switch", "-qc", branch);
  fs.writeFileSync(path.join(here, "model.txt"), "model\n");
  git(here, "add", "-A");
  git(here, "commit", "-qm", "model");
  const tip = git(here, "rev-parse", "HEAD");
  git(here, "switch", "-q", "main");
  const put = (hands?: RunHands) => putChangeInWorktree(here, slug, readState(here, slug)?.path ?? null, { branch, tip }, "ct-1", async () => {
    await acquireWorkspace(here, slug, { branch, skipPool: true });
  }, hands);
  await put();
  const tree = readState(here, slug)!.path;
  git(tree, "switch", "-q", "--detach");
  return { tip, tree, put };
}

test("at the change's own commit it goes back on the branch", async () => {
  const { tip, tree, put } = await detached("clean");
  await put();
  expect(git(tree, "symbolic-ref", "--short", "HEAD")).toBe(branch);
  expect(git(tree, "rev-parse", "HEAD")).toBe(tip);
}, 120_000);

test("a commit origin never had, or a file never committed, refuses and stays", async () => {
  const { tree, put } = await detached("loose");
  fs.writeFileSync(path.join(tree, "model.txt"), "only here\n");
  await expect(put()).rejects.toThrow(/is on no branch/);
  expect(fs.readFileSync(path.join(tree, "model.txt"), "utf-8")).toBe("only here\n");
  git(tree, "commit", "-qam", "never pushed");
  const loose = git(tree, "rev-parse", "HEAD");
  await expect(put()).rejects.toThrow(/is on no branch/);
  expect(git(tree, "rev-parse", "HEAD")).toBe(loose);
}, 120_000);

test("a settled agent that commits as it is stopped keeps its commit: the run refuses", async () => {
  const { tree, put } = await detached("stopping");
  const session = "177187d6-f065-454b-a797-f740e7896da4";
  const agent = spawn("perl", ["-e", "sleep 60", "--", "--session-id", session], { cwd: tree, detached: true, stdio: "ignore" });
  const kill = () => { try { process.kill(-agent.pid!, "SIGKILL"); } catch {} };
  try {
    for (let i = 0; i < 50 && !processesIn(tree).length; i++) await new Promise((r) => setTimeout(r, 100));
    let last = "";
    const hands: RunHands = {
      live: async (ids) => ids.map((id) => ({ id, working: false })),
      stop: async () => {
        fs.writeFileSync(path.join(tree, "model.txt"), "saved on the way out\n");
        git(tree, "commit", "-qam", "saved on the way out");
        last = git(tree, "rev-parse", "HEAD");
        kill();
      },
    };
    await expect(put(hands)).rejects.toThrow(/is on no branch/);
    expect(last).not.toBe("");
    expect(git(tree, "rev-parse", "HEAD")).toBe(last);
  } finally {
    kill();
  }
}, 120_000);
