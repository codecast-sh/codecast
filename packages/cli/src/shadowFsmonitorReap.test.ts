import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { snapshotProcessTableAsync, type ProcRow } from "./processTable.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import {
  MAX_AGE_MS,
  MAX_LIVE_DAEMONS,
  gitDirFromEnviron,
  gitDirFromPsEnv,
  isFsmonitorDaemonCommand,
  planShadowReap,
  readGitDirs,
  reapShadowFsmonitorDaemons,
  shadowReapTick,
} from "./shadowFsmonitorReap.js";

const SHADOW = "/private/tmp/claude-501/bash-edit-diff/3f9c2a";
const DAEMON = "/usr/bin/git fsmonitor--daemon run";
const WRAPPER = `/bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh ${DAEMON}`;
// A real shadow daemon's command line, from claude 2.1.352 on a Mac (ps -ww -o command=).
// Its `--git-dir="$1"` sits inside the alternateRefsCommand value; GIT_DIR is only in the env.
const REAL_DAEMON = `/Applications/Xcode.app/Contents/Developer/usr/bin/git -c protocol.ext.allow=never -c core.alternateRefsCommand=f() { git --git-dir="$1" for-each-ref --format='%(objectname)'; }; f -c submodule.recurse=false -c log.showSignature=false -c format.pretty=medium -c mailmap.blob= -c gc.auto=0 -c maintenance.auto=false -c diff.autoRefreshIndex=false -c hook.applypatch-msg.enabled=false -c hook.pre-commit.enabled=false -c hook.post-index-change.enabled=false --literal-pathspecs -c core.hooksPath=/dev/null -c core.fsmonitor= -c core.askPass= -c core.quotePath=false -c core.safecrlf=false fsmonitor--daemon run`;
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
    expect(gitDirFromPsEnv(`${DAEMON} TERM=xterm GIT_DIR=${SHADOW} GIT_WORK_TREE=/Users/a/src/codecast`)).toBe(SHADOW);
    expect(gitDirFromPsEnv(`${DAEMON} MY_GIT_DIR=${SHADOW}`)).toBeNull();
    expect(gitDirFromEnviron(`HOME=/h\0GIT_DIR=${SHADOW}\0X=1\0`)).toBe(SHADOW);
  });

  test("Claude Code's real daemon command line: recognised, and its GIT_DIR read from the env, not the -c value", () => {
    expect(isFsmonitorDaemonCommand(REAL_DAEMON)).toBe(true);
    expect(gitDirFromPsEnv(`${REAL_DAEMON} TMPDIR=/var/folders/x GIT_DIR=${SHADOW} GIT_WORK_TREE=/Users/a/src/app`)).toBe(SHADOW);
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

  test("stops the oldest young daemons once more than the cap are alive", () => {
    expect(MAX_LIVE_DAEMONS).toBe(32);
    const procs: ProcRow[] = [row(1, 0, "/sbin/launchd", 1e9, 0)];
    const dirs: Record<number, string> = {};
    const n = 4;
    for (let i = 0; i < n; i++) {
      const claude = 1000 + i * 3;
      const age = (n - i) * 60_000;
      procs.push(row(claude, 50, "/Users/a/.codecast/bin/claude --resume x", age));
      procs.push(row(claude + 1, claude, WRAPPER, age));
      procs.push(row(claude + 2, claude + 1, DAEMON, age));
      dirs[claude + 2] = `${SHADOW}-${i}`;
    }
    const planned = planShadowReap(
      procs,
      new Map(Object.entries(dirs).map(([k, v]) => [Number(k), v])),
      { now: NOW, uid: 501, dirExists: () => true, maxLive: 2 },
    );
    expect(planned.filter((d) => d.reason === "crowded").map((d) => d.row.pid)).toEqual([1002, 1005]);
    expect(planned.filter((d) => d.reason === null).map((d) => d.row.pid)).toEqual([1008, 1011]);
  });
});

// Real processes, shaped like the daemon: perl, started with argv0 `<dir>/git`
// and Claude Code's own arguments (alternateRefsCommand included), so ps shows
// the real command line while GIT_DIR sits only in the environment.
const CLAUDE_DAEMON_ARGS = [
  "-c", "protocol.ext.allow=never",
  "-c", `core.alternateRefsCommand=f() { git --git-dir="$1" for-each-ref --format='%(objectname)'; }; f`,
  "--literal-pathspecs", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=",
  "fsmonitor--daemon", "run",
];
describe("one pass against real processes", () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) try { c.kill("SIGKILL"); } catch {}
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function fakeDaemon(bin: string, gitDir: string): ChildProcess {
    const child = spawn(Bun.which("perl")!, [path.join(bin, "sleep.pl"), ...CLAUDE_DAEMON_ARGS], {
      argv0: path.join(bin, "git"),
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
    fs.writeFileSync(path.join(bin, "sleep.pl"), "sleep 600;\n");
    const doomed = fakeDaemon(bin, shadow);
    const kept = fakeDaemon(bin, other);
    const ours = new Set([doomed.pid!, kept.pid!]);
    const table = async () => (await snapshotProcessTableAsync()).filter((p) => ours.has(p.pid) || p.pid === process.pid || p.pid === 1);
    await pollUntil(async () => (await table()).filter((p) => isFsmonitorDaemonCommand(p.command)).length === 2, "fake daemons show in the process table");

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

describe("shadowReapTick", () => {
  const io = (readTable: () => Promise<ProcRow[]>) => ({
    readTable,
    readGitDirs: async () => new Map<number, string>(),
    dirExists: () => true,
    kill: async () => {},
    now: () => NOW,
    uid: 501,
  });

  test("a tick due while the last pass still runs is skipped, not doubled", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const tick = shadowReapTick(() => {}, io(async () => { reads++; await gate; return []; }));
    const first = tick();
    await tick();
    expect(reads).toBe(1);
    release();
    await first;
    await tick();
    expect(reads).toBe(2);
  });

  test("a stopped daemon is logged mirrored", async () => {
    const lines: [string, boolean][] = [];
    const tick = shadowReapTick((l, mirror) => lines.push([l, mirror]), {
      ...io(async () => session(MAX_AGE_MS + 60_000)),
      readGitDirs: async () => new Map([[102, SHADOW]]),
    });
    await tick();
    expect(lines).toEqual([[expect.stringContaining("stopped fsmonitor 102 (old"), true]]);
  });

  test("a failed pass is logged unmirrored and the next one still runs", async () => {
    const lines: [string, boolean][] = [];
    let calls = 0;
    const tick = shadowReapTick((l, mirror) => lines.push([l, mirror]), io(async () => { if (calls++ === 0) throw new Error("ps timed out"); return []; }));
    await tick();
    await tick();
    // A failure stays in reaper.log (mirror false), like the daemon's other reapers.
    expect(lines).toEqual([["shadow fsmonitor reap failed: ps timed out", false]]);
    expect(calls).toBe(2);
  });
});
