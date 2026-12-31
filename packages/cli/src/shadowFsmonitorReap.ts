/**
 * Stop the git fsmonitor daemons Claude Code leaves on its bash-edit-diff
 * shadow repositories (ct-113925).
 *
 * To diff what a Bash command changed, Claude Code keeps a private git
 * directory per checkout under its temp folder
 * (`/private/tmp/claude-<uid>/bash-edit-diff/<id>`, the real checkout as work
 * tree) and runs `git fsmonitor--daemon run` on it. It builds that git's
 * environment itself (its own GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS) and
 * starts the daemon explicitly, so no core.fsmonitor setting a launcher passes
 * stops it (measured on a Mac, claude 2.1.352). The daemon ends with its
 * claude, but nothing stops it while the session lives, and sessions live for
 * days. On a big checkout the daemon grows for as long as
 * it runs: on 2026-12-18 they held about 42 GB on one Mac and 17.7 GB on
 * another (2 to 9 GB each, up to 35 hours old), which starved sessions,
 * typechecks and a CLI deploy.
 *
 * The daemon runs a pass every five minutes on its own timer
 * (SHADOW_REAP_INTERVAL_MS) and stops a daemon whose git
 * directory is a bash-edit-diff shadow when:
 *   gone:     the shadow directory no longer exists;
 *   orphaned: no Claude Code process is among its ancestors;
 *   idle:     its session has done nothing for longer than IDLE_MS;
 *   old:      it has run longer than MAX_AGE_MS;
 *   crowded:  more than MAX_LIVE_DAEMONS are left after the rules above, and
 *             this one is among the first to go: those of idle sessions, then
 *             the oldest.
 * A daemon of a live session is safe to stop: Claude's next Bash diff
 * still comes out right without it, and it starts a fresh, small one in a new
 * shadow directory shortly after (measured on the same Mac). A few hundred
 * young ones, each small, still starved the machine: on 2026-12-27 about 225
 * of them drove the load average near 500 and the daemon could not finish
 * typing into Grok, so messages sat on "Queued" until the extras were stopped.
 * A daemon for any other repository is never touched, and one whose git
 * directory cannot be read is left alone.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { claudeConfigDirs } from "./claudeConfigDirs.js";
import { execFileAsync } from "./proc.js";
import { isClaudeCommand, killProcessTree, snapshotProcessTableAsync, type ProcRow } from "./processTable.js";

/** The outer limit, for a session that keeps working: its daemon grows with time. */
export const MAX_AGE_MS = 60 * 60_000;

/** Every file change in a checkout wakes each daemon on it, and an idle session
 *  needs none until its next Bash command: on 2026-12-28 one Mac ran 133, of
 *  them 78 on one checkout. Working sessions on one checkout each keep their
 *  own, up to MAX_LIVE_DAEMONS on the machine: stopping one makes its Claude
 *  start another and scan again. */
export const IDLE_MS = 10 * 60_000;

/** How many shadow daemons may stay once the gone, orphaned, idle and old ones
 *  are out. Past this, those of sessions idle for any time stop first, then the
 *  oldest: a working session starts another at its next Bash command and scans
 *  again. By age alone, 21 of 40 stops on one Mac hit a working session
 *  (2026-12-29). */
export const MAX_LIVE_DAEMONS = 32;

/** The shadow directories live under a folder of exactly this name. */
const SHADOW_SEGMENT = "/bash-edit-diff/";

/** `<git> [options] fsmonitor--daemon run`: the daemon itself, never the
 *  shell that wraps it or a `git fsmonitor--daemon stop|status`. */
const DAEMON_RE = /^(\S*\/)?git(\s+\S+)*\s+fsmonitor--daemon\s+run\s*$/;

export function isFsmonitorDaemonCommand(command: string): boolean {
  return DAEMON_RE.test(command.trim());
}

/** GIT_DIR out of a `ps -E` line, which prints the environment after the arguments. */
export function gitDirFromPsEnv(line: string): string | null {
  const m = /(?:^|\s)GIT_DIR=(\S+)/.exec(line);
  return m ? m[1] : null;
}

/** GIT_DIR out of /proc/<pid>/environ text (NUL separated). */
export function gitDirFromEnviron(environ: string): string | null {
  for (const entry of environ.split("\0")) if (entry.startsWith("GIT_DIR=")) return entry.slice("GIT_DIR=".length);
  return null;
}

