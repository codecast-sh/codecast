import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { execFileSync, execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace } from "./lifecycle.js";
import { readState } from "./contract.js";

// What a failed or killed acquire leaves, and how one slow setup must not hold up another (ct-111636).

let repoRoot: string;
let codecastDir: string | undefined;

beforeEach(() => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-lifecycle-fail-"));
  codecastDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repoRoot, "host-state");
  execSync("git init -q -b main", { cwd: repoRoot });
  execSync("git config user.email t@t.t && git config user.name t", { cwd: repoRoot });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "test\n");
  execSync("git add . && git commit -q -m init", { cwd: repoRoot });
});

afterEach(() => {
  try { execSync("git worktree prune", { cwd: repoRoot, stdio: "ignore" }); } catch {}
  fs.rmSync(repoRoot, { recursive: true, force: true });
  if (codecastDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = codecastDir;
});

describe("a failed or killed acquire", () => {
  test("a setup failure removes the worktree, branch and record it made, and rethrows", async () => {
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, ".codecast/workspace.toml"),
      `[setup]\ninstall = ["exit 9"]\n`,
    );

    await expect(acquireWorkspace(repoRoot, "feat-fail")).rejects.toThrow();
    expect(readState(repoRoot, "feat-fail")).toBeNull();
    expect(fs.existsSync(path.join(repoRoot, ".codecast/worktrees/feat-fail"))).toBe(false);
    expect(execSync("git branch --list codecast/feat-fail", { cwd: repoRoot, encoding: "utf-8" }).trim()).toBe("");
  });

  test("a setup failure on a branch that was there before keeps the branch and its commits", async () => {
    execSync("git branch codecast/feat-kept", { cwd: repoRoot });
    const tip = execSync("git rev-parse codecast/feat-kept", { cwd: repoRoot, encoding: "utf-8" }).trim();
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, ".codecast/workspace.toml"), `[setup]\ninstall = ["exit 9"]\n`);
    await expect(acquireWorkspace(repoRoot, "feat-kept", { skipPool: true })).rejects.toThrow();
    expect(execSync("git rev-parse codecast/feat-kept", { cwd: repoRoot, encoding: "utf-8" }).trim()).toBe(tip);
    expect(fs.existsSync(path.join(repoRoot, ".codecast/worktrees/feat-kept"))).toBe(false);
    expect(readState(repoRoot, "feat-kept")).toBeNull();
  });

  test("a retry takes over the half-made folder a killed attempt left at its own record", async () => {
    const { setState } = await import("./contract.js");
    await acquireWorkspace(repoRoot, "feat-half", { skipPool: true });
    const tree = readState(repoRoot, "feat-half")!.path;
    // A `git worktree add` killed before it wrote the .git link, its record still creating.
    fs.rmSync(tree, { recursive: true, force: true });
    execSync("git worktree prune", { cwd: repoRoot });
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, "partial.txt"), "x");
    setState(repoRoot, "feat-half", "creating");
    const retry = await acquireWorkspace(repoRoot, "feat-half", { skipPool: true });
    expect(retry.workspace.state).toBe("ready");
    expect(fs.existsSync(path.join(tree, "partial.txt"))).toBe(false);
    expect(execSync("git rev-parse --show-toplevel", { cwd: tree, encoding: "utf-8" }).trim()).toBe(fs.realpathSync(tree));
  });

  test("a retry takes over the worktree of an attempt killed before its files were out", async () => {
    const { setState } = await import("./contract.js");
    await acquireWorkspace(repoRoot, "feat-empty", { skipPool: true });
    const { path: tree, branch } = readState(repoRoot, "feat-empty")!;
    execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: repoRoot });
    execFileSync("git", ["worktree", "add", "-q", "--no-checkout", tree, branch], { cwd: repoRoot });
    setState(repoRoot, "feat-empty", "creating");
    const retry = await acquireWorkspace(repoRoot, "feat-empty", { skipPool: true });
    expect(retry.workspace.state).toBe("ready");
    expect(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: tree, encoding: "utf-8" })).toBe("");
  });
});

