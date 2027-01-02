// `cast ws destroy` refuses a tree that holds work only it has, and checks again just before the delayed delete
// (destroyGuard.ts, ct-116878). On pl1327-b 74 idle Union trees held commits on no origin branch, and destroy would have
// deleted each five minutes after it was asked. Real git throughout, with a bare repository as the remote.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace, destroyWorkspace } from "./lifecycle.js";
import { procReading } from "../processCwds.js";
import { DestroyRefused, keptNotices, readDestroyMark, readTreeProcesses, reapDestroyed, reapPatiently, type DestroyMark } from "./destroyGuard.js";
import { ownReservationFile } from "./ownReservation.js";
import { deviceId } from "../remote/device.js";
import { sweepLockPath, sweepTrashDetached } from "./trash.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

let base: string;
let repoRoot: string;
let remote: string;
let savedDir: string | undefined;
const children: ChildProcess[] = [];
const run = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const git = (...args: string[]) => run(repoRoot, ...args);
const worktrees = () => path.join(repoRoot, ".codecast", "worktrees");
const trash = () => fs.readdirSync(worktrees()).filter((n) => n.startsWith("_trash-")).map((n) => path.join(worktrees(), n));
const bare = { skipSetup: true, skipHooks: true, skipPool: true };
const make = async (name: string) => (await acquireWorkspace(repoRoot, name, bare)).workspace.path;
const commit = (tree: string, file: string, text = file) => { fs.writeFileSync(path.join(tree, file), text); run(tree, "add", file); run(tree, "commit", "-qm", `add ${file}`); };
const refusal = async (name: string, opts = {}) => {
  const err = await destroyWorkspace(repoRoot, name, opts).then(() => null, (e) => e);
  expect(err).toBeInstanceOf(DestroyRefused);
  return (err as DestroyRefused).message;
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-guard-")));
  repoRoot = path.join(base, "repo");
  remote = path.join(base, "remote.git");
  savedDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(base, "host-state");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), ".env\n.codecast/\nnode_modules/\nnotes/\n");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "test\n");
  fs.writeFileSync(path.join(repoRoot, ".env"), "KEY=main\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  git("remote", "set-head", "origin", "main");
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  fs.rmSync(base, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
});