export function isShadowGitDir(gitDir: string): boolean {
  return gitDir.includes(SHADOW_SEGMENT);
}

export type ShadowReapReason = "gone" | "orphaned" | "idle" | "old" | "crowded";

export interface ShadowDaemon {
  row: ProcRow;
  gitDir: string;
  reason: ShadowReapReason | null;
}

/** The nearest Claude Code process among `row`'s ancestors in this table. */
export function claudeAncestor(procs: ProcRow[], row: ProcRow): number | null {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const seen = new Set<number>();
  let cur = byPid.get(row.ppid);
  while (cur && cur.pid > 1 && !seen.has(cur.pid)) {
    if (isClaudeCommand(cur.command)) return cur.pid;
    seen.add(cur.pid);
    cur = byPid.get(cur.ppid);
  }
  return null;
}

/**
 * Since when the Claude process `pid` has been idle, from the file Claude Code
 * keeps for each live process (`<config dir>/sessions/<pid>.json`), or null
 * while it works or when the file does not say. A pid can have an old file in
 * another config dir, so the latest status counts.
 */
export function claudeIdleSince(pid: number, configDirs: string[] = claudeConfigDirs()): number | null {
  let latest = { at: 0, idle: false };
  for (const dir of configDirs) {
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(dir, "sessions", `${pid}.json`), "utf-8"));
      if (reg.statusUpdatedAt > latest.at) latest = { at: reg.statusUpdatedAt, idle: reg.status === "idle" };
    } catch {}
  }
  return latest.idle ? latest.at : null;
}

/**
 * The pure decision: for each of this user's fsmonitor daemons on a shadow
 * repository, why it should stop now, or null to keep it. `gitDirs` maps a pid
 * to the git directory read for it; a daemon without one is not judged.
 * At most MAX_LIVE_DAEMONS of the survivors stay; past that, those of idle
 * sessions and then the oldest are crowded.
 */
export function planShadowReap(
  procs: ProcRow[],
  gitDirs: Map<number, string>,
  facts: { now: number; uid?: number; dirExists: (dir: string) => boolean; idleSince: (claudePid: number) => number | null },
): ShadowDaemon[] {
  const out: ShadowDaemon[] = [];
  const resting = new Set<ShadowDaemon>();
  for (const row of procs) {
    if (!isFsmonitorDaemonCommand(row.command)) continue;
    if (facts.uid !== undefined && row.uid !== facts.uid) continue;
    const gitDir = gitDirs.get(row.pid);
    if (!gitDir || !isShadowGitDir(gitDir)) continue;
    const started = row.startedAt ? Date.parse(row.startedAt) : NaN;
    const claude = claudeAncestor(procs, row);
    const idleSince = claude === null ? null : facts.idleSince(claude);
    const reason: ShadowReapReason | null = !facts.dirExists(gitDir)
      ? "gone"
      : claude === null
        ? "orphaned"
        // A daemon started since then shows work the status does not (a background agent), so its own start counts too.
        : idleSince !== null && facts.now - Math.max(idleSince, started) > IDLE_MS
          ? "idle"
          : facts.now - started > MAX_AGE_MS
            ? "old"
            : null;
    const daemon: ShadowDaemon = { row, gitDir, reason };
    if (idleSince !== null && started <= idleSince) resting.add(daemon);
    out.push(daemon);
  }
  const kept = out.filter((d) => d.reason === null);
  if (kept.length > MAX_LIVE_DAEMONS) {
    const startedMs = (d: ShadowDaemon) => {
      const t = d.row.startedAt ? Date.parse(d.row.startedAt) : NaN;
      return Number.isFinite(t) ? t : 0;
    };
    const firstToGo = [...kept].sort((a, b) => Number(resting.has(b)) - Number(resting.has(a)) || startedMs(a) - startedMs(b));
    for (const d of firstToGo.slice(0, kept.length - MAX_LIVE_DAEMONS)) d.reason = "crowded";
  }
  return out;
}

/**
 * Read each daemon's GIT_DIR from its environment, the only place Claude Code
 * names the shadow directory. Never from argv: ps flattens it, and Claude's
 * own `-c core.alternateRefsCommand=f() { git --git-dir="$1" ...; }; f` value
 * holds a `--git-dir` that no parse of flattened text can tell from a real one.
 */