describe("a failed acquire where the never-touch list covers something in the repository", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const listFile = () => path.join(process.env.CODECAST_DIR!, "host-trees.json");
  const list = (text: string) => { fs.mkdirSync(path.dirname(listFile()), { recursive: true }); fs.writeFileSync(listFile(), text); };
  const holdHost = () => list(JSON.stringify({ hold: { host: "kept for now" } }));
  const treeOf = (name: string) => path.join(repoRoot, ".codecast/worktrees", name);
  const recordOf = (name: string) => fs.readFileSync(path.join(repoRoot, ".codecast/workspaces", name, "state.json"), "utf-8");
  const entries = () => fs.readdirSync(path.join(repoRoot, ".git/worktrees")).sort();
  const install = (command: string) => { fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true }); fs.writeFileSync(path.join(repoRoot, ".codecast/workspace.toml"), `[setup]\ninstall = ["${command}"]\n`); };
  let said: string[];
  let errors: ReturnType<typeof spyOn>;

  beforeEach(() => {
    said = [];
    errors = spyOn(console, "error").mockImplementation((...a: unknown[]) => { said.push(a.join(" ")); });
    // Another worktree whose folder is away at this moment: a prune anywhere would drop its entry.
    git("worktree", "add", "-q", "-b", "away", path.join(repoRoot, "away"));
    fs.renameSync(path.join(repoRoot, "away"), path.join(repoRoot, "away-for-now"));
  });
  afterEach(() => { errors.mockRestore(); });
  const stays = () => said.filter((l) => l.startsWith("What the failed attempt made stays"));

  test.each([
    ["the machine is held", holdHost],
    ["only another tree in the repository is held", () => list(JSON.stringify({ hold: { paths: [treeOf("somebody-elses")] } }))],
    ["the list cannot be read", () => list("{ not json")],
  ])("a failed setup leaves its tree, branch and record, and every worktree entry: %s", async (_what, held) => {
    held();
    install("echo half > made.txt; exit 9");
    await expect(acquireWorkspace(repoRoot, "feat-fail", { skipPool: true })).rejects.toThrow(/exit 9|code 9|status 9/);
    expect(fs.readFileSync(path.join(treeOf("feat-fail"), "made.txt"), "utf-8")).toBe("half\n");
    expect(git("rev-parse", "codecast/feat-fail")).toBe(git("rev-parse", "main"));
    expect(readState(repoRoot, "feat-fail")?.state).toBe("broken");
    expect(entries()).toEqual(["away", "feat-fail"]);
    expect(stays()).toHaveLength(1);
    expect(stays()[0]).toContain(`its folder ${treeOf("feat-fail")}, its branch codecast/feat-fail`);
    expect(stays()[0]).toContain("never-touch list");
  });

  test("a failure after the branch was made and before the tree leaves the branch and every entry; the record goes", async () => {
    holdHost();
    fs.mkdirSync(path.join(repoRoot, ".codecast/worktrees"), { recursive: true });
    fs.chmodSync(path.join(repoRoot, ".codecast/worktrees"), 0o555);
    try {
      await expect(acquireWorkspace(repoRoot, "feat-fail", { skipPool: true, branch: "feat/x", startPoint: "main" })).rejects.toThrow(/git worktree add -b feat\/x/);
    } finally {
      fs.chmodSync(path.join(repoRoot, ".codecast/worktrees"), 0o755);
    }
    expect(git("rev-parse", "feat/x")).toBe(git("rev-parse", "main"));
    expect(readState(repoRoot, "feat-fail")).toBeNull();
    expect(entries()).toContain("away");
    expect(stays()).toHaveLength(1);
  });

  test("a retry from the same start point changes nothing and says to take another name", async () => {
    holdHost();
    install("echo half > made.txt; exit 9");
    const request = { skipPool: true, branch: "feat/x", startPoint: "main" };
    await expect(acquireWorkspace(repoRoot, "feat-fail", request)).rejects.toThrow();
    const before = [recordOf("feat-fail"), git("rev-parse", "feat/x"), entries(), fs.statSync(path.join(treeOf("feat-fail"), "made.txt")).mtimeMs];
    install("true");
    await expect(acquireWorkspace(repoRoot, "feat-fail", request)).rejects.toThrow(/was left unfinished, and what it made stays \(its folder .*, its branch feat\/x, its record\): .*never-touch list.*Take another name/);
    expect([recordOf("feat-fail"), git("rev-parse", "feat/x"), entries(), fs.statSync(path.join(treeOf("feat-fail"), "made.txt")).mtimeMs]).toEqual(before);
  });

  test("a retry leaves the half-made folder of a killed attempt and its record as they are", async () => {
    await acquireWorkspace(repoRoot, "feat-half", { skipPool: true });
    fs.rmSync(path.join(treeOf("feat-half"), ".git"));
    const { setState } = await import("./contract.js");
    setState(repoRoot, "feat-half", "creating");
    holdHost();
    const before = [recordOf("feat-half"), entries(), fs.readdirSync(treeOf("feat-half"))];
    await expect(acquireWorkspace(repoRoot, "feat-half", { skipPool: true })).rejects.toThrow(/is half made .* and stays: .*Take another name/);
    expect([recordOf("feat-half"), entries(), fs.readdirSync(treeOf("feat-half"))]).toEqual(before);
  });
});

