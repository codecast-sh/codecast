// The daemon's shared view of the process table, and its one-process reads.
import { darwinCommand, darwinProcess, darwinProcesses, darwinProgram, execArgs, unreadCommand, type DarwinProcess, type ExecArgsStore } from "./darwinProcess.js";
import { execFileAsync } from "./proc.js";
import { yieldScanBatch } from "./scanBatch.js";
import { isRecognizedAgentComm } from "./sessionProcessMatcher.js";

// The three tables the daemon reads, as `ps` argument lists.
export const PS_AUX = ["aux"];
export const PS_PARENTS = ["-axo", "pid=,ppid="];
export const PS_PARENTS_ARGS = ["-axo", "pid=,ppid=,args="];

// Rows in the column order of the `ps` call they stand in for. `aux` readers
// use the pid, the terminal and the command; the usage columns are zeros.
// `args` picks the rows whose arguments a reader looks at, and only those are
// asked for: every `aux` reader wants an agent on a terminal, and the one
// reader of the parents table wants tmux clients launchd adopted. Any other row
// prints its command as ps does when it cannot read one, `(comm)`.
interface NativeTable { row: (p: DarwinProcess, command: string) => string; args?: (p: DarwinProcess) => boolean }
const NATIVE_TABLE: Record<string, NativeTable | undefined> = {
  [PS_AUX.join(" ")]: { row: (p, command) => `${p.uid} ${p.pid} 0.0 0.0 0 0 ${p.tty} - - 0:00.00 ${command}`, args: (p) => p.tty !== "??" },
  [PS_PARENTS.join(" ")]: { row: (p) => `${p.pid} ${p.ppid}` },
  [PS_PARENTS_ARGS.join(" ")]: { row: (p, command) => `${p.pid} ${p.ppid} ${command}`, args: (p) => p.ppid === 1 && p.comm.startsWith("tmux") },
};
/** A turn of the loop ends once it has spent this long, so one slow argument read is the longest hold. */
const TURN_MS = 8;
/** A pass over the table that took longer is followed by another, over what started meanwhile. */
const STALE_PASS_MS = 1_000;
const MAX_PASSES = 4;

export interface NativeKernel { processes: () => DarwinProcess[] | undefined; args: ExecArgsStore; now: () => number; yieldTurn: () => Promise<void> }
const KERNEL: NativeKernel = { processes: darwinProcesses, args: execArgs, now: () => performance.now(), yieldTurn: yieldScanBatch };

/** The table for one `ps` argument list, read in-process, or undefined when `ps` has to be run. */
export async function nativePsLines(args: string[], kernel: NativeKernel = KERNEL): Promise<string[] | undefined> {
  const table = NATIVE_TABLE[args.join(" ")];
  if (!table) return undefined;
  let turn = kernel.now();
  const endTurn = async () => {
    if (kernel.now() - turn < TURN_MS) return;
    await kernel.yieldTurn();
    turn = kernel.now();
  };
  for (let pass = 1; ; pass++) {
    const passAt = turn;
    const procs = kernel.processes();
    if (!procs) return undefined;
    await endTurn();
    kernel.args.keepOnly(procs);
    const lines: string[] = [];
    for (const p of procs) {
      lines.push(table.row(p, table.args?.(p) ? darwinCommand(p, kernel.args) : unreadCommand(p)));
      await endTurn();
    }
    // The first read of a loaded machine takes many turns. What started since
    // the list was taken is in the next pass, which asks only for that.
    if (pass === MAX_PASSES || kernel.now() - passAt < STALE_PASS_MS) return lines;
  }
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
 * How old a table may be when it is handed out. A slow read buys a longer rest,
 * so reading never takes more than a share of the daemon's time: a tenth for a
 * sweep that comes round again (`aged`), a quarter for a caller that acts on
 * what it does not find, such as a session that just started.
 */
export function psTableMaxAge(tookMs: number, aged: boolean): number {
  return Math.max(PS_SNAPSHOT_TTL_MS, aged ? Math.min(60_000, tookMs * 10) : Math.min(10_000, tookMs * 3));
}

/**
 * One shared snapshot per `ps` argument list, with in-flight dedup. The `ps`
 * fallback is execFile, not exec: through `/bin/sh -c` a timeout kills the
 * shell and orphans `ps` to launchd still burning CPU (9 such orphans seen
 * 2026-08-21). The duration is logged when slow so saturation is visible.
 */
export function createPsSnapshots(deps: { env: NodeJS.ProcessEnv; log: (line: string) => void; native?: (args: string[]) => Promise<string[] | undefined>; now?: () => number }): (args: string[], opts?: { aged?: boolean }) => Promise<string[]> {
  const native = deps.native ?? ((args: string[]) => nativePsLines(args));
  const now = deps.now ?? Date.now;
  const snapshots = new Map<string, { ts: number; took: number; lines: string[] }>();
  const inflight = new Map<string, Promise<string[]>>();
  return async (args, opts) => {
    const key = args.join(" ");
    const cached = snapshots.get(key);
    if (cached && now() - cached.ts < psTableMaxAge(cached.took, !!opts?.aged)) return cached.lines;
    const running = inflight.get(key);
    if (running) return running;
    const startedAt = now();
    const run = (async () => {
      try {
        const raw = await native(args)
          ?? String((await execFileAsync("ps", args, { timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, env: deps.env })).stdout).split("\n");
        const lines = raw.filter((l) => l.trim() && !l.includes("codecast"));
        const took = now() - startedAt;
        snapshots.set(key, { ts: now(), took, lines });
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
  const p = darwinProcess(pid);
  if (!p) return true;
  const program = execArgs.of(p)?.program;
  return program !== undefined && isRecognizedAgentComm(program);
}