export async function readGitDirs(rows: ProcRow[], platform: NodeJS.Platform = process.platform): Promise<Map<number, string>> {
  const dirs = new Map<number, string>();
  const need = rows.map((r) => r.pid);
  if (need.length === 0) return dirs;
  if (platform === "linux") {
    for (const pid of need) {
      try {
        const dir = gitDirFromEnviron(fs.readFileSync(`/proc/${pid}/environ`, "utf-8"));
        if (dir) dirs.set(pid, dir);
      } catch {}
    }
    return dirs;
  }
  // macOS prints a process's environment after its arguments with -E, for
  // this user's own processes. One ps call covers every daemon.
  try {
    const { stdout } = await execFileAsync("ps", ["-Eww", "-o", "pid=,command=", "-p", need.join(",")], {
      encoding: "utf-8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LANG: "C", LC_ALL: "C" },
    });
    for (const line of String(stdout).split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const dir = gitDirFromPsEnv(m[2]);
      if (dir) dirs.set(Number(m[1]), dir);
    }
  } catch {}
  return dirs;
}

export interface ShadowReapIo {
  readTable: () => Promise<ProcRow[]>;
  readGitDirs: (rows: ProcRow[]) => Promise<Map<number, string>>;
  dirExists: (dir: string) => boolean;
  idleSince: (claudePid: number) => number | null;
  kill: (rows: ProcRow[]) => Promise<unknown>;
  now: () => number;
  uid?: number;
}

const productionIo: ShadowReapIo = {
  readTable: () => snapshotProcessTableAsync({ timeout: 30_000 }),
  readGitDirs: (rows) => readGitDirs(rows),
  dirExists: (dir) => fs.existsSync(dir),
  idleSince: (pid) => claudeIdleSince(pid),
  kill: (rows) => killProcessTree(rows),
  now: () => Date.now(),
  uid: process.getuid?.(),
};

/** One pass: stop what planShadowReap picks. Returns one line per stopped daemon. */
export async function reapShadowFsmonitorDaemons(io: ShadowReapIo = productionIo): Promise<string[]> {
  const procs = await io.readTable();
  const daemons = procs.filter((p) => isFsmonitorDaemonCommand(p.command) && (io.uid === undefined || p.uid === io.uid));
  if (daemons.length === 0) return [];
  const gitDirs = await io.readGitDirs(daemons);
  const doomed = planShadowReap(procs, gitDirs, { now: io.now(), uid: io.uid, dirExists: io.dirExists, idleSince: io.idleSince }).filter((d) => d.reason);
  if (doomed.length === 0) return [];
  await io.kill(doomed.map((d) => d.row));
  return doomed.map((d) => `stopped fsmonitor ${d.row.pid} (${d.reason}, started ${d.row.startedAt ?? "?"}) on ${d.gitDir}`);
}

/** How often the daemon looks, on its own clock. The daemon's shared reap
 *  block runs every tenth maintenance pass, and a busy Mac stretched that to
 *  38 minutes (2026-12-19), letting daemons live 40 minutes past the limit. */
export const SHADOW_REAP_INTERVAL_MS = 5 * 60_000;

/** Where a pass writes: `mirror` true for a stopped daemon, false for a failed
 *  pass, which goes to reaper.log only, as the daemon's other reapers do (a
 *  timed-out ps on a loaded Mac would otherwise warn every five minutes). */
export type ShadowReapLog = (line: string, mirror: boolean) => void;

/** One guarded pass for a timer: a pass still running when the next is due is
 *  not doubled; the later tick is skipped. */
export function shadowReapTick(log: ShadowReapLog, io: ShadowReapIo = productionIo): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      for (const line of await reapShadowFsmonitorDaemons(io)) log(line, true);
    } catch (e) {
      log(`shadow fsmonitor reap failed: ${(e as Error)?.message ?? e}`, false);
    } finally {
      running = false;
    }
  };
}

/** Start the daemon's shadow reaper: a first pass soon after boot, then every SHADOW_REAP_INTERVAL_MS. */
export function startShadowFsmonitorReaper(log: ShadowReapLog): ReturnType<typeof setInterval> {
  const tick = shadowReapTick(log);
  setTimeout(() => { void tick(); }, 60_000).unref?.();
  const timer = setInterval(() => { void tick(); }, SHADOW_REAP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}
