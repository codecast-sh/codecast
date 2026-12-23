// The daemon's shared view of the process table, and its one-process reads.
import { darwinCommand, darwinExecStrings, darwinProcess, darwinProcesses, darwinProgram, type DarwinProcess } from "./darwinProcess.js";
import { execFileAsync } from "./proc.js";
import { yieldScanBatch } from "./scanBatch.js";
import { isRecognizedAgentComm } from "./sessionProcessMatcher.js";

// The three tables the daemon reads, as `ps` argument lists.
export const PS_AUX = ["aux"];
export const PS_PARENTS = ["-axo", "pid=,ppid="];
export const PS_PARENTS_ARGS = ["-axo", "pid=,ppid=,args="];

// Rows in the column order of the `ps` call they stand in for. `aux` readers
// use the pid, the terminal and the command; the usage columns are zeros.
const NATIVE_ROW: Record<string, ((p: DarwinProcess) => string) | undefined> = {
  [PS_AUX.join(" ")]: (p) => `${p.uid} ${p.pid} 0.0 0.0 0 0 ${p.tty} - - 0:00.00 ${darwinCommand(p)}`,
  [PS_PARENTS.join(" ")]: (p) => `${p.pid} ${p.ppid}`,
  [PS_PARENTS_ARGS.join(" ")]: (p) => `${p.pid} ${p.ppid} ${darwinCommand(p)}`,
};
const ROWS_PER_BATCH = 128;

/** The table for one `ps` argument list, read in-process, or undefined when `ps` has to be run. */
export async function nativePsLines(args: string[]): Promise<string[] | undefined> {
  const row = NATIVE_ROW[args.join(" ")];
  const procs = row && darwinProcesses();
  if (!procs) return undefined;
  const lines: string[] = [];
  for (let i = 0; i < procs.length; i++) {
    if (i && i % ROWS_PER_BATCH === 0) await yieldScanBatch();
    lines.push(...row(procs[i]).split("\n"));
  }
  return lines;
}

// One `ps aux` for the whole daemon, refreshed at most every few seconds.
// findSessionProcessImpl used to grep the process table per session; a fleet
// sweep on a cache-cold daemon fired dozens of concurrent `ps aux | grep`
// pipelines, each 8s and ~20% CPU on a loaded box (load avg 389 on
// 2026-08-21), a feedback loop where the probe itself was the load. Snapshot
// once, share across callers, filter in JS. `codecast` lines are dropped as the
// old `grep -v codecast` did (the daemon's own processes).
const PS_SNAPSHOT_TTL_MS = 3_000;
const SLOW_SNAPSHOT_MS = 2_000;

/**
 * One shared snapshot per `ps` argument list, with in-flight dedup. The `ps`
 * fallback is execFile, not exec: through `/bin/sh -c` a timeout kills the
 * shell and orphans `ps` to launchd still burning CPU (9 such orphans seen
 * 2026-08-21). The duration is logged when slow so saturation is visible.
 */
export function createPsSnapshots(deps: { env: NodeJS.ProcessEnv; log: (line: string) => void; native?: typeof nativePsLines }): (args: string[]) => Promise<string[]> {
  const native = deps.native ?? nativePsLines;
  const snapshots = new Map<string, { ts: number; lines: string[] }>();
  const inflight = new Map<string, Promise<string[]>>();
  return async (args) => {
    const key = args.join(" ");
    const cached = snapshots.get(key);
    if (cached && Date.now() - cached.ts < PS_SNAPSHOT_TTL_MS) return cached.lines;
    const running = inflight.get(key);
    if (running) return running;
    const startedAt = Date.now();
    const run = (async () => {
      try {
        const raw = await native(args)
          ?? String((await execFileAsync("ps", args, { timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, env: deps.env })).stdout).split("\n");
        const lines = raw.filter((l) => l.trim() && !l.includes("codecast"));
        snapshots.set(key, { ts: Date.now(), lines });
        const took = Date.now() - startedAt;
        if (took > SLOW_SNAPSHOT_MS) deps.log(`[PS-SNAPSHOT] ps ${key} took ${took}ms (${lines.length} lines)`);
        return lines;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, run);
    return run;
  };
}

const elapsed = (sec: number) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(sec / 86_400)}-${pad(Math.floor(sec / 3600) % 24)}:${pad(Math.floor(sec / 60) % 60)}:${pad(sec % 60)}`;
};
const ONE_PROCESS: Record<string, (p: DarwinProcess, now: number) => string | undefined> = {
  "comm=": darwinProgram,
  "tty=": (p) => p.tty,
  "ppid=": (p) => String(p.ppid),
  "lstart=": (p) => new Date(p.startedAtMs).toString(),
  "etime=,command=": (p, now) => `${elapsed(Math.max(0, Math.floor(now / 1000) - p.startedAtMs / 1000))} ${darwinCommand(p)}`,
};

/**
 * What `ps -o <columns> -p <pid>` prints, read in-process where it can be and
 * by `run` where it cannot. Throws when the process is gone, as `ps` exits 1.
 */
export async function psOne(columns: keyof typeof ONE_PROCESS & string, pid: number, run: (cmd: string) => Promise<{ stdout: string }>, now = Date.now): Promise<{ stdout: string }> {
  const p = darwinProcess(pid);
  if (p === null) throw new Error(`no process ${pid}`);
  const stdout = p && ONE_PROCESS[columns]?.(p, now());
  return stdout === undefined ? run(`ps -o ${columns} -p ${pid} 2>/dev/null`) : { stdout };
}

/** False only for a live process known not to be an agent (a shell, tmux, a
 *  terminal app), or one of another user, whose open files are not ours to read. */
export function mayBeAgent(pid: number): boolean {
  if (!darwinProcess(pid)) return true;
  const program = darwinExecStrings(pid)?.args[0];
  return program !== undefined && isRecognizedAgentComm(program);
}
