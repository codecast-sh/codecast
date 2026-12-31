import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { procReading } from "./processCwds";
import { freshRunBranch, ownersOf, processesIn, type RunHands } from "./lineTrialBranch";
import { lineRunDir } from "./workflow/runner";
import { watchDir, writeWatchState } from "./check";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

describe("freshRunBranch", () => {
  test("a branch git refuses to create names git's own reason", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trial-branch-")));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    spawnSync("git", ["clone", "-q", origin, repo]);
    for (const [k, val] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(repo, "config", k, val);
    fs.writeFileSync(path.join(repo, "a.txt"), "x\n");
    sh(repo, "add", "."); sh(repo, "commit", "-qm", "base"); sh(repo, "push", "-q", "origin", "main");
    // A lock left by a git process that died mid-write blocks the ref.
    fs.mkdirSync(path.join(repo, ".git/refs/heads/codecast"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git/refs/heads/codecast/onefix-ct-9.lock"), "");
    await expect(freshRunBranch(repo, { name: "onefix" }, "ct-9")).rejects.toThrow(/Could not start codecast\/onefix-ct-9 from origin\/main: .*onefix-ct-9\.lock/);
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  test("a rerun sets the earlier run's branch, its uncommitted work and its run files aside, and starts from origin/main", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trial-branch-")));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    spawnSync("git", ["clone", "-q", origin, repo]);
    for (const [k, val] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(repo, "config", k, val);
    fs.writeFileSync(path.join(repo, "a.txt"), "unfixed\n");
    sh(repo, "add", "."); sh(repo, "commit", "-qm", "base"); sh(repo, "push", "-q", "origin", "main");
    const base = sh(repo, "rev-parse", "HEAD");

    // The earlier run: its fix committed, more left uncommitted, and its run files.
    const tree = path.join(root, "wt");
    sh(repo, "worktree", "add", "-q", "-b", "codecast/agentwatch-trial-ct-1", tree);
    fs.writeFileSync(path.join(tree, "a.txt"), "fixed\n");
    sh(tree, "commit", "-qam", "fix");
    fs.writeFileSync(path.join(tree, "b.txt"), "left over\n");
    const runDir = lineRunDir(repo, "agentwatch-trial-ct-1");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "red.json"), "{}");

    const fresh = await freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-1", new Date("2026-10-12T08:30:00Z"));
    expect(fresh).toEqual({ slug: "agentwatch-trial-ct-1", branch: "codecast/agentwatch-trial-ct-1", base: "origin/main", set_aside: "agentwatch-trial-ct-1-before-20261012-0830" });
    expect(sh(repo, "rev-parse", "codecast/agentwatch-trial-ct-1")).toBe(base);
    expect(sh(repo, "show", "codecast/agentwatch-trial-ct-1-before-20261012-0830:a.txt")).toBe("fixed");
    expect(sh(repo, "show", "codecast/agentwatch-trial-ct-1-before-20261012-0830:b.txt")).toBe("left over");
    expect(fs.existsSync(runDir)).toBe(false);
    expect(fs.existsSync(path.join(lineRunDir(repo, "agentwatch-trial-ct-1-before-20261012-0830"), "red.json"))).toBe(true);

    // A first run on a problem has nothing to set aside.
    expect((await freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-2")).set_aside).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  // Nov 20 and Nov 23: runs waiting at Queue each held a full workspace built at Start, and filled the Acme line hosts' disks.
  test("in a repo with a workspace manifest, a fresh run makes only its branch: no worktree and no workspace", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trial-manifest-")));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    spawnSync("git", ["clone", "-q", origin, repo]);
    for (const [k, val] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(repo, "config", k, val);
    fs.mkdirSync(path.join(repo, ".codecast"));
    fs.writeFileSync(path.join(repo, ".codecast", "workspace.toml"), "[setup]\ninstall = []\n");
    fs.writeFileSync(path.join(repo, "a.txt"), "unfixed\n");
    sh(repo, "add", "."); sh(repo, "commit", "-qm", "base"); sh(repo, "push", "-q", "origin", "main");

    const fresh = await freshRunBranch(repo, { name: "onefix" }, "ct-3");
    expect(fresh).toEqual({ slug: "onefix-ct-3", branch: "codecast/onefix-ct-3", base: "origin/main", set_aside: null });
    expect(sh(repo, "rev-parse", "codecast/onefix-ct-3")).toBe(sh(repo, "rev-parse", "origin/main"));
    expect(fs.existsSync(path.join(repo, ".codecast", "worktrees", "onefix-ct-3"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".codecast", "workspaces", "onefix-ct-3"))).toBe(false);
    expect(sh(repo, "worktree", "list", "--porcelain")).not.toContain("codecast/onefix-ct-3");
    fs.rmSync(root, { recursive: true, force: true });
  }, 60_000);

  // ct-60298: a build hand the runner settled while it worked was still in the
  // worktree when the next run cut its fresh branch; it found its branch reset
  // and put its fix back on it, so the next run proved against the old fix.
  const SESSION = "00000000-0000-4000-8000-000000000001";
  async function earlierRunWithHand() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trial-hand-")));
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    spawnSync("git", ["clone", "-q", origin, repo]);
    for (const [k, val] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) sh(repo, "config", k, val);
    fs.writeFileSync(path.join(repo, "a.txt"), "unfixed\n");
    sh(repo, "add", "."); sh(repo, "commit", "-qm", "base"); sh(repo, "push", "-q", "origin", "main");
    const tree = path.join(root, "wt");
    sh(repo, "worktree", "add", "-q", "-b", "codecast/agentwatch-trial-ct-7", tree);
    fs.writeFileSync(path.join(tree, "a.txt"), "fixed\n");
    sh(tree, "commit", "-qam", "fix");
    // The hand: a process working in the tree, started with its session id.
    const hand = spawn("perl", ["-e", "sleep 60", "--", "--session-id", SESSION], { cwd: tree, detached: true, stdio: "ignore" });
    for (let i = 0; i < 50 && !processesIn(tree).length; i++) await new Promise((r) => setTimeout(r, 100));
    const stopHand = () => { try { process.kill(-hand.pid!, "SIGKILL"); } catch {} };
    return { root, repo, tree, fixed: sh(repo, "rev-parse", "codecast/agentwatch-trial-ct-7"), stopHand };
  }

  test("a session still working in the earlier run's worktree refuses the fresh run and leaves its branch as it was", async () => {
    const { root, repo, fixed, stopHand } = await earlierRunWithHand();
    const stopped: string[] = [];
    const hands: RunHands = { live: async (ids) => ids.map((id) => ({ id, working: true })), stop: async (id) => { stopped.push(id); } };
    try {
      await expect(freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-7", new Date(), hands)).rejects.toThrow(/still working/);
      expect(stopped).toEqual([]);
      expect(sh(repo, "rev-parse", "codecast/agentwatch-trial-ct-7")).toBe(fixed);
    } finally {
      stopHand();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("a settled session left in the worktree is stopped, and the fresh branch starts from origin/main", async () => {
    const { root, repo, fixed, stopHand } = await earlierRunWithHand();
    const stopped: string[] = [];
    const hands: RunHands = { live: async (ids) => ids.map((id) => ({ id, working: false })), stop: async (id) => { stopped.push(id); stopHand(); } };
    try {
      const fresh = await freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-7", new Date("2026-10-16T14:23:00Z"), hands);
      expect(stopped).toEqual([SESSION]);
      expect(sh(repo, "rev-parse", "codecast/agentwatch-trial-ct-7")).toBe(sh(repo, "rev-parse", "origin/main"));
      expect(sh(repo, "rev-parse", `codecast/${fresh.set_aside}`)).toBe(fixed);
    } finally {
      stopHand();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  // th75zjnq (ct-60855): the earlier run's hands asked `cast check`, and its
  // watchers (one tsc per program) kept working in the tree for the 45 minutes
  // until their idle exit, so the next run was refused as "still in use".
  test("the earlier run's typecheck watchers are stopped, and the fresh branch starts", async () => {
    const { root, repo, tree, stopHand } = await earlierRunWithHand();
    stopHand();
    const home = path.join(root, "codecast-home");
    const before = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = home;
    // Named as a real watcher is: only a process running check-watch is a watcher to stop.
    const tsc = spawn("perl", ["-e", '$0 = "codecast check-watch tree backend tsconfig.json"; sleep 60'], { cwd: path.join(tree), detached: true, stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && !processesIn(tree).some((p) => p.pid === tsc.pid); i++) await new Promise((r) => setTimeout(r, 100));
      writeWatchState(watchDir(tree, "backend"), { pid: tsc.pid!, project: "backend", tsconfig: "tsconfig.json", root: tree, startedAt: Date.now(), inProgress: false });
      const fresh = await freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-7", new Date("2026-10-16T14:23:00Z"));
      expect(fresh.set_aside).toBeTruthy();
      expect(processesIn(tree)).toEqual([]);
      expect(fs.existsSync(path.join(watchDir(tree, "backend"), "state.json"))).toBe(false);
    } finally {
      try { process.kill(-tsc.pid!, "SIGKILL"); } catch {}
      if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("with no lsof to read, nobody is said to be out of a tree: processesIn throws", () => {
    const pathEnv = process.env.PATH;
    const { available } = procReading;
    procReading.available = () => false; // as on a Mac, which has no /proc
    process.env.PATH = "/nonexistent";
    try {
      expect(() => processesIn("/tmp/some-tree")).toThrow("Could not read which processes sit in /tmp/some-tree");
    } finally {
      procReading.available = available;
      process.env.PATH = pathEnv;
    }
  });

  test("ownersOf puts each process to the agent session it works for: its own, or the nearest ancestor's", () => {
    // ct-60857 on the box: the tips session (claude --resume, its cwd outside
    // the worktree) ran a tool call that cd'd into it, and the shell and its
    // find outlived the call.
    const ps = [
      `18227 18185 claude --resume 177187d6-f065-454b-a797-f740e7896da4 --model opus --dangerously-skip-permissions`,
      "19749 18227 /bin/zsh -c source snapshot.sh && eval 'cd /wt && find / -name probe2.ts'",
      "19752 19749 /bin/zsh -c source snapshot.sh",
      "19753 19752 bfs -S dfs / -name probe2.ts",
      `4000 1 /Users/x/.codecast/bin/claude --permission-mode bypassPermissions --session-id ${SESSION} --model opus -- You are running unattended`,
      "4100 1 codex resume 0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b",
      "5567 1 codecast check --json",
    ].join("\n");
    const owners = ownersOf([19749, 19753, 4000, 4100, 5567], ps);
    expect(owners.get(19753)).toEqual({ session: "177187d6-f065-454b-a797-f740e7896da4", self: false });
    expect(owners.get(19749)).toEqual({ session: "177187d6-f065-454b-a797-f740e7896da4", self: false });
    expect(owners.get(4000)).toEqual({ session: SESSION, self: true });
    expect(owners.get(4100)).toEqual({ session: "0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b", self: true });
    expect(owners.has(5567)).toBe(false);
  });

  // An agent outside the tree whose tool call left a process working in it.
  async function earlierRunWithStrayTool() {
    const run = await earlierRunWithHand();
    run.stopHand();
    // The hand sits in the tree until it has ended: seen there, it would pass for the tool below.
    for (let i = 0; i < 50 && processesIn(run.tree).length; i++) await new Promise((r) => setTimeout(r, 100));
    const agent = spawn("perl", ["-e", `system("cd '${run.tree}' && exec perl -e 'sleep 60'"); sleep 60`, "--", "--session-id", SESSION], { cwd: run.root, detached: true, stdio: "ignore" });
    for (let i = 0; i < 50 && !processesIn(run.tree).length; i++) await new Promise((r) => setTimeout(r, 100));
    const stop = () => { try { process.kill(-agent.pid!, "SIGKILL"); } catch {} };
    return { ...run, agent, stop };
  }

  test("a settled session's tool left in the worktree is stopped, its session is not, and the fresh branch starts", async () => {
    const { root, repo, tree, agent, stop } = await earlierRunWithStrayTool();
    const stopped: string[] = [];
    const hands: RunHands = { live: async (ids) => ids.map((id) => ({ id, working: false })), stop: async (id) => { stopped.push(id); } };
    try {
      expect(processesIn(tree).length).toBe(1);
      const fresh = await freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-7", new Date("2026-10-16T14:23:00Z"), hands);
      expect(fresh.set_aside).toBeTruthy();
      expect(stopped).toEqual([]);
      expect(() => process.kill(agent.pid!, 0)).not.toThrow();
    } finally {
      stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("a working session's tool in the worktree refuses the fresh run, naming the session", async () => {
    const { root, repo, fixed, stop } = await earlierRunWithStrayTool();
    const hands: RunHands = { live: async (ids) => ids.map((id) => ({ id, working: true })), stop: async () => {} };
    try {
      await expect(freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-7", new Date(), hands)).rejects.toThrow(`still working in it (${SESSION.slice(0, 7)})`);
      expect(sh(repo, "rev-parse", "codecast/agentwatch-trial-ct-7")).toBe(fixed);
    } finally {
      stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
