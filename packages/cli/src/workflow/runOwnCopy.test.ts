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
import { Stays } from "../workspace/ownCopy";
import { madeCopy, markRunCopy, mayPassOverForRun, removeRunCopy, RUN_COPY_MACHINES, runCopyRecord } from "./runOwnCopy";
import { dueCopies, tryDueCopies, tryLaterCopy } from "./runCopyLater";
import { liveRunnerPid } from "./runResume";
import { releaseEndedRunTree, restoreRunTree, runOver } from "./runWorktree";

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

describe("a second try at a copy that stayed because a process could not be read", () => {
  const HOUR = 3_600_000;
  const context = () => ({ worktree: NAME, branch: BRANCH, run_id: "run-1" });
  const clear = CHECKS;
  /** What the look at the processes says of one it cannot read (ownCopy.test.ts has the look itself). Which ones a machine has, and whether it shows them at all, differs. */
  const hidden = { ...CHECKS, nothingOpen: () => { throw new Stays("process 7 (sudo) cannot be read and is not on the list of system services", "process"); } };
  let status: string | null = "completed";
  let stations: Array<{ node_id: string; outcome?: string }> = [];
  let said: string[] = [];
  let deaf = false;
  /** The other runs of the same work, as the server lists them; null where it does not answer. */
  let others: Array<Record<string, unknown>> | null = [];
  let asked: Array<Record<string, unknown>> = [];
  beforeEach(() => { status = "completed"; stations = []; said = []; deaf = false; others = []; asked = []; });
  const call = async (route: string, body: Record<string, unknown>) => {
    if (route === "/cli/workflow-runs/list") {
      if (status === null) return null;
      const own = { _id: "run-1", status, created_at: 100, node_statuses: stations };
      if (body.run_id) return { runs: [own] };
      asked.push(body);
      return others && { runs: [...others, own] };
    }
    if (route !== "/cli/work/comment") throw new Error(route);
    if (deaf) return null;
    said.push(`${body.short_id}: ${body.text}`);
    return {};
  };
  const ends = async (checks: object, over = true) => {
    const told: string[] = [];
    await quiet(() => releaseEndedRunTree(repo, context(), { over, tell: async (t) => void told.push(t), about: { taskId: "ct-1" }, checks }));
    return told;
  };
  /** The runs live on this machine; null where that cannot be asked. */
  let live: Set<string> | null = new Set();
  beforeEach(() => { live = new Set(); });
  const again = (hours: number, checks: object = clear) => tryLaterCopy("run-1", call, { now: Date.now() + hours * HOUR, checks, live: async () => live });
  /** Another run's checkpoint, which says it works in the same folder. */
  const worksThere = (run: string) => write(repo, `.git/cast-line/${NAME}/runs/${run}.json`, JSON.stringify({ run_id: run, context: { worktree: NAME } }));
  const due = (hours: number) => dueCopies(Date.now() + hours * HOUR);
  const note = () => path.join(root, "home/.codecast/run-copies-later/run-1.json");

  test("it goes once the process is gone, long after the run's end, and the task hears that once", async () => {
    expect((await ends(hidden))[0]).toMatch(/cannot be read and is not on the list of system services.* It is tried again later, for 7 days\.$/);
    expect(await due(0.5)).toEqual([]);
    expect(await due(1.1)).toEqual(["run-1"]);
    expect(await again(1.1, hidden)).toContain("cannot be read");
    expect(await due(1.2)).toEqual([]);
    expect(said).toEqual([]);
    expect(fs.existsSync(tree)).toBe(true);
    const head = git(tree, "rev-parse", "HEAD");
    expect(await again(5)).toContain("Removed the run's own copy");
    expect(fs.existsSync(tree)).toBe(false);
    expect(git(repo, "rev-parse", BRANCH)).toBe(head);
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith(`ct-1: Removed the run's own copy ${tree} at ${head}`);
    expect(await due(1000)).toEqual([]);
  });

  test("a copy whose run ended before notes were written is never tried, though its marker is there", async () => {
    const before = seen();
    expect(await due(1000)).toEqual([]);
    const started: string[] = [];
    await tryDueCopies(() => {}, async (run) => (started.push(run), run));
    expect(started).toEqual([]);
    expect(await again(5)).toBe("run-1: nothing noted");
    expect(seen()).toEqual(before);
  });

  // A release puts `--` before the words it starts itself with (selfExec.ts). Read as plain words behind it, the option
  // was lost and an ordinary runner started for the run (Dec 31, ct-122920). Bun keeps the first `--` for itself.
  const asReleased = (...words: string[]) => {
    fs.writeFileSync(path.join(root, "home/.codecast/config.json"), JSON.stringify({ auth_token: "none", convex_url: "http://127.0.0.1:9" }));
    const r = spawnSync(process.execPath, [path.join(import.meta.dir, "../main.ts"), "--", "--", "workflow", "run-daemon", "run-9", ...words], { encoding: "utf-8", cwd: root, env: { ...process.env, CODECAST_NO_AUTO_UPDATE: "1" }, timeout: 50_000 });
    return { status: r.status, out: r.stdout.trim(), err: r.stderr };
  };

  test("the daemon's command for a try reaches the try as a release starts it, and an unknown word starts no runner", () => {
    expect(asReleased("--own-copy")).toMatchObject({ status: 0, out: "run-9: nothing noted" });
    const stray = asReleased("own-copy");
    expect(stray.status).toBe(1);
    expect(stray.err).toContain("too many arguments");
  });

  test("a try that dies at once waits its hour like any other, and trying still ends some day", async () => {
    await ends(hidden);
    const log: string[] = [];
    const tick = (hours: number) => tryDueCopies((line) => void log.push(line), async (run) => `${run}: died`, Date.now() + hours * HOUR);
    await tick(1.1);
    await tick(1.2);
    expect(log).toEqual(["[COPY] run-1: died"]);
    expect(await due(2.2)).toEqual(["run-1"]);
    await tick(16 * 24 + 1);
    expect(log.at(-1)).toBe("[COPY] run-1: no try could settle it in 16 days, so its copy stays");
    expect(fs.existsSync(note())).toBe(false);
    expect(fs.existsSync(tree)).toBe(true);
  });

  test("a copy that stayed because git gave no answer at the run's end is tried again", async () => {
    const ssh = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = "false";
    expect((await ends(clear))[0]).toMatch(/git failed.* It is tried again later, for 7 days\.$/);
    process.env.GIT_SSH_COMMAND = ssh;
    expect(await due(1.1)).toEqual(["run-1"]);
    expect(await again(1.1)).toContain("Removed the run's own copy");
  });

  test("a run that failed leaves no note, nor does a copy something else keeps", async () => {
    await ends(hidden, false);
    write(tree, "note.txt");
    await ends(clear);
    expect(await due(1000)).toEqual([]);
  });

  for (const [what, act, why] of [
    ["an ignored file nobody can rebuild", () => write(tree, "recordings/a.webm"), "the first is recordings/a.webm"],
    ["a file that is not committed", () => write(tree, "note.txt"), "it holds files that are not committed"],
    ["a commit GitHub lacks", () => git(tree, "commit", "-q", "--allow-empty", "-m", "own"), "is not on GitHub"],
    ["a session that worked in it", () => write(repo, `.codecast/workspaces/${NAME}/state.json`, JSON.stringify({ sessions: ["s1"] })), "a session worked in it"],
    ["a hold on the copy", () => holds({ host: "records are kept", paths: [{ path: tree, reason: "look at it" }] }), "look at it"],
    ["a hold on the folder above it", () => holds({ host: "records are kept", paths: [{ path: path.dirname(tree), reason: "all of them" }] }), "all of them"],
  ] as Array<[string, () => void, string]>) {
    test(`every check is made again: ${what} since then keeps it, and trying ends with one line`, async () => {
      await ends(hidden);
      act();
      const before = seen();
      await again(5);
      expect(seen()).toEqual(before);
      expect(said).toEqual([expect.stringMatching(new RegExp(`^ct-1: The run's own copy ${tree} stays and is not tried again: .*${why}`))]);
      expect(await due(1000)).toEqual([]);
    });
  }

  test("another run that took the folder up since and waits at a decision keeps it until it is over", async () => {
    await ends(hidden);
    worksThere("run-2");
    live = new Set(["run-2"]);
    expect(await again(1.1)).toContain("run run-2 works in it");
    live = null;
    expect(await again(3)).toContain("could not be listed");
    live = new Set(["run-3"]);
    write(repo, `.git/cast-line/${NAME}/runs/run-3.json`, "{");
    expect(await again(5)).toContain("could not be read");
    live = new Set();
    expect(fs.existsSync(tree)).toBe(true);
    expect(said).toEqual([]);
    expect(await again(8)).toContain("Removed the run's own copy");
  });

  test("a run of the same work that has yet to start keeps it", async () => {
    await ends(hidden);
    others = [{ _id: "run-2", status: "pending", created_at: 200 }];
    expect(await again(1.1)).toContain("run run-2 of the same work is pending");
    expect(fs.existsSync(tree)).toBe(true);
  });

  test("a run that takes the folder up while it is looked at keeps it", async () => {
    await ends(hidden);
    const starts = () => {
      worksThere("run-2");
      write(path.join(root, "home/.codecast"), "workflow-runs/run-2.pid", JSON.stringify({ pid: process.ppid, at: Date.now() }));
    };
    expect(await again(1.1, { ...clear, nothingOpen: starts })).toContain("run run-2 took it up meanwhile");
    expect(fs.existsSync(tree)).toBe(true);
    expect(JSON.parse(fs.readFileSync(note(), "utf-8")).began).toBeUndefined();
  });

  test("a machine reserved for records since then keeps it", async () => {
    await ends(hidden);
    await again(5, { ...clear, reservedFor: () => "records, until lifted" });
    expect(fs.existsSync(tree)).toBe(true);
    expect(said[0]).toContain("this machine is reserved");
  });

  test("trying ends after a week", async () => {
    await ends(hidden);
    await again(6 * 24, hidden);
    expect(said).toEqual([]);
    await again(7 * 24 + 1, hidden);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("stays and is not tried again: process");
    expect(await due(1000)).toEqual([]);
    expect(fs.existsSync(tree)).toBe(true);
  });

  test("what cannot be told now is asked again: GitHub, the server, another operation on the workspace", async () => {
    await ends(hidden);
    const ssh = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = "false";
    expect(await again(2)).toContain("git failed");
    process.env.GIT_SSH_COMMAND = ssh;
    status = null;
    expect(await again(9)).toContain("did not say");
    status = "completed";
    const { withWorkspaceOperation } = await import("../workspace/portReservations");
    await withWorkspaceOperation(repo, NAME, async () => { expect(await again(16)).toContain("operation in progress"); });
    expect(fs.existsSync(tree)).toBe(true);
    expect(said).toEqual([]);
    expect(await again(23)).toContain("Removed");
  });

  test("a run that was taken up again keeps its copy, and one a runner holds is not touched", async () => {
    await ends(hidden);
    status = "running";
    expect(await again(5)).toContain("the run is running");
    status = "completed";
    const runner = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      write(path.join(root, "home/.codecast"), "workflow-runs/run-1.pid", JSON.stringify({ pid: runner.pid, at: Date.now() }));
      expect(await again(12)).toBe(`run-1: pid ${runner.pid} holds the run`);
    } finally { runner.kill("SIGKILL"); }
    expect(fs.existsSync(tree)).toBe(true);
  });

  test("while it is tried the run is held, so no runner takes it up", async () => {
    await ends(hidden);
    let holder: number | null = null;
    await again(5, { ...clear, reservedFor: () => { holder = liveRunnerPid("run-1"); return null; } });
    expect(holder).toBe(process.pid as never);
    expect(liveRunnerPid("run-1")).toBeNull();
  });

  const stops = () => quiet(() => releaseEndedRunTree(repo, context(), { over: false, stopped: true, about: { taskId: "ct-1" }, checks: clear }));

  test("a run that stopped keeps its copy until the server completes it, and then every check decides", async () => {
    await stops();
    status = "failed";
    expect(await again(2)).toContain("the run is failed, and its copy waits");
    expect(await again(6 * 24)).toContain("the run is failed");
    expect(fs.existsSync(tree)).toBe(true);
    expect(said).toEqual([]);
    status = "completed";
    stations = [{ node_id: "land__ship", outcome: "success" }, { node_id: "direct_deploy__wait", outcome: "success" }];
    // Its week begins only now, though it stopped nine days ago.
    expect(await again(9 * 24, hidden)).toContain("cannot be read");
    expect(said).toEqual([]);
    expect(await again(9 * 24 + 5)).toContain("Removed the run's own copy");
    expect(fs.existsSync(tree)).toBe(false);
    expect(said).toEqual([expect.stringContaining("Removed the run's own copy")]);
  });

  const landed = { _id: "run-2", status: "completed", created_at: 200, merge: { sha: "a".repeat(40) }, node_statuses: [{ node_id: "land__ship", outcome: "success" }] };

  test("a failed run's copy goes once a newer run landed the same work, and a later try asks that again", async () => {
    await stops();
    status = "failed";
    others = [{ ...landed, status: "running", merge: undefined }];
    expect(await again(2)).toContain("the run is failed, and its copy waits");
    others = [landed];
    expect(await again(9, hidden)).toContain("cannot be read");
    // The work was taken up again meanwhile, perhaps in this very folder.
    others = [landed, { _id: "run-3", status: "running", created_at: 300 }];
    expect(await again(16)).toContain("the run is failed");
    expect(fs.existsSync(tree)).toBe(true);
    others = [landed];
    const head = git(tree, "rev-parse", "HEAD");
    expect(await again(30)).toContain("Removed the run's own copy");
    expect(fs.existsSync(tree)).toBe(false);
    expect(git(repo, "rev-parse", BRANCH)).toBe(head);
    expect(said).toEqual([expect.stringContaining("Removed the run's own copy")]);
    expect(asked.every((b) => b.task_id === "ct-1")).toBe(true);
  });

  test("a newer run that landed does not take a failed run's copy with work in it", async () => {
    await stops();
    status = "failed";
    others = [landed];
    write(tree, "note.txt");
    await again(2);
    expect(fs.readFileSync(path.join(tree, "note.txt"), "utf-8")).toBe("x");
    expect(said).toEqual([expect.stringContaining("not tried again: it holds files that are not committed")]);
  });

  for (const [what, list] of [
    ["ran before it", [{ ...landed, created_at: 50 }]],
    ["ended without landing anything", [{ ...landed, merge: undefined }]],
    ["had its landing fail", [{ ...landed, node_statuses: [{ node_id: "ship", outcome: "failure" }] }]],
    ["landed before yet another one that failed", [landed, { _id: "run-3", status: "failed", created_at: 300 }]],
    ["landed while another still waits at a gate", [landed, { _id: "run-0", status: "paused", created_at: 20 }]],
    ["cannot be told, as the server did not answer", null],
  ] as Array<[string, typeof others]>) {
    test(`a failed run keeps its copy when the other run ${what}`, async () => {
      await stops();
      status = "failed";
      others = list;
      const before = seen();
      expect(await again(5)).toContain("its copy waits");
      expect(seen()).toEqual(before);
      expect(said).toEqual([]);
    });
  }

  test("a run the server completed keeps a copy with work in it, and says so once", async () => {
    await stops();
    write(tree, "note.txt");
    await again(2);
    expect(fs.readFileSync(path.join(tree, "note.txt"), "utf-8")).toBe("x");
    expect(said).toEqual([expect.stringContaining("not tried again: it holds files that are not committed")]);
  });

  test("a run that stays failed or was cancelled, or whose landing failed, keeps its copy without a word", async () => {
    for (const [as, at] of [["failed", []], ["cancelled", []], ["completed", [{ node_id: "ship", outcome: "failure" }]], ["completed", [{ node_id: "merge", outcome: "failure" }]]] as Array<[string, typeof stations]>) {
      const before = seen();
      await stops();
      [status, stations] = [as, at];
      await again(14 * 24);
      expect(await due(1000)).toEqual(["run-1"]);
      expect(await again(16 * 24)).toContain("never completed");
      expect(seen()).toEqual(before);
      expect(await due(1000)).toEqual([]);
    }
    expect(said).toEqual([]);
  });

  test("a copy the run made anew is not the one that was noted", async () => {
    await ends(hidden);
    markRunCopy(repo, "run-1", { tree, made: { ...madeTree(tree), at: "2026-01-02T03:04:05.678Z" } });
    expect(await again(5)).toContain("made again since");
    expect(fs.existsSync(tree)).toBe(true);
    expect(await due(1000)).toEqual([]);
  });

  test("a try that was cut short is met again: before the removal, in the middle of it, and after it", async () => {
    const cut = () => { throw new Error("killed"); };
    // Killed while its files are judged: the note was there first.
    await quiet(() => releaseEndedRunTree(repo, context(), { over: true, about: { taskId: "ct-1" }, checks: { ...clear, reservedFor: () => { expect(fs.existsSync(note())).toBe(true); return null; }, begins: cut } }));
    const left = { run: "run-1", tree, repo: path.join(repo, ".git"), ...madeTree(tree), at: JSON.parse(fs.readFileSync(runCopyRecord(repo, "run-1"), "utf-8")).at, about: { taskId: "ct-1" }, since: Date.now(), next: 0 };
    fs.mkdirSync(path.dirname(note()), { recursive: true });
    // Half of it is gone: that is no copy to judge, and it stays with why.
    fs.writeFileSync(note(), JSON.stringify({ ...left, began: true }));
    fs.rmSync(path.join(tree, "a.txt"));
    await again(5);
    expect(fs.existsSync(tree)).toBe(true);
    expect(said).toEqual([expect.stringMatching(/not tried again: .*, and an earlier removal of it began and did not finish\.$/)]);
    // All of it is gone, and only the line was missing.
    said = [];
    fs.writeFileSync(note(), JSON.stringify({ ...left, began: true }));
    git(repo, "worktree", "remove", "--force", tree);
    await again(5);
    expect(said).toEqual([expect.stringMatching(/is gone: its removal was cut short/)]);
  });

  test("a line the server did not take is said later, and the copy is not judged again", async () => {
    await ends(hidden);
    deaf = true;
    expect(await again(5)).toContain("not said yet");
    expect(fs.existsSync(tree)).toBe(false);
    deaf = false;
    await again(12);
    expect(said).toEqual([expect.stringContaining("Removed the run's own copy")]);
    expect(await due(1000)).toEqual([]);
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
