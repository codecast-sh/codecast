import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { snapshotProcessTableAsync, type ProcRow } from "./processTable.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import {
  IDLE_MS,
  MAX_AGE_MS,
  MAX_LIVE_DAEMONS,
  claudeIdleSince,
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

const plan = (procs: ProcRow[], dirs: Record<number, string>, exists = true, idleSince: (pid: number) => number | null = () => null) =>
  planShadowReap(procs, new Map(Object.entries(dirs).map(([k, v]) => [Number(k), v])), { now: NOW, uid: 501, dirExists: () => exists, idleSince });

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

  test("stops a young one whose session has been idle past the limit, and keeps it while the session works", () => {
    const idleFor = (ms: number) => (pid: number) => (pid === 100 ? NOW - ms : null);
    const age = IDLE_MS * 2;
    expect(plan(session(age), { 102: SHADOW }, true, idleFor(IDLE_MS + 60_000))[0].reason).toBe("idle");
    expect(plan(session(age), { 102: SHADOW }, true, idleFor(IDLE_MS - 60_000))[0].reason).toBeNull();
    expect(plan(session(age), { 102: SHADOW })[0].reason).toBeNull();
  });

  test("a daemon started since its session went idle gets the whole idle limit itself", () => {
    expect(plan(session(IDLE_MS - 60_000), { 102: SHADOW }, true, () => NOW - 5 * IDLE_MS)[0].reason).toBeNull();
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

  /** `n` live sessions, oldest daemon first, a minute apart, the youngest past IDLE_MS. */
  function fleet(n: number) {
    const procs: ProcRow[] = [row(1, 0, "/sbin/launchd", 1e9, 0)];
    const dirs: Record<number, string> = {};
    const claudes: number[] = [];
    for (let i = 0; i < n; i++) {
      const claude = 1000 + i * 3;
      const age = IDLE_MS + (n - i) * 60_000;
      procs.push(row(claude, 50, "/Users/a/.codecast/bin/claude --resume x", age));
      procs.push(row(claude + 1, claude, WRAPPER, age));
      procs.push(row(claude + 2, claude + 1, DAEMON, age));
      dirs[claude + 2] = `${SHADOW}-${i}`;
      claudes.push(claude);
    }
    return { procs, dirs, claudes };
  }
  const stopped = (planned: ReturnType<typeof plan>, reason: string) => planned.filter((d) => d.reason === reason).map((d) => d.row.pid);

  test("stops the oldest working daemons past the cap", () => {
    expect(MAX_LIVE_DAEMONS).toBe(32);
    const { procs, dirs, claudes } = fleet(MAX_LIVE_DAEMONS + 2);
    const planned = plan(procs, dirs);
    expect(stopped(planned, "crowded")).toEqual([claudes[0] + 2, claudes[1] + 2]);
    expect(planned.filter((d) => d.reason === null)).toHaveLength(MAX_LIVE_DAEMONS);
  });

  test("idle ones stop first and do not count toward the cap, even when they are the youngest", () => {
    const withIdle = (n: number) => {
      const { procs, dirs, claudes } = fleet(n);
      const idle = new Set(claudes.slice(-3));
      const planned = plan(procs, dirs, true, (pid) => (idle.has(pid) ? NOW - IDLE_MS - 30_000 : null));
      expect(stopped(planned, "idle")).toEqual([...idle].map((pid) => pid + 2));
      expect(planned.filter((d) => d.reason === null)).toHaveLength(MAX_LIVE_DAEMONS);
      return stopped(planned, "crowded").map((pid) => claudes.indexOf(pid - 2));
    };
    expect(withIdle(MAX_LIVE_DAEMONS + 3)).toEqual([]);
    expect(withIdle(MAX_LIVE_DAEMONS + 4)).toEqual([0]);
  });

  test("past the cap, a session idle for less than the limit loses its daemon before an older one of a working session", () => {
    const { procs, dirs, claudes } = fleet(MAX_LIVE_DAEMONS + 3);
    const idle = claudes.slice(-2);
    const planned = plan(procs, dirs, true, (pid) => (idle.includes(pid) ? NOW - 30_000 : null));
    expect(stopped(planned, "idle")).toEqual([]);
    expect(stopped(planned, "crowded")).toEqual([claudes[0], ...idle].map((pid) => pid + 2));
  });

  test("past the cap, a daemon started since its session went idle counts as working", () => {
    const { procs, dirs, claudes } = fleet(MAX_LIVE_DAEMONS + 1);
    const last = claudes[claudes.length - 1];
    const restarted = procs.map((p) => (p.pid > last ? { ...p, startedAt: started(IDLE_MS / 2) } : p));
    const planned = plan(restarted, dirs, true, (pid) => (pid === last ? NOW - 5 * IDLE_MS : null));
    expect(stopped(planned, "idle")).toEqual([]);
    expect(stopped(planned, "crowded")).toEqual([claudes[0] + 2]);
  });
});

// Real processes, shaped like the daemon: bun, started with argv0 `<dir>/git`
// and Claude Code's own arguments (alternateRefsCommand included), so ps shows
// the real command line while GIT_DIR sits only in the environment. Never one of
// macOS's own programs (/usr/bin/perl): ps -E does not show their environment.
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
    const child = spawn(process.execPath, [path.join(bin, "sleep.js"), ...CLAUDE_DAEMON_ARGS], {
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
    fs.writeFileSync(path.join(bin, "sleep.js"), "setTimeout(() => {}, 600_000);\n");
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
      idleSince: () => null,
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

describe("claudeIdleSince", () => {
  test("reads the latest status Claude Code wrote for the process; working, unsaid or unreadable is not idle", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-idle-"));
    try {
      const dirs = ["a", "b"].map((d) => path.join(root, d));
      const write = (dir: string, pid: number, text: string) => {
        fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
        fs.writeFileSync(path.join(dir, "sessions", `${pid}.json`), text);
      };
      write(dirs[0], 1, JSON.stringify({ status: "idle", statusUpdatedAt: 500 }));
      write(dirs[0], 2, JSON.stringify({ status: "busy", statusUpdatedAt: 500 }));
      write(dirs[0], 3, JSON.stringify({ sessionId: "s" }));
      write(dirs[0], 4, "{");
      write(dirs[0], 5, JSON.stringify({ status: "idle", statusUpdatedAt: 500 }));
      write(dirs[1], 5, JSON.stringify({ status: "busy", statusUpdatedAt: 900 }));
      expect([1, 2, 3, 4, 5, 6].map((pid) => claudeIdleSince(pid, dirs))).toEqual([500, null, null, null, null, null]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("shadowReapTick", () => {
  const io = (readTable: () => Promise<ProcRow[]>) => ({
    readTable,
    readGitDirs: async () => new Map<number, string>(),
    dirExists: () => true,
    idleSince: () => null,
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