describe("cast ws destroy refuses a tree that holds work", () => {
  test("a clean tree goes, its trash marked with what was checked", async () => {
    const tree = await make("clean");
    fs.copyFileSync(path.join(repoRoot, ".env"), path.join(tree, ".env")); // workspace.toml's copy, unchanged
    fs.mkdirSync(path.join(tree, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(tree, "node_modules", "dep", "index.js"), "x");
    const said: string[] = [];
    expect(await destroyWorkspace(repoRoot, "clean", { say: (l) => said.push(l) })).toBe("released");
    expect(said).toEqual([]);
    expect(fs.existsSync(tree)).toBe(false);
    const [t] = trash();
    expect(readDestroyMark(t)).toMatchObject({ name: "clean", formerPath: tree, forced: false, branch: "codecast/clean", seen: { nested: [], pids: [], unchecked: [] } });
    const mark = readDestroyMark(t)!;
    expect(mark.v).toBe(1);
    expect(mark.filesVersion).toBe(2);
    expect(Object.keys(mark.seen.files)).toEqual([".env"]);
    const envStat = fs.lstatSync(path.join(t, ".env"));
    expect(mark.seen.files[".env"]).toBe(`${Math.round(envStat.mtimeMs)}:${envStat.size}`);
    // Its git directory went into the trash with it, HEAD pinned to its commit: git answers there, and its branch is
    // free for a new tree.
    expect(run(t, "rev-parse", "HEAD")).toBe(git("rev-parse", "codecast/clean"));
    expect(run(t, "status", "--porcelain")).toBe("");
    expect(git("worktree", "list")).not.toContain("clean");
    await make("clean");
  }, 60_000);

  // pruneWorktrees.test.ts does the same to a prune. The git here fails one listing of the destroy, a later one each round.
  test("a clean tree goes though another prune drops an entry during any one of its worktree listings", async () => {
    const realPath = process.env.PATH;
    const [bin, calls, at] = ["bin", "calls", "at"].map((n) => path.join(base, n));
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case "$*" in *"worktree list"*)
  echo x >> "${calls}"
  if [ "$(wc -l < "${calls}")" -eq "$(cat "${at}")" ]; then echo "fatal: failed to read '.git/worktrees/other/locked': No such file or directory" >&2; exit 128; fi;;
esac
exec "${Bun.which("git")}" "$@"
`, { mode: 0o755 });
    let listings = 1;
    for (let n = 1; n <= listings; n++) {
      const tree = await make(`clean-${n}`);
      fs.writeFileSync(calls, "");
      fs.writeFileSync(at, String(n));
      process.env.PATH = `${bin}:${realPath}`;
      try { expect(await destroyWorkspace(repoRoot, `clean-${n}`)).toBe("released"); } finally { process.env.PATH = realPath; }
      expect(fs.existsSync(tree)).toBe(false);
      // The run again of the listing that failed is one more call than the destroy makes.
      listings = fs.readFileSync(calls, "utf-8").length / 2 - 1;
    }
    expect(listings).toBeGreaterThanOrEqual(2);
  }, 120_000);

  // Setup writes its log into the tree; a repository that does not ignore .codecast/logs lists it as untracked.
  test("what codecast writes into a tree itself (its setup log) is no work; an edit to a tracked file there is", async () => {
    git("rm", "-q", "--cached", ".gitignore");
    fs.writeFileSync(path.join(repoRoot, ".gitignore"), ".env\nnode_modules/\nnotes/\n");
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, ".codecast", "workspace.toml"), "[setup]\n");
    git("add", ".gitignore", ".codecast/workspace.toml");
    git("commit", "-qm", "track workspace.toml, ignore no .codecast");
    git("push", "-q", "origin", "main");
    const tree = await make("logged");
    fs.mkdirSync(path.join(tree, ".codecast", "logs"), { recursive: true });
    fs.writeFileSync(path.join(tree, ".codecast", "logs", "setup-1.log"), "x");
    fs.appendFileSync(path.join(tree, ".codecast", "workspace.toml"), "copy = []\n");
    expect(await refusal("logged")).toContain("1 uncommitted or untracked file: .codecast/workspace.toml");
    run(tree, "checkout", "--", ".codecast/workspace.toml");
    expect(await destroyWorkspace(repoRoot, "logged")).toBe("released");
  }, 60_000);

  test("uncommitted and untracked files, named", async () => {
    const tree = await make("dirty");
    fs.appendFileSync(path.join(tree, "README.md"), "edit\n");
    fs.writeFileSync(path.join(tree, "new.ts"), "x");
    const msg = await refusal("dirty");
    expect(msg).toContain("refused: dirty still holds work only it has:");
    expect(msg).toContain("2 uncommitted or untracked files: README.md, new.ts");
    expect(fs.existsSync(path.join(tree, "new.ts"))).toBe(true);
    expect(trash()).toEqual([]);
  }, 60_000);

  test("commits on no remote, named; pushed, parked under refs/backup, or squash-merged they count as on the remote", async () => {
    const tree = await make("ahead");
    commit(tree, "a.ts");
    expect(await refusal("ahead")).toMatch(/1 commit on no remote: [0-9a-f]+ add a\.ts/);

    // Parked on the remote under refs/backup: kept there.
    run(tree, "push", "-q", "origin", "HEAD:refs/backup/host/ahead");
    expect(await destroyWorkspace(repoRoot, "ahead")).toBe("released");

    // Squash-merged: main holds the content as a commit of its own, so the branch's commit is on no remote.
    const squashed = await make("squashed");
    commit(squashed, "b.ts", "b\n");
    fs.writeFileSync(path.join(repoRoot, "b.ts"), "b\n");
    git("add", "b.ts");
    git("commit", "-qm", "squash of b");
    git("push", "-q", "origin", "main");
    const said: string[] = [];
    expect(await destroyWorkspace(repoRoot, "squashed", { say: (l) => said.push(l) })).toBe("released");
    expect(said.join("\n")).toContain("its 1 commit on no remote is already on origin/main by content");
  }, 60_000);

  test("another worktree whose branch has no commit yet stops no destroy", async () => {
    const tree = await make("clean");
    const unborn = await make("unborn");
    run(unborn, "update-ref", "-d", "HEAD");
    expect(git("worktree", "list", "--porcelain")).toMatch(/^HEAD 0+$/m);
    commit(tree, "a.ts");
    expect(await refusal("clean")).toMatch(/1 commit on no remote: [0-9a-f]+ add a\.ts/);
    run(tree, "push", "-q", "origin", "HEAD");
    expect(await destroyWorkspace(repoRoot, "clean")).toBe("released");
  }, 60_000);

  test("a fetch that fails refuses, saying so", async () => {
    const tree = await make("offline");
    commit(tree, "c.ts");
    git("remote", "set-url", "origin", path.join(base, "gone.git"));
    expect(await refusal("offline")).toContain("could not fetch origin");
    expect(fs.existsSync(tree)).toBe(true);
  }, 60_000);

  test("a worktree nested inside it, named", async () => {
    const parent = await make("parent");
    await acquireWorkspace(parent, "inner", bare);
    expect(await refusal("parent")).toContain("1 worktree nested inside it: .codecast/worktrees/inner");
  }, 60_000);

  // A checkout another tool made inside the tree, that git does not list (a clone, or a pruned registration).
  test("a checkout under .claude/worktrees or .conductor that git does not list, named as nested, its work kept", async () => {
    const tree = await make("hosting");
    const side = path.join(tree, ".claude", "worktrees", "side");
    execFileSync("git", ["clone", "-q", remote, side]);
    run(side, "config", "user.email", "t@t.t");
    run(side, "config", "user.name", "t");
    commit(side, "precious.ts");
    fs.writeFileSync(path.join(side, "notes.md"), "x");
    fs.mkdirSync(path.join(tree, ".conductor", "ws"), { recursive: true });
    fs.writeFileSync(path.join(tree, ".conductor", "ws", "a.ts"), "x");
    const msg = await refusal("hosting");
    expect(msg).toContain("2 worktrees nested inside it: .claude/worktrees/side, .conductor/ws");
    expect(msg).not.toContain("uncommitted");
    // A file loose in a tree root is no checkout: it counts as untracked work.
    fs.rmSync(path.join(tree, ".claude"), { recursive: true });
    fs.rmSync(path.join(tree, ".conductor", "ws"), { recursive: true });
    fs.writeFileSync(path.join(tree, ".conductor", "loose.md"), "x");
    expect(await refusal("hosting")).toContain("1 uncommitted or untracked file: .conductor/loose.md");
  }, 60_000);

  test("a process with its working directory in it, named by pid and name", async () => {
    const tree = await make("busy");
    const child = spawn("sleep", ["60"], { cwd: tree, stdio: "ignore" });
    children.push(child);
    expect(await refusal("busy")).toContain(`1 process with a working directory or an open file in it: pid ${child.pid} (sleep)`);
  }, 60_000);

  // A `find .` from the main checkout walks every worktree. Nine trees were refused for two of them (Dec 25).
  test("a search passing through holds nothing; a file open for writing, or kept open for reading, does", async () => {
    const tree = await make("searched");
    // Holds the tree open as a directory and opens one file after another to read, as a search does.
    const holder = async (body: string) => {
      const child = spawn("bun", ["-e", `const fs = require("fs"); const t = process.argv[1]; ${body}; console.log("up"); setInterval(() => {}, 1000);`, tree], { cwd: base, stdio: ["ignore", "pipe", "inherit"] });
      children.push(child);
      await new Promise((r) => child.stdout!.once("data", r));
      return child;
    };
    fs.mkdirSync(path.join(tree, "node_modules"));
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(tree, "node_modules", `${i}`), "x");
    const search = await holder(`fs.openSync(t, "r"); let n = 0, fd, walk; const step = () => { if (fd) fs.closeSync(fd); try { fd = fs.openSync(t + "/node_modules/" + (n++ % 40), "r"); } catch { clearInterval(walk); } }; step(); walk = setInterval(step, 100)`);
    expect(await readTreeProcesses([tree])).toEqual([]);
    const reader = await holder(`fs.openSync(t + "/README.md", "r")`);
    expect((await readTreeProcesses([tree]))!.map((p) => p.pid)).toEqual([reader.pid!]);
    reader.kill("SIGKILL");
    await new Promise((r) => reader.once("exit", r));
    const writer = await holder(`fs.openSync(t + "/node_modules/0", "a")`);
    expect(await refusal("searched")).toContain(`1 process with a working directory or an open file in it: pid ${writer.pid} (`);
    writer.kill("SIGKILL");
    await new Promise((r) => writer.once("exit", r));
    expect(search.exitCode).toBeNull();
    expect(await destroyWorkspace(repoRoot, "searched")).toBe("released");
  }, 60_000);

  // What the leniency above must never let through: someone at work in the tree.
  test("an agent in one of its folders, an editor with a file open from outside, or a program run from it still stops it", async () => {
    const tree = await make("worked");
    const folder = path.join(tree, "node_modules", "dep"); // git ignores it, so only the process is in the way
    fs.mkdirSync(folder, { recursive: true });
    const start = async (cwd: string, body: string, program = "bun") => {
      const child = spawn(program, ["-e", `const fs = require("fs"); ${body}; console.log("up"); setInterval(() => {}, 1000);`, folder], { cwd, stdio: ["ignore", "pipe", "inherit"] });
      children.push(child);
      await new Promise((r) => child.stdout!.once("data", r));
      return child;
    };
    const stop = async (child: ChildProcess) => { child.kill("SIGKILL"); await new Promise((r) => child.once("exit", r)); };
    const stops = async (child: ChildProcess) => expect(await refusal("worked")).toContain(`1 process with a working directory or an open file in it: pid ${child.pid} (`);

    // An idle agent has no file open: its working directory alone counts, below the tree's root too.
    const agent = await start(folder, "");
    await stops(agent);
    await stop(agent);
    // An editor started elsewhere keeps its swap file open to read and write, the directory beside it.
    const editor = await start(base, `fs.openSync(process.argv[1], "r"); fs.openSync(process.argv[1] + "/.index.js.swp", "w+")`);
    await stops(editor);
    await stop(editor);
    // A program that lives in the tree, run from elsewhere.
    const program = path.join(folder, "tool");
    fs.copyFileSync(process.execPath, program, fs.constants.COPYFILE_FICLONE);
    const tool = await start(base, "", program);
    await stops(tool);
    await stop(tool);
    expect(await destroyWorkspace(repoRoot, "worked")).toBe("released");
  }, 60_000);

  test("a process that starts work in the tree while a reader is looked at again is named too", async () => {
    const tree = await make("joined");
    const reader = spawn("tail", ["-f", path.join(tree, "README.md")], { cwd: base, stdio: ["ignore", "pipe", "ignore"] });
    children.push(reader);
    await new Promise((r) => reader.stdout!.once("data", r)); // it prints the file once it has it open
    let joined: ChildProcess | undefined;
    const real = globalThis.setTimeout;
    // The wait between the two readings is the one timer of a second.
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 1_000 && !joined) children.push((joined = spawn("sleep", ["60"], { cwd: tree, stdio: "ignore" })));
      return real(fn, ms);
    }) as typeof setTimeout);
    try {
      const pids = (await readTreeProcesses([tree]))!.map((p) => p.pid);
      expect(joined).toBeDefined();
      expect(pids.sort()).toEqual([reader.pid!, joined!.pid!].sort());
    } finally { timer.mockRestore(); }
  }, 60_000);

  // The reading Macs use, run on any machine: there it outlasted the tests' waits looking up each connection's host name.
  test("lsof is asked for no host or port names, and one cut off part way is no answer", async () => {
    const tree = await make("mac");
    const bin = path.join(base, "bin");
    const args = path.join(base, "lsof-args");
    const lsof = (ending: string) => fs.writeFileSync(path.join(bin, "lsof"), `#!/bin/sh\necho "$*" > '${args}'\nprintf 'p777\\ncvim\\nfcwd\\nn${tree}\\n'\n${ending}\n`, { mode: 0o755 });
    fs.mkdirSync(bin);
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    const linux = spyOn(procReading, "available").mockReturnValue(false);
    try {
      lsof("exit 1");
      expect(await readTreeProcesses([tree])).toEqual([{ pid: 777, command: "vim" }]);
      expect(fs.readFileSync(args, "utf-8").split(/\s/)).toContain("-nP");
      lsof("kill -9 $$");
      expect(await readTreeProcesses([tree])).toBeNull();
    } finally {
      linux.mockRestore();
      process.env.PATH = PATH;
    }
  }, 60_000);

  // `cast check` leaves a watcher and its tsc in the tree for up to 45 minutes after the last ask: codecast's own, no work.
  test("codecast's own typecheck watcher in it is stopped, with its child, and a clean tree goes", async () => {
    const tree = await make("checked");
    // A stand-in `cast check-watch` (ps reads "check-watch" in its command line) that stops its child on SIGTERM, as the watcher stops tsc.
    const watcher = spawn("bash", ["-c", "sleep 60 & kid=$!; trap 'kill $kid; exit 0' TERM; wait", "check-watch"], { cwd: tree, stdio: "ignore" });
    children.push(watcher);
    const check = await import("../check.js");
    check.writeWatchState(check.watchDir(tree, "cli"), { pid: watcher.pid!, project: "cli", tsconfig: "tsconfig.json", root: tree, startedAt: Date.now(), inProgress: false });
    // Anything else in the tree is still refused.
    const other = spawn("sleep", ["60"], { cwd: tree, stdio: "ignore" });
    children.push(other);
    expect(await refusal("checked")).toContain(`1 process with a working directory or an open file in it: pid ${other.pid} (sleep)`);
    other.kill("SIGKILL");
    await new Promise((r) => other.once("exit", r));
    const watcher2 = spawn("bash", ["-c", "sleep 60 & kid=$!; trap 'kill $kid; exit 0' TERM; wait", "check-watch"], { cwd: tree, stdio: "ignore" });
    children.push(watcher2);
    check.writeWatchState(check.watchDir(tree, "cli"), { pid: watcher2.pid!, project: "cli", tsconfig: "tsconfig.json", root: tree, startedAt: Date.now(), inProgress: false });
    const said: string[] = [];
    expect(await destroyWorkspace(repoRoot, "checked", { say: (l) => said.push(l) })).toBe("released");
    expect(said).toEqual(["checked: stopped 1 typecheck watcher in it"]);
    expect(fs.existsSync(tree)).toBe(false);
  }, 60_000);

  test("ignored files outside node_modules and build output are named in a warning, a changed .env among them", async () => {
    const tree = await make("ignored");
    fs.writeFileSync(path.join(tree, ".env"), "KEY=changed\n");
    fs.mkdirSync(path.join(tree, "notes"));
    fs.writeFileSync(path.join(tree, "notes", "plan.md"), "x");
    const said: string[] = [];
    expect(await destroyWorkspace(repoRoot, "ignored", { say: (l) => said.push(l) })).toBe("released");
    expect(said).toEqual(["warning: ignored holds 2 ignored files outside node_modules and build output, lost with the tree: .env, notes/"]);
  }, 60_000);

  test("--force removes it anyway and says what is lost; through the CLI the refusal names each reason", async () => {
    const tree = await make("forced");
    fs.writeFileSync(path.join(tree, "wip.ts"), "x");
    commit(tree, "d.ts");
    const cli = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, "-e", `
        import { Command } from "commander";
        import { registerWorkspaceCommand } from ${JSON.stringify(path.join(import.meta.dir, "cli.ts"))};
        process.chdir(${JSON.stringify(repoRoot)});
        const program = new Command();
        registerWorkspaceCommand(program);
        await program.parseAsync(["bun", "cast", "workspace", "destroy", ...${JSON.stringify(args)}]);
      `], { env: process.env });
      return { code: r.exitCode, stdout: r.stdout.toString().trim(), stderr: r.stderr.toString().trim() };
    };
    const refused = cli("forced");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("destroy refused: forced still holds work only it has:\n  - 1 uncommitted or untracked file: wip.ts\n  - 1 commit on no remote:");
    expect(refused.stderr).toContain("pass --force to remove it anyway");
    const forced = cli("--force", "forced");
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("--force: forced goes with what it holds, which is lost:\n  - 1 uncommitted or untracked file: wip.ts\n  - 1 commit on no remote:");
    expect(forced.stdout).toEndWith("destroyed: forced");
    expect(fs.existsSync(tree)).toBe(false);
    expect(readDestroyMark(trash()[0])?.forced).toBe(true);
  }, 60_000);
});

