// A command that only lists or reports leaves the checkouts it reads byte for byte as they were: no refreshed index, no
// lock file, no notice taken. Each test reads a tree whose index is stale (a tracked file touched, its content the
// same), which a plain `git status` writes back, and a control at the end shows that it would have.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Command } from "commander";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readLaptopEnvironment } from "./cloud/env/inventory.js";
import { ParityLedger } from "./cloud/env/parity.js";
import { guideDiffReader } from "./changeGuideDiff.js";
import { getGitInfo, gitOut } from "./daemon.js";
import { moveCloneKeepReason } from "./hostDiskSweep.js";
import { REMOTE_WORKSPACE_LIST_SCRIPT } from "./hosts/cli.js";
import { dirtyPaths } from "./land/checkoutReport.js";
import { deviceId } from "./remote/device.js";
import { findLeftovers } from "./land/leftovers.js";
import { releaseRunWorktree } from "./lineTrialBranch.js";
import { isolateCodecastDirEachTest } from "./test-helpers/codecastDir.js";
import { registerWorkspaceCommand } from "./workspace/cli.js";
import { keptNoticesFile } from "./workspace/destroyGuard.js";
import { ownReservationFile } from "./workspace/ownReservation.js";
import { treePolicyFile } from "./workspace/treePolicy.js";
import { repoFlowAtDefault } from "./workflow/repoFlowAtDefault.js";
import { buildWorktreeMirror } from "./worktreeMirror.js";

setDefaultTimeout(60_000);
isolateCodecastDirEachTest();

const main = path.resolve(import.meta.dir, "main.ts");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let home: string;
let repo: string;
let tree: string;
let at = 0;

/** Every file and folder under `dir`, .git included, with its times and content. */
function everything(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of ["", ...(fs.readdirSync(dir, { recursive: true }) as string[])].sort()) {
    const p = path.join(dir, rel);
    const st = fs.lstatSync(p, { bigint: true });
    out[rel] = `${st.mtimeNs} ${st.ino} ${st.isFile() ? createHash("sha256").update(fs.readFileSync(p)).digest("hex") : ""}`;
  }
  return out;
}

/** Give the tracked files a new time and the same content, so the index no longer matches them. */
function touchTracked(checkout: string): void {
  at += 60;
  for (const f of git(checkout, "ls-files").split("\n")) fs.utimesSync(path.join(checkout, f), 1_700_000_000 + at, 1_700_000_000 + at);
}