describe("two setups at once, one slow (ct-111636)", () => {
  // The reservation lock is one per machine: whatever one setup does while holding it, every other waits on.
  const lockFile = () => path.join(process.env.CODECAST_DIR!, "workspace-ports", ".codecast-capability.lock");
  const gate = () => path.join(repoRoot, "gate");
  let savedPath: string | undefined;
  let savedMax: string | undefined;

  beforeEach(async () => {
    fs.mkdirSync(gate(), { recursive: true });
    savedPath = process.env.PATH;
    savedMax = process.env.CAST_MATERIALIZE_MAX;
    // Two makes at once, whatever this machine's memory says: the cap is not what these tests are about.
    process.env.CAST_MATERIALIZE_MAX = "4";
    const { machineMemoryProbe } = await import("../watcherMemory.js");
    spyOn(machineMemoryProbe, "read").mockReturnValue(null as never);
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
  });

  afterEach(() => {
    fs.writeFileSync(path.join(gate(), "go"), "");
    process.env.PATH = savedPath;
    if (savedMax === undefined) delete process.env.CAST_MATERIALIZE_MAX;
    else process.env.CAST_MATERIALIZE_MAX = savedMax;
  });

  const ports = `
[ports.web]
base = 42000
range = 100
`;

  test("a slow install holds no lock: the other setup reserves its port and finishes while it runs", async () => {
    // The worktree named slow blocks in its install until the test lets it go.
    fs.writeFileSync(path.join(repoRoot, ".codecast/workspace.toml"), `${ports}
[setup]
install = ['if [ "$(basename "$PWD")" = slow ]; then touch ${gate()}/started; while [ ! -f ${gate()}/go ]; do sleep 0.05; done; fi']
`);
    const { pollUntil } = await import("../test-helpers/pollUntil.js");
    const slow = acquireWorkspace(repoRoot, "slow", { skipPool: true, skipHooks: true, noPortProbe: true });
    await pollUntil(() => fs.existsSync(path.join(gate(), "started")), "the slow install to start");
    expect(fs.existsSync(lockFile())).toBe(false);
    const fast = await acquireWorkspace(repoRoot, "fast", { skipPool: true, skipHooks: true, noPortProbe: true });
    expect(fast.workspace.state).toBe("ready");
    expect(fs.existsSync(path.join(gate(), "go"))).toBe(false);
    fs.writeFileSync(path.join(gate(), "go"), "");
    const done = await slow;
    expect(done.workspace.state).toBe("ready");
    expect(done.workspace.ports.web).not.toBe(fast.workspace.ports.web);
  }, 60_000);

  test("slow git while judging stale reservations holds no lock: the other setup reserves its port meanwhile", async () => {
    fs.writeFileSync(path.join(repoRoot, ".codecast/workspace.toml"), ports);
    // A ready workspace whose branch has to be read to judge it, as a busy host's records all do.
    await acquireWorkspace(repoRoot, "older", { skipPool: true, skipHooks: true, skipSetup: true, noPortProbe: true });
    // git's first `for-each-ref` blocks until the test lets it go: the slow git call of a loaded host.
    const bin = path.join(repoRoot, "bin");
    fs.mkdirSync(bin);
    const realGit = execSync("command -v git", { encoding: "utf-8", shell: "/bin/sh" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = for-each-ref ] && mkdir ${gate()}/claimed 2>/dev/null; then
  touch ${gate()}/started
  while [ ! -f ${gate()}/go ]; do sleep 0.05; done
fi
exec ${realGit} "$@"
`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    const { pollUntil } = await import("../test-helpers/pollUntil.js");
    // The judging runs synchronously, so the slow setup runs in its own process.
    const child = Bun.spawn([process.execPath, "-e", `
      import { acquireWorkspace } from ${JSON.stringify(path.join(import.meta.dir, "lifecycle.ts"))};
      const r = await acquireWorkspace(${JSON.stringify(repoRoot)}, "slow", { skipPool: true, skipHooks: true, skipSetup: true, noPortProbe: true });
      console.log(JSON.stringify(r.workspace.ports));
    `], { stdout: "pipe", stderr: "pipe", env: process.env });
    try {
      await pollUntil(() => fs.existsSync(path.join(gate(), "started")), "the slow git call to start");
      expect(fs.existsSync(lockFile())).toBe(false);
      const fast = await acquireWorkspace(repoRoot, "fast", { skipPool: true, skipHooks: true, skipSetup: true, noPortProbe: true });
      expect(fast.workspace.state).toBe("ready");
      expect(fs.existsSync(path.join(gate(), "go"))).toBe(false);
      fs.writeFileSync(path.join(gate(), "go"), "");
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(JSON.parse(out).web).not.toBe(fast.workspace.ports.web);
    } finally {
      fs.writeFileSync(path.join(gate(), "go"), "");
      child.kill();
      await child.exited;
    }
  }, 60_000);
});
