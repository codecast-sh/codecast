// A change run takes away the worktree it made, on a machine that keeps every worktree (ct-120191). Real git on an
// invented repository whose GitHub is a bare one on disk; every case that stays also checks that nothing moved.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeGithub } from "../test-helpers/fakeGithub";
import { acquireWorkspace } from "../workspace/lifecycle";
import { madeTree } from "../workspace/madeTree";
import { madeCopy, markRunCopy, mayPassOverForRun, removeRunCopy, RUN_COPY_MACHINES, runCopyRecord, runOver } from "./runOwnCopy";
import { releaseEndedRunTree, restoreRunTree } from "./runWorktree";

setDefaultTimeout(60_000);
const LISTED = "ef88ddfcedb6c683";
const NAME = "change-ct-1";
const BRANCH = "codecast/ct1";
const AUTHOR = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...AUTHOR } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

let root = "";
let repo = "";
let tree = "";
let saved: Record<string, string | undefined> = {};
const holds = (hold: object) => fs.writeFileSync(path.join(root, "home/.codecast/host-trees.json"), JSON.stringify({ archive: { on: false }, hold }));
const write = (at: string, rel: string, text = "x") => { fs.mkdirSync(path.dirname(path.join(at, rel)), { recursive: true }); fs.writeFileSync(path.join(at, rel), text); };

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-copy-")));
  repo = path.join(root, "repo");
  tree = path.join(repo, ".codecast/worktrees", NAME);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const { env } = fakeGithub(root, repo);
  fs.mkdirSync(path.join(root, "home/.codecast"), { recursive: true });
  saved = {};
  for (const [k, v] of Object.entries({ ...env, ...AUTHOR, HOME: path.join(root, "home"), CODECAST_DIR: path.join(root, "home/.codecast") })) { saved[k] = process.env[k]; process.env[k] = v; }
  write(repo, ".gitignore", "node_modules/\n.env*\nrecordings/\n.codecast/*\n");
  write(repo, "a.txt", "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  git(repo, "push", "-q", "origin", "main");
  write(repo, "server/.env", "KEY=1");
  git(repo, "worktree", "add", "-q", "-b", BRANCH, tree, "main");
  // cast's own record, which every copy it makes has.
  write(repo, `.codecast/workspaces/${NAME}/state.json`, JSON.stringify({ name: NAME, sessions: [] }));
  write(tree, "a.txt", "changed\n");
  git(tree, "commit", "-qam", "the change");
  git(tree, "push", "-q", "origin", BRANCH);
  // As the setup leaves it: packages, its log, and the main checkout's env file.
  write(tree, "node_modules/p/index.js");
  write(tree, ".codecast/logs/setup-1.log", "installed");
  write(tree, "server/.env", "KEY=1");
  holds({ host: "records are kept", paths: [] });
  // The setup is done here. The pauses keep what it wrote and what a test writes apart on the file system's clock.
  Bun.sleepSync(30);
  markRunCopy(repo, "run-1", { tree, made: madeTree(tree) });
  Bun.sleepSync(30);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(root, { recursive: true, force: true });
});

const CHECKS = { machine: () => LISTED as string | null, reservedFor: () => "CI (own runner)" as string | null, nothingOpen: () => {} };
const remove = (checks: Partial<typeof CHECKS> = {}, run = "run-1") => removeRunCopy(repo, run, tree, { ...CHECKS, ...checks });
const files = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
const seen = () => [files(tree), git(repo, "worktree", "list"), git(repo, "for-each-ref", "refs/heads", "refs/stash"), fs.readFileSync(runCopyRecord(repo, "run-1"), "utf-8")];
async function expectStays(why: string | RegExp, act: () => ReturnType<typeof remove> = remove) {
  const before = seen();
  const r = await act();
  expect(r).toMatchObject({ removed: false });
  expect((r as { why: string }).why).toMatch(why);
  expect(seen()).toEqual(before);
}
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

