import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { snapshotProcessTableAsync, type ProcRow } from "./processTable.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import {
  MAX_AGE_MS,
  gitDirFromArgs,
  gitDirFromEnviron,
  gitDirFromPsEnv,
  isFsmonitorDaemonCommand,
  planShadowReap,
  readGitDirs,
  reapShadowFsmonitorDaemons,
} from "./shadowFsmonitorReap.js";

const SHADOW = "/private/tmp/claude-501/bash-edit-diff/3f9c2a";
const DAEMON = "/usr/bin/git fsmonitor--daemon run";
const WRAPPER = `/bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh ${DAEMON}`;
const NOW = Date.parse("Fri Dec 18 12:00:00 2026");
const started = (msAgo: number) => new Date(NOW - msAgo).toString().slice(0, 24).replace(/\s+/g, " ");

function row(pid: number, ppid: number, command: string, startedAgoMs = 60_000, uid = 501): ProcRow {
  return { pid, ppid, uid, pgid: pid, startedAt: started(startedAgoMs), capturedAtMs: NOW, command };
}

/** A live session: claude (100) -> wrapper (101) -> daemon (102). */
function session(daemonAgeMs = 60_000): ProcRow[] {
  return [
    row(1, 0, "/sbin/launchd", 1e9, 0),
    row(100, 50, "/Users/a/.codecast/bin/claude --resume x"),
    row(101, 100, WRAPPER, daemonAgeMs),
    row(102, 101, DAEMON, daemonAgeMs),
  ];
}

const plan = (procs: ProcRow[], dirs: Record<number, string>, exists = true) =>
  planShadowReap(procs, new Map(Object.entries(dirs).map(([k, v]) => [Number(k), v])), { now: NOW, uid: 501, dirExists: () => exists });

describe("recognising the daemon", () => {
  test("matches only `git ... fsmonitor--daemon run`", () => {
    expect(isFsmonitorDaemonCommand(DAEMON)).toBe(true);
    expect(isFsmonitorDaemonCommand("git fsmonitor--daemon run")).toBe(true);
    expect(isFsmonitorDaemonCommand("/opt/homebrew/bin/git --git-dir=/x/bash-edit-diff/1 fsmonitor--daemon run")).toBe(true);
    expect(isFsmonitorDaemonCommand(WRAPPER)).toBe(false);
    expect(isFsmonitorDaemonCommand("git fsmonitor--daemon stop")).toBe(false);
    expect(isFsmonitorDaemonCommand("grep fsmonitor--daemon run")).toBe(false);
  });

  test("reads the git directory from argv, ps -E and /proc environ", () => {
    expect(gitDirFromArgs(`git --git-dir=${SHADOW} fsmonitor--daemon run`)).toBe(SHADOW);
    expect(gitDirFromArgs(`git --git-dir ${SHADOW} fsmonitor--daemon run`)).toBe(SHADOW);
    expect(gitDirFromArgs(DAEMON)).toBeNull();
    expect(gitDirFromPsEnv(`${DAEMON} TERM=xterm GIT_DIR=${SHADOW} GIT_WORK_TREE=/Users/a/src/codecast`)).toBe(SHADOW);
    expect(gitDirFromPsEnv(`${DAEMON} MY_GIT_DIR=${SHADOW}`)).toBeNull();
    expect(gitDirFromEnviron(`HOME=/h\0GIT_DIR=${SHADOW}\0X=1\0`)).toBe(SHADOW);
  });
});

describe("planShadowReap", () => {
  test("keeps a young daemon of a live session", () => {
    expect(plan(session(), { 102: SHADOW })).toEqual([expect.objectContaining({ gitDir: SHADOW, reason: null })]);
  });

  test("stops one past the age limit even while its session lives", () => {
    expect(plan(session(MAX_AGE_MS + 60_000), { 102: SHADOW })[0].reason).toBe("old");
  });

  test("stops one whose shadow directory is gone", () => {
    expect(plan(session(), { 102: SHADOW }, false)[0].reason).toBe("gone");
  });

  test("stops one whose claude is gone", () => {
    const procs = session().filter((p) => p.pid !== 100 && p.pid !== 101).map((p) => (p.pid === 102 ? { ...p, ppid: 1 } : p));
    expect(plan(procs, { 102: SHADOW })[0].reason).toBe("orphaned");
  });

  test("never judges a daemon for another repository, however old or orphaned", () => {
    const procs = [row(1, 0, "/sbin/launchd", 1e9, 0), row(200, 1, DAEMON, 10 * MAX_AGE_MS)];
    expect(plan(procs, { 200: "/Users/a/src/codecast/.git" }, false)).toEqual([]);
  });

  test("never judges a daemon whose git directory could not be read", () => {
    expect(plan([row(200, 1, DAEMON, 10 * MAX_AGE_MS)], {}, false)).toEqual([]);
  });

  test("never judges another user's daemon", () => {
    const procs = [row(200, 1, DAEMON, 10 * MAX_AGE_MS, 502)];
    expect(plan(procs, { 200: SHADOW }, false)).toEqual([]);
  });
});

// Real processes, shaped like the daemon: a symlink named `git` runs perl on a
// script file named `fsmonitor--daemon`, so ps shows `<dir>/git
// fsmonitor--daemon run` with GIT_DIR in its environment. (Rewriting perl's $0
// instead would overwrite the environment block it reads from.)
describe("one pass against real processes", () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) try { c.kill("SIGKILL"); } catch {}
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function fakeDaemon(bin: string, gitDir: string): ChildProcess {
    const child = spawn(path.join(bin, "git"), ["fsmonitor--daemon", "run"], {
      cwd: bin,
      env: { ...process.env, GIT_DIR: gitDir },
      stdio: "ignore",
    });
    children.push(child);
    return child;
  }

  test("stops the shadow daemon whose claude is gone and leaves another repository's daemon running", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-fsmonitor-"));
    dirs.push(root);
    const shadow = path.join(root, "bash-edit-diff", "abc");
    const other = path.join(root, "repo", ".git");
    fs.mkdirSync(shadow, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(Bun.which("perl")!, path.join(bin, "git"));
    fs.writeFileSync(path.join(bin, "fsmonitor--daemon"), "sleep 600;\n");
    const doomed = fakeDaemon(bin, shadow);
    const kept = fakeDaemon(bin, other);
    const ours = new Set([doomed.pid!, kept.pid!]);
    const table = async () => (await snapshotProcessTableAsync()).filter((p) => ours.has(p.pid) || p.pid === process.pid || p.pid === 1);
    await pollUntil(async () => (await table()).filter((p) => isFsmonitorDaemonCommand(p.command)).length === 2, "fake daemons rename themselves");

    const dirsRead = await readGitDirs((await table()).filter((p) => ours.has(p.pid)));
    expect(dirsRead.get(doomed.pid!)).toBe(shadow);
    expect(dirsRead.get(kept.pid!)).toBe(other);

    const lines = await reapShadowFsmonitorDaemons({
      readTable: table,
      readGitDirs: (rows) => readGitDirs(rows),
      dirExists: (d) => fs.existsSync(d),
      kill: (await import("./processTable.js")).killProcessTree,
      now: () => Date.now(),
      uid: process.getuid?.(),
    });

    expect(lines).toEqual([expect.stringContaining(`stopped fsmonitor ${doomed.pid} (orphaned`)]);
    await pollUntil(() => doomed.exitCode !== null || doomed.signalCode !== null, "shadow daemon exits");
    expect(kept.exitCode).toBeNull();
    expect(kept.signalCode).toBeNull();
  });
});