describe("a destroy that fails after its tree was moved", () => {
  for (const sameName of [false, true]) test(`gives the tree back to git where it stands${sameName ? ", a worktree added under its name meanwhile left alone" : ""}`, async () => {
    const tree = await make("back");
    const other = path.join(base, "elsewhere", "back");
    const real = fs.renameSync;
    // The workspace's record is dropped last, after git's own.
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (!String(to).includes("_released-")) return real(from, to);
      if (sameName) git("worktree", "add", "-q", "-b", "other", other, "main");
      throw new Error("the last step failed");
    });
    try { await expect(destroyWorkspace(repoRoot, "back")).rejects.toThrow(/the last step failed/); } finally { rename.mockRestore(); }
    git("worktree", "prune");
    expect(run(tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/back");
    expect(run(tree, "status", "--porcelain")).toBe("");
    expect(git("worktree", "list", "--porcelain")).toContain(`worktree ${tree}\n`);
    if (sameName) expect(run(other, "rev-parse", "--abbrev-ref", "HEAD")).toBe("other");
  }, 60_000);
});

describe("the check again just before the delayed delete", () => {
  const told: Array<{ mark: DestroyMark; body: string }> = [];
  const tell = async (mark: DestroyMark, body: string) => { told.push({ mark, body }); return "test"; };
  beforeEach(() => { told.length = 0; });

  test("an unchanged tree is deleted", async () => {
    await make("quiet");
    await destroyWorkspace(repoRoot, "quiet");
    const [t] = trash();
    expect(await reapDestroyed(t, { tell })).toEqual({ deleted: true });
    expect(fs.existsSync(t)).toBe(false);
    expect(told).toEqual([]);
  }, 60_000);

  test("changing main's env does not restore an unchanged destroyed tree", async () => {
    const tree = await make("env-main");
    fs.copyFileSync(path.join(repoRoot, ".env"), path.join(tree, ".env"));
    await destroyWorkspace(repoRoot, "env-main", { processes: async () => [] });
    fs.writeFileSync(path.join(repoRoot, ".env"), "KEY=new-main-value\n");
    expect(await reapDestroyed(trash()[0], { tell, processes: async () => [] })).toEqual({ deleted: true });
    expect(told).toEqual([]);
  }, 60_000);

  test("an env edited in the trash stays protected even when main has the same new value", async () => {
    const tree = await make("env-edited");
    fs.copyFileSync(path.join(repoRoot, ".env"), path.join(tree, ".env"));
    await destroyWorkspace(repoRoot, "env-edited", { processes: async () => [] });
    const [t] = trash();
    fs.writeFileSync(path.join(t, ".env"), "KEY=new-shared-value\n");
    fs.copyFileSync(path.join(t, ".env"), path.join(repoRoot, ".env"));
    expect(await reapDestroyed(t, { tell, processes: async () => [] })).toMatchObject({
      deleted: false, keptAt: tree, changed: ["1 file written or changed in it: .env"],
    });
  }, 60_000);

  test.each([false, true])("a legacy mark keeps its original ignored-file rule (trash edited: %s)", async (edited) => {
    const tree = await make("legacy-env");
    fs.copyFileSync(path.join(repoRoot, ".env"), path.join(tree, ".env"));
    await destroyWorkspace(repoRoot, "legacy-env", { processes: async () => [] });
    const [t] = trash();
    const mark = readDestroyMark(t)!;
    // The old CLI wrote v1 and omitted this env because it matched main.
    delete mark.seen.files[".env"];
    delete mark.filesVersion;
    fs.writeFileSync(path.join(t, ".git", "codecast-destroy.json"), JSON.stringify({ ...mark, v: 1 }));
    if (edited) fs.writeFileSync(path.join(t, ".env"), "KEY=edited-in-trash\n");
    const result = await reapDestroyed(t, { tell, processes: async () => [] });
    if (edited) {
      expect(result).toMatchObject({ deleted: false, keptAt: tree, changed: ["1 file written or changed in it: .env"] });
    } else {
      expect(result).toEqual({ deleted: true });
      expect(told).toEqual([]);
    }
  }, 60_000);

  test("a forced tree that changed no further is deleted", async () => {
    const tree = await make("forced-quiet");
    fs.writeFileSync(path.join(tree, "wip.ts"), "x");
    await destroyWorkspace(repoRoot, "forced-quiet", { force: true });
    expect(await reapDestroyed(trash()[0], { tell })).toEqual({ deleted: true });
  }, 60_000);

  test("a file written into it during the delay keeps it: back where it stood, a working checkout, and the asker told", async () => {
    const tree = await make("late");
    await destroyWorkspace(repoRoot, "late");
    const [t] = trash();
    fs.writeFileSync(path.join(t, "late.ts"), "written after the destroy");
    const r = await reapDestroyed(t, { tell });
    expect(r).toEqual({ deleted: false, keptAt: tree, changed: ["1 file written or changed in it: late.ts"], told: "test" });
    expect(fs.readFileSync(path.join(tree, "late.ts"), "utf8")).toBe("written after the destroy");
    expect(run(tree, "status", "--porcelain")).toBe("?? late.ts");
    // Back on its branch, which still points where it did.
    expect(run(tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/late");
    expect(git("worktree", "list")).toContain(tree);
    expect(fs.existsSync(path.join(tree, ".codecast-destroy.json")) || fs.existsSync(path.join(path.dirname(tree), ".git", "codecast-destroy.json"))).toBe(false);
    expect(told[0].body).toContain("cast ws destroy late: the tree was kept, not deleted.");
    expect(told[0].body).toContain(`It is back at ${tree}`);
    // Destroyed again once it is clean, it goes.
    fs.rmSync(path.join(tree, "late.ts"));
    expect(await destroyWorkspace(repoRoot, "late")).toBe("unrecorded");
  }, 60_000);

  test("a commit made during the delay keeps it, beside its old place when a new tree took the name", async () => {
    const tree = await make("moved");
    await destroyWorkspace(repoRoot, "moved");
    const [t] = trash();
    commit(t, "e.ts");
    await make("moved");
    const r = await reapDestroyed(t, { tell });
    expect(r.deleted).toBe(false);
    if (r.deleted || !("keptAt" in r)) throw new Error(`not kept: ${JSON.stringify(r)}`);
    expect(r.keptAt.startsWith(`${tree}-kept-`)).toBe(true);
    expect(r.changed[0]).toMatch(/^a commit was made in it: [0-9a-f]+ add e\.ts$/);
    expect(run(r.keptAt, "log", "-1", "--format=%s")).toBe("add e.ts");
  }, 60_000);

  test("the branch deleted right after the destroy, as Local CI's scratch does, changes nothing: it is deleted", async () => {
    await make("scratch");
    await destroyWorkspace(repoRoot, "scratch");
    git("branch", "-D", "codecast/scratch");
    expect(await reapDestroyed(trash()[0], { tell })).toEqual({ deleted: true });
    expect(told).toEqual([]);
  }, 60_000);

  test("a remote that cannot be reached at sweep time changes nothing: it is deleted", async () => {
    await make("offline");
    await destroyWorkspace(repoRoot, "offline");
    git("remote", "set-url", "origin", path.join(base, "gone.git"));
    expect(await reapDestroyed(trash()[0], { tell })).toEqual({ deleted: true });
  }, 60_000);

  test("a hold forced over that went away is nothing new: the process exited, and it is deleted", async () => {
    await make("ran");
    let pids = [{ pid: 4242, command: "bun" }];
    const processes = async () => pids;
    await destroyWorkspace(repoRoot, "ran", { force: true, processes });
    expect(readDestroyMark(trash()[0])?.seen.pids).toEqual([4242]);
    pids = [];
    expect(await reapDestroyed(trash()[0], { tell, processes })).toEqual({ deleted: true });
  }, 60_000);

  test("a new process keeps it; processes that cannot be read leave the trash for a later sweep, neither deleted nor put back", async () => {
    const tree = await make("watched");
    await destroyWorkspace(repoRoot, "watched", { processes: async () => [] });
    const [t] = trash();
    expect(await reapDestroyed(t, { tell, processes: async () => null })).toEqual({ deleted: false, deferred: ["which processes work in it could not be read"] });
    expect(fs.existsSync(t)).toBe(true);
    expect(told).toEqual([]);
    const r = await reapDestroyed(t, { tell, processes: async () => [{ pid: 777, command: "vim" }] });
    expect(r).toMatchObject({ deleted: false, keptAt: tree, changed: ["1 process started working in it: pid 777"] });
  }, 60_000);

  test("a person who asked from no session finds the notice at their next destroy or ls", async () => {
    await make("noted");
    await destroyWorkspace(repoRoot, "noted");
    const [t] = trash();
    fs.writeFileSync(path.join(t, "late.ts"), "x");
    const mark = readDestroyMark(t)!;
    const file = path.join(t, ".git", "codecast-destroy.json");
    fs.writeFileSync(file, JSON.stringify({ ...mark, asker: { session: null, user: "t" } }));
    expect((await reapDestroyed(t)).deleted).toBe(false);
    fs.writeFileSync(ownReservationFile(), JSON.stringify({ device_id: deviceId(), reserved_for: null, read_at: 1 }));
    expect(keptNotices(repoRoot, true)).toContain("cast ws destroy noted: the tree was kept, not deleted.");
    expect(keptNotices(repoRoot, true)).toBeNull();
  }, 60_000);

  test("a destroyed tree waits while another delete holds the sweep lock, and goes once that ends", async () => {
    await make("busy");
    await destroyWorkspace(repoRoot, "busy");
    const [t] = trash();
    const lock = sweepLockPath(worktrees())!;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() })); // a delete still running
    expect(await reapDestroyed(t, { tell, processes: async () => [] })).toEqual({ deleted: false, deferred: ["another delete is running on this disk"] });
    expect(fs.existsSync(t)).toBe(true);
    fs.rmSync(lock);
    expect(await reapDestroyed(t, { tell, processes: async () => [] })).toEqual({ deleted: true });
    expect(fs.existsSync(t)).toBe(false);
    expect(fs.existsSync(lock)).toBe(false);
  }, 60_000);

  test("the recheck waits as long as another delete runs, its claim kept young, and then deletes", async () => {
    await make("met");
    await destroyWorkspace(repoRoot, "met");
    const [t] = trash();
    const lock = sweepLockPath(worktrees())!;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const longAgo = new Date(Date.now() - 60 * 60_000);
    let waits = 0;
    const wait = async () => {
      if (waits++) expect(Date.now() - fs.statSync(t).mtimeMs).toBeLessThan(60_000);
      fs.utimesSync(t, longAgo, longAgo);
      if (waits === 20) fs.rmSync(lock);
    };
    expect(await reapPatiently(t, { tell, processes: async () => [], wait })).toEqual({ deleted: true });
    expect(waits).toBe(20);
    expect(fs.existsSync(t)).toBe(false);
  }, 60_000);

  test("work that appears while the recheck waits for another delete still brings the tree back", async () => {
    const tree = await make("late");
    await destroyWorkspace(repoRoot, "late");
    const [t] = trash();
    const lock = sweepLockPath(worktrees())!;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const wait = async () => { fs.writeFileSync(path.join(t, "late.txt"), "new"); fs.rmSync(lock); };
    expect(await reapPatiently(t, { tell, processes: async () => [], wait })).toMatchObject({ deleted: false, keptAt: tree });
    expect(fs.readFileSync(path.join(tree, "late.txt"), "utf-8")).toBe("new");
  }, 60_000);

  test("the recheck leaves the tree to a later sweep when its checks keep failing, and stops when its claim is gone", async () => {
    await make("unread");
    await destroyWorkspace(repoRoot, "unread");
    const [t] = trash();
    let waits = 0;
    const kept = await reapPatiently(t, { tell, processes: async () => null, wait: async () => { waits++; } });
    expect(kept).toEqual({ deleted: false, deferred: ["which processes work in it could not be read"] });
    expect(waits).toBe(4);
    expect(fs.existsSync(t)).toBe(true);
    const lock = sweepLockPath(worktrees())!;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const taken = await reapPatiently(t, { tell, processes: async () => [], wait: async () => fs.renameSync(t, `${t}-taken`) });
    expect(taken).toEqual({ deleted: false, deferred: ["it is no longer there"] });
    expect(fs.existsSync(`${t}-taken`)).toBe(true);
    fs.rmSync(lock);
  }, 60_000);

  // One sweep, both kinds of trash: its own rm holds the lock while the recheck it started runs. No second sweep or reap.
  test("a destroyed tree goes after the slow delete its own sweep started, with nothing else asking", async () => {
    await make("mixed");
    await destroyWorkspace(repoRoot, "mixed");
    fs.mkdirSync(path.join(worktrees(), "_trash-plain"));
    const longAgo = new Date(Date.now() - 60 * 60_000);
    for (const t of trash()) fs.utimesSync(t, longAgo, longAgo);
    let ended = 0;
    const claimed = sweepTrashDetached(worktrees(), () => {
      const slow = spawn("sleep", ["12"], { stdio: "ignore" });
      children.push(slow);
      slow.on("exit", () => { ended = Date.now(); });
      return slow.pid;
    });
    const checking = claimed.find((c) => path.basename(c).startsWith("_trash-checking-"))!;
    await pollUntil(() => ended > 0, "the slow delete ends", { ms: 20_000 });
    expect(fs.existsSync(checking)).toBe(true);
    await pollUntil(() => !fs.existsSync(checking), "the destroyed tree is deleted", { ms: 15_000 });
  }, 90_000);

  test("the sweep hands a destroyed tree to the recheck and deletes other trash as before", async () => {
    await make("swept");
    await destroyWorkspace(repoRoot, "swept");
    const plain = path.join(worktrees(), "_trash-plain");
    fs.mkdirSync(plain);
    const longAgo = new Date(Date.now() - 60 * 60_000);
    for (const t of trash()) fs.utimesSync(t, longAgo, longAgo);
    const removed: string[][] = [];
    const rechecked: string[][] = [];
    sweepTrashDetached(worktrees(), (_f, args) => { removed.push(args.filter((a) => a.includes("_trash-"))); }, (claimed) => rechecked.push(claimed));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toHaveLength(1);
    expect(path.basename(removed[0][0])).toStartWith("_trash-sweeping-");
    expect(rechecked).toHaveLength(1);
    expect(path.basename(rechecked[0][0])).toStartWith("_trash-checking-");
    expect(await reapDestroyed(rechecked[0][0], { tell, processes: async () => [] })).toEqual({ deleted: true });
  }, 60_000);
});