describe("the copy a change run made", () => {
  test("goes, with a line that says how much room it gave; its branch and its setup log stay", async () => {
    const head = git(tree, "rev-parse", "HEAD");
    const r = await remove();
    expect(r?.removed && r.line).toMatch(new RegExp(`^Removed the run's own copy ${tree} at ${head}, \\d+ MB, `));
    expect(fs.existsSync(tree)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(NAME);
    expect(git(repo, "rev-parse", BRANCH)).toBe(head);
    const kept = path.dirname(runCopyRecord(repo, "run-1"));
    expect(files(kept).some((f) => f.endsWith("setup-1.log"))).toBe(true);
    // The main checkout's own env file is untouched.
    expect(fs.readFileSync(path.join(repo, "server/.env"), "utf-8")).toBe("KEY=1");
  });

  test("goes when it stood on a detached commit that is on GitHub", async () => {
    git(tree, "switch", "-q", "--detach");
    git(tree, "commit", "-q", "--allow-empty", "-m", "rebased");
    git(tree, "push", "-q", "origin", "HEAD:refs/heads/keep/ct-1");
    expect((await remove())?.removed).toBe(true);
  });

  for (const [what, act, why] of [
    ["a commit that is not on GitHub, though its own branch has it", () => git(tree, "commit", "-q", "--allow-empty", "-m", "own"), /is not on GitHub$/],
    ["a detached commit that is not on GitHub", () => { git(tree, "switch", "-q", "--detach"); git(tree, "commit", "-q", "--allow-empty", "-m", "own"); }, /is not on GitHub$/],
    ["a commit it made on another local branch", () => { git(tree, "switch", "-q", "-c", "aside"); git(tree, "commit", "-q", "--allow-empty", "-m", "own"); git(tree, "switch", "-q", BRANCH); }, /is not on GitHub$/],
    ["a stash made in it", () => { write(tree, "a.txt", "half\n"); git(tree, "stash"); }, "a stash was made on a commit it stood on"],
    ["an edited file", () => write(tree, "a.txt", "edited"), "it holds files that are not committed"],
    ["an untracked file", () => write(tree, "note.txt"), "it holds files that are not committed"],
    ["an env file that differs from the main checkout's", () => write(tree, "server/.env", "KEY=2"), "the first is server/.env"],
    ["an env file the main checkout lacks", () => write(tree, ".env.local", "KEY=1"), "the first is .env.local"],
    ["an env file that is a link", () => { fs.rmSync(path.join(tree, "server/.env")); fs.symlinkSync(path.join(repo, "server/.env"), path.join(tree, "server/.env")); }, "the first is server/.env"],
    ["recordings in an ignored folder", () => write(tree, "recordings/a.webm"), "the first is recordings/a.webm"],
    ["a dump in an ignored folder", () => write(tree, "recordings/db.sql"), "the first is recordings/db.sql"],
    ["a hold that names it", () => holds({ host: "records are kept", paths: [{ path: tree, reason: "look at it" }] }), "on this host's never-touch list: look at it"],
    ["a hold list that cannot be read", () => fs.writeFileSync(path.join(root, "home/.codecast/host-trees.json"), "{"), /never-touch list cannot be read/],
    ["a session that worked in it", () => write(repo, `.codecast/workspaces/${NAME}/state.json`, JSON.stringify({ sessions: ["s1"] })), "a session worked in it"],
    ["GitHub that does not answer", () => { process.env.GIT_SSH_COMMAND = "false"; }, /^git failed/],
  ] as Array<[string, () => void, string | RegExp]>) {
    test(`stays with ${what}`, async () => { act(); await expectStays(why); });
  }

  test("stays on a machine kept for records, on one that is not listed, and where that cannot be told", async () => {
    for (const purpose of ["records, until lifted", "Evidence", "legal hold"]) await expectStays("this machine is reserved", () => remove({ reservedFor: () => purpose }));
    await expectStays("no answer", () => remove({ reservedFor: () => { throw new Error("no answer"); } }));
    // The machines kept for records, whatever cast says they are reserved for.
    for (const id of ["28d80e22", "841f4f04", "f68a7744", "f1dfa382", "95160bc5"]) expect(RUN_COPY_MACHINES.some((m) => m.startsWith(id))).toBe(false);
    // An id that is not on the list, one that only begins like a listed one, and none.
    for (const id of ["0000aaaa0000aaaa", `${LISTED.slice(0, 8)}00000000`, null]) {
      await expectStays("a run removes no copy on this machine", () => remove({ machine: () => id }));
    }
  });

  test("another run's copy, and one no run marked, are not this run's", async () => {
    expect(await remove({}, "run-2")).toBeNull();
    fs.copyFileSync(runCopyRecord(repo, "run-1"), runCopyRecord(repo, "run-2"));
    await expectStays("another run made it", () => remove({}, "run-2"));
  });

  test.skipIf(process.platform !== "linux")("stays while a process works in it", async () => {
    const p = spawn("sleep", ["60"], { cwd: tree, stdio: "ignore" });
    try {
      await new Promise((r) => p.once("spawn", r));
      const { nothingOpen: _, ...checks } = CHECKS;
      await expectStays("a process has it open", () => removeRunCopy(repo, "run-1", tree, { ...checks, passOver: () => true }));
    } finally { p.kill("SIGKILL"); }
  });
});

describe("a run's end on a held machine", () => {
  const context = () => ({ worktree: NAME, branch: BRANCH, run_id: "run-1" });

  test("removes its copy once it is over for good, and tells the task", async () => {
    const told: string[] = [];
    await quiet(() => releaseEndedRunTree(repo, context(), { over: true, tell: async (t) => void told.push(t), checks: CHECKS }));
    expect(fs.existsSync(tree)).toBe(false);
    expect(told).toHaveLength(1);
    expect(told[0]).toStartWith(`Removed the run's own copy ${tree}`);
  });

  test("names a copy that stays, with why", async () => {
    write(tree, "note.txt");
    const told: string[] = [];
    await quiet(() => releaseEndedRunTree(repo, context(), { over: true, tell: async (t) => void told.push(t), checks: CHECKS }));
    expect(fs.readFileSync(path.join(tree, "note.txt"), "utf-8")).toBe("x");
    expect(told).toEqual([`Kept the run's own copy ${tree}: it holds files that are not committed. The machine: on this host's never-touch list: records are kept.`]);
  });

  test("touches nothing for a run that may go on, or a copy it did not make", async () => {
    const before = seen();
    const told: string[] = [];
    const tell = async (t: string) => void told.push(t);
    await quiet(() => releaseEndedRunTree(repo, context(), { over: false, tell, checks: CHECKS }));
    await quiet(() => releaseEndedRunTree(repo, { ...context(), run_id: "run-2" }, { over: true, tell, checks: CHECKS }));
    expect(seen()).toEqual(before);
    expect(told).toEqual([]);
  });

  test("a copy that was gone and is made again is marked again", async () => {
    expect((await remove())?.removed).toBe(true);
    expect(fs.existsSync(runCopyRecord(repo, "run-1"))).toBe(false);
    expect(await quiet(() => restoreRunTree(repo, context()))).toBeNull();
    expect(JSON.parse(fs.readFileSync(runCopyRecord(repo, "run-1"), "utf-8"))).toMatchObject({ run: "run-1", tree });
  });
});

describe("an acquire says whether git made the worktree in that call", () => {
  const acquire = (name: string) => acquireWorkspace(repo, name, { branch: `codecast/${name}`, skipPool: true, noPorts: true, despiteDiskHold: true });
  test("for a new one, and never for one that was there, with a record or without", async () => {
    await quiet(async () => {
      const first = await acquire("change-ct-2");
      expect(first).toMatchObject({ created: true, made: { id: madeTree(first.workspace.path).id } });
      expect((await acquire("change-ct-2")).made).toBeUndefined();
      // Somebody's checkout whose record is gone: the acquire takes it over and says "created" of the record.
      fs.rmSync(path.join(repo, ".codecast/workspaces/change-ct-2"), { recursive: true });
      const again = await acquire("change-ct-2");
      expect(again.created).toBe(true);
      expect(again.made).toBeUndefined();
    });
  });
});

describe("what counts", () => {
  test("a run is over when it completed and its landing did not fail", async () => {
    expect(runOver("completed", {})).toBe(true);
    expect(runOver("completed", { merge: "success" })).toBe(true);
    expect(runOver("completed", { merge: "failure" })).toBe(false);
    expect(runOver("completed", { ship: "failure" })).toBe(false);
    expect(runOver("failed", {})).toBe(false);
    expect(runOver(undefined, {})).toBe(false);
  });

  test("only an acquire that made the worktree gives a copy to mark", async () => {
    const made = { id: "1:2:3", at: "2026-01-02T03:04:05.678Z" };
    expect(madeCopy(`${JSON.stringify({ path: "/r/x", created: true, made })}\n`)).toEqual({ tree: "/r/x", made });
    expect(madeCopy(`a line\n${JSON.stringify({ path: "/r/x", created: true, made })}`)).toEqual({ tree: "/r/x", made });
    // A checkout that was there and had no record: "created" is said of the record.
    expect(madeCopy('{"name":"x","path":"/r/x","created":true}')).toBeNull();
    expect(madeCopy('{"path":"/r/x","created":true,"made":{"id":"1:2:3"}}')).toBeNull();
    expect(madeCopy("")).toBeNull();
    markRunCopy(repo, "run-3", null);
    markRunCopy(repo, undefined, { tree, made: madeTree(tree) });
    markRunCopy(repo, "run-3", { tree, made: { ...madeTree(tree), id: "1:2:3" } });
    expect(fs.existsSync(runCopyRecord(repo, "run-3"))).toBe(false);
  });

  test("CI's hidden processes are passed over by their slice, and only from a home closed to them", async () => {
    const ci = { name: "bun", parent: "1", uid: 988, cgroup: "0::/ownci.slice/ownci-1.slice/step.service\n" };
    expect(mayPassOverForRun(ci, 1000, 0o40750)).toBe(true);
    expect(mayPassOverForRun({ ...ci, uid: 0 }, 1000, 0o40750)).toBe(true);
    expect(mayPassOverForRun({ ...ci, name: "postgres", cgroup: "0::/owncipg.slice/postgresql@15-ownci.service" }, 1000, 0o40750)).toBe(true);
    expect(mayPassOverForRun(ci, 1000, 0o40755)).toBe(false);
    expect(mayPassOverForRun({ ...ci, uid: 1000 }, 1000, 0o40750)).toBe(false);
    expect(mayPassOverForRun({ ...ci, uid: null }, 1000, 0o40750)).toBe(false);
    expect(mayPassOverForRun({ ...ci, cgroup: null }, 1000, 0o40750)).toBe(false);
    expect(mayPassOverForRun({ ...ci, cgroup: "0::/user.slice/user-988.slice/session-1.scope" }, 1000, 0o40750)).toBe(false);
    expect(mayPassOverForRun({ ...ci, cgroup: "0::/system.slice/ownci.slice.service" }, 1000, 0o40750)).toBe(false);
  });
});