/** Run `listing` over `repo` and `tree` with stale indexes, and expect nothing under `repo` to change. */
async function leavesAsItWas<T>(listing: () => T | Promise<T>): Promise<T> {
  for (const c of [repo, tree]) { git(c, "status"); touchTracked(c); }
  const before = everything(repo);
  const got = await listing();
  expect(everything(repo)).toEqual(before);
  for (const c of [repo, tree]) {
    const index = git(c, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const was = fs.readFileSync(index);
    git(c, "status");
    expect(fs.readFileSync(index).equals(was)).toBe(false); // the index was stale: a plain status rewrites it
  }
  return got;
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "read-only-listings-")));
  repo = path.join(home, "work", "app");
  tree = path.join(repo, ".codecast", "worktrees", "onefix-ct-1");
  fs.mkdirSync(path.join(repo, ".codecast"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".codecast/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  fs.writeFileSync(path.join(repo, ".codecast", "workspace.toml"), "");
  git(repo, "worktree", "add", "-q", "-b", "codecast/onefix-ct-1", tree);
  fs.writeFileSync(path.join(tree, "new.txt"), "new\n");
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("a listing changes nothing in the checkouts it reads", () => {
  test("the worktrees of a host, its own `cast ws ls` included", async () => {
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "cast"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(main)} "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(keptNoticesFile(repo), "a tree was kept\n");
    const r = await leavesAsItWas(() => spawnSync("bash", ["-c", REMOTE_WORKSPACE_LIST_SCRIPT], {
      encoding: "utf-8", env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CODECAST_NO_AUTOSTART: "1" },
    }));
    expect(r.stdout).toContain("(no workspaces)");
    expect(r.stdout).toContain(`@@\t${repo}\tmain\t${git(repo, "rev-parse", "HEAD")}\t\n`);
    expect(r.stdout).toMatch(new RegExp(`@@\t${tree}\t\\S+\t\\w+\tdirty\n`));
    expect(r.stderr).toContain("a tree was kept");
  });

  test("the worktrees a machine publishes", async () => {
    const mirror = await leavesAsItWas(() => buildWorktreeMirror(repo));
    expect(JSON.parse(mirror!.rows[0].content).worktrees.map((w: { dirty?: boolean }) => w.dirty)).toEqual([false, true]);
  });

  test("the git state a machine reports for its sessions", async () => {
    expect(await leavesAsItWas(async () => [await gitOut(repo, ["status", "--porcelain"]), await gitOut(tree, ["status", "--porcelain"])])).toEqual([undefined, "?? new.txt"]);
  });

  test("the status and diff synced with a session", async () => {
    fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-qm", "b");
    const touched = await leavesAsItWas(() => getGitInfo(repo));
    expect([touched!.status, touched!.diff]).toEqual([undefined, undefined]);
    fs.writeFileSync(path.join(repo, "b.txt"), "edited\n");
    const edited = await leavesAsItWas(() => getGitInfo(repo));
    expect(edited!.status).toBe("M b.txt");
    expect(edited!.diff).toContain("-b\n+edited");
    expect(edited!.diff).not.toContain("a.txt");
  });

  test("the diff a change guide is cut from", async () => {
    fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-qm", "b");
    const read = () => { const g = guideDiffReader(repo, "HEAD"); return [g.diffFor("a.txt"), g.diffFor("b.txt")]; };
    const plain = read();
    expect(await leavesAsItWas(read)).toEqual(plain);
    fs.writeFileSync(path.join(repo, "b.txt"), "edited\n");
    expect((await leavesAsItWas(read))[1]).toContain("-b\n+edited");
  });

  test("the uncommitted files of a checkout report", async () => {
    expect(await leavesAsItWas(async () => [await dirtyPaths(repo), await dirtyPaths(tree)])).toEqual([[], ["new.txt"]]);
  });

  test("what a ship left behind", async () => {
    const left = await leavesAsItWas(async () => [await findLeftovers(repo, Date.now() + 60_000, { upstream: "main" }), await findLeftovers(tree, Date.now() + 60_000, { upstream: "main" })]);
    expect(left.map((r) => r.left.map((l) => l.path))).toEqual([[], ["new.txt"]]);
  });

  test("a repo flow compared with the default branch's", async () => {
    const flow = path.join(repo, ".codecast", "flows", "x.cast");
    fs.mkdirSync(path.dirname(flow));
    for (const version of ["old", "new"]) {
      fs.writeFileSync(flow, version);
      git(repo, "add", "-f", flow);
      git(repo, "commit", "-qm", version);
    }
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    expect(await leavesAsItWas(() => repoFlowAtDefault("x", repo, flow))).toMatchObject({ use: "unparsed", behind: [".codecast/flows/x.cast"] });
  });

  test("whether a moved checkout must stay", async () => {
    expect(await leavesAsItWas(async () => [await moveCloneKeepReason(repo), await moveCloneKeepReason(tree)])).toEqual(["no record of what the move landed", "uncommitted changes"]);
  });

  test("a dry run of releasing an ended run's worktree", async () => {
    expect(await leavesAsItWas(() => releaseRunWorktree(repo, { name: "onefix" }, "ct-1", true))).toEqual({ slug: "onefix-ct-1", committed: true });
  });

  test("a dry run of taking a laptop's repositories along", async () => {
    const plan = await leavesAsItWas(() => readLaptopEnvironment(new ParityLedger(), {
      home, now: Date.now(), days: 14, config: null, dryRun: true, only: [repo, tree],
      footprint: () => ({ root: "", areas: [], services: [], tools: [] }),
      mirror: async () => ({ entries: [], skipped: [], excludesApplied: [], warnings: [], gitIdentity: {} }),
      required: () => ({ node: { minMajor: 22, install: "22.12.0", source: "laptop" }, clients: {}, tools: [], unsupported: [], mcp: [], cli: {} }),
      loginShellEnv: () => [], listening: () => [], exePath: () => "", containers: () => [], folderBytes: () => 0,
    }));
    expect(plan.repos.map((r) => r.name)).toEqual(["~/work/app", "~/work/app/.codecast/worktrees/onefix-ct-1"]);
  });

  test("the files `cast context --auto` searches by", async () => {
    const asked: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => { asked.push(await req.text()); return Response.json({ conversations: [] }); } });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "config.json"), JSON.stringify({ auth_token: "test", convex_url: url }));
      await leavesAsItWas(async () => {
        for (const cwd of [repo, tree]) {
          const child = spawn(process.execPath, [main, "context", "--auto"], { cwd, stdio: "ignore", env: { ...process.env, HOME: home, PWD: cwd, CODECAST_NO_AUTOSTART: "1" } });
          await new Promise((done) => child.on("exit", done));
        }
      });
      expect(asked.join("\n")).toContain(path.join(tree, "new.txt"));
    } finally {
      server.stop(true);
    }
  });
});

describe("the notice that a tree was kept", () => {
  const notice = "cast ws destroy old: the tree was kept, not deleted.";
  const stderrTty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  const cwd = process.cwd();
  beforeEach(() => {
    fs.writeFileSync(keptNoticesFile(repo), `${notice}\n\n`);
    reserved(null);
    process.chdir(repo);
  });
  afterEach(() => {
    process.chdir(cwd);
    if (stderrTty) Object.defineProperty(process.stderr, "isTTY", stderrTty);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
  });

  /** Run `cast ws <args>` here, at a terminal or without one, and return what it said on stderr. */
  async function ws(terminal: boolean, ...args: string[]): Promise<string> {
    Object.defineProperty(process.stderr, "isTTY", { value: terminal, configurable: true });
    const said: string[] = [];
    const spies = [
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation((...a: unknown[]) => { said.push(a.join(" ")); }),
      spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never),
    ];
    try {
      const program = new Command();
      registerWorkspaceCommand(program);
      await program.parseAsync(["ws", ...args], { from: "user" }).catch((err: Error) => { if (!/^exit /.test(err.message)) throw err; });
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return said.join("\n");
  }
  /** What the daemon last read of this machine's reservation. */
  const reserved = (label: string | null) => fs.writeFileSync(ownReservationFile(), JSON.stringify({ device_id: deviceId(), reserved_for: label, read_at: 1 }));
  const waiting = () => fs.existsSync(keptNoticesFile(repo));
  const hold = (text: string) => { fs.mkdirSync(path.dirname(treePolicyFile()), { recursive: true }); fs.writeFileSync(treePolicyFile(), text); };

  test("shows in a listing with no terminal and stays for a person", async () => {
    const before = everything(repo);
    expect(await ws(false, "ls")).toContain(notice);
    expect(await ws(false, "ls")).toContain(notice);
    expect(everything(repo)).toEqual(before);
  });

  test("shows once in a listing at a terminal", async () => {
    expect(await ws(true, "ls")).toContain(notice);
    expect(waiting()).toBe(false);
    expect(await ws(true, "ls")).not.toContain(notice);
  });

  test("shows once in a destroy, with a terminal or without", async () => {
    expect(await ws(false, "destroy", "nothing-here")).toContain(notice);
    expect(waiting()).toBe(false);
  });

  test("a held checkout, a held host and a list that cannot be read keep it, in ls and destroy alike", async () => {
    const before = everything(repo);
    for (const policy of [JSON.stringify({ hold: { paths: [repo] } }), JSON.stringify({ hold: { host: "kept as it is" } }), "{ not json"]) {
      hold(policy);
      expect(await ws(true, "ls")).toContain(notice);
      expect(await ws(true, "destroy", "nothing-here")).toContain(notice);
      expect(everything(repo)).toEqual(before);
    }
  });

  test("a machine kept for its records, or whose reservation was never read, keeps it too; any other reservation does not", async () => {
    const before = everything(repo);
    for (const kept of [() => reserved("records, until further notice"), () => fs.rmSync(ownReservationFile())]) {
      kept();
      expect(await ws(true, "ls")).toContain(notice);
      expect(await ws(true, "destroy", "nothing-here")).toContain(notice);
      expect(everything(repo)).toEqual(before);
    }
    reserved("someone's own work");
    expect(await ws(true, "ls")).toContain(notice);
    expect(waiting()).toBe(false);
  });
});
