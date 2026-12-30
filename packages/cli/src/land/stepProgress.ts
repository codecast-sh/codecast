// Whether the step a lease holder runs is doing anything (land/repoLease.ts, convex repoLeases.ts STALL_MS).
//
// A holder renews its lease from a timer, so a step that hangs keeps the lease for as long as the station lives: on
// 2026-12-14 a convex deploy sat 48 minutes as a bash with no child, no CPU and no output, and every Land behind it
// waited. Progress is what the step's own processes show: a line of output, or a change in the processes of its
// process group (one started or ended, or one spent CPU). A slow typecheck under load prints nothing for minutes but
// spends CPU, so it shows progress; a process blocked with nothing running shows none.
//
// A step whose work runs outside its group says so through a progress file: on a Mac, deploy.sh re-runs itself as a
// launchd job, and its group then holds only the relay (interactiveJob.ts), whose polling would always look busy. The
// step is given CAST_STEP_PROGRESS_FILE; a relay that creates it takes over, touching it when the job shows progress,
// and from then on the file's changes (and the step's output) are the step's progress, never its group's CPU.

import { execFile, type ChildProcess } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { within } from "./repoLease.js";

/** How long one look at the processes may take: past ps's own limit, and short beside the renewal that waits on it. */
const LOOK_LIMIT_MS = 15_000;

export type Idle = { idleMs: number; doing: string };

export type StepProgress = {
  /** Watch a running step: its output and its process group (or, once a relay creates it, its progress file) are its
   *  progress until it closes. */
  watch: (child: ChildProcess, doing: string, progressFile?: string) => void;
  /** Read the watched groups' processes once, counting any change as progress, and a look that could not be read too:
   *  it says nothing either way. Never takes longer than its limit; throws when the look hung or failed. */
  sample: () => Promise<void>;
  /** How long the running step has shown no progress; zero when no step runs (the holder is between steps). */
  idle: () => Idle;
};

/** Every process of the given groups as one string: pid and CPU time each, with the CPU of children it has reaped,
 *  so work done by short-lived children (a loop of git or date calls) counts. Empty when it cannot be read. */
export function groupSignature(pgids: number[]): Promise<string> {
  if (!pgids.length) return Promise.resolve("");
  const want = new Set(pgids.map(String));
  if (process.platform === "linux") return Promise.resolve(procSignature(want));
  return new Promise((resolve) => {
    // BSD ps: -S adds each process's reaped children to its time, which reads to the hundredth of a second.
    execFile("ps", ["-A", "-S", "-o", "pid=,pgid=,time="], { timeout: 10_000, maxBuffer: 8 << 20 }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout).split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 3 && want.has(f[1])).map((f) => `${f[0]}:${f[2]}`).sort().join(" "));
    });
  });
}

/** Linux: /proc/<pid>/stat holds the group (field 5) and utime, stime, cutime, cstime (fields 14-17) in clock ticks. */
function procSignature(want: Set<string>): string {
  let pids: string[];
  try { pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)); } catch { return ""; }
  const out: string[] = [];
  for (const pid of pids) {
    let stat: string;
    try { stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8"); } catch { continue; }
    // The command name (field 2) is in parentheses and may hold spaces: count fields from after its closing one.
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!want.has(f[2])) continue;
    out.push(`${pid}:${Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])}`);
  }
  return out.sort().join(" ");
}

export function stepProgress(o: { now?: () => number; signature?: (pgids: number[]) => Promise<string>; lookLimitMs?: number } = {}): StepProgress {
  const now = o.now ?? Date.now;
  const lookLimitMs = o.lookLimitMs ?? LOOK_LIMIT_MS;
  const signature = o.signature ?? groupSignature;
  const steps = new Map<ChildProcess, string>();
  const files = new Map<ChildProcess, { path: string; seen: number | null }>();
  let at = now();
  let seen = "";
  const mark = () => { at = now(); };
  const mtime = (p: string) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } };
  return {
    watch(child, doing, progressFile) {
      steps.set(child, doing);
      if (progressFile) files.set(child, { path: progressFile, seen: mtime(progressFile) });
      mark();
      seen = "";
      child.stdout?.on("data", mark);
      child.stderr?.on("data", mark);
      child.once("close", () => { steps.delete(child); files.delete(child); mark(); });
    },
    async sample() {
      // A step whose relay keeps its progress file is judged by the file alone.
      const relayed = new Set<ChildProcess>();
      for (const [child, f] of files) {
        const t = mtime(f.path);
        if (t === null) continue;
        relayed.add(child);
        if (t !== f.seen) mark();
        f.seen = t;
      }
      // A step spawned detached leads a group of its own, whose id is its pid.
      const pgids = [...steps.keys()].filter((c) => !relayed.has(c)).map((c) => c.pid).filter((p): p is number => !!p);
      if (!pgids.length) return;
      const askedAt = now();
      let fault: unknown;
      const sig = await within(lookLimitMs, signature(pgids)).catch((err) => { fault = err ?? new Error("the look failed"); return ""; });
      // Unreadable (ps failed or hung) says nothing either way: the step keeps the benefit of the doubt. So does a look
      // this process stood still in, whose span is the machine's and not the step's.
      if (!sig || sig !== seen || now() - askedAt > lookLimitMs) mark();
      seen = sig;
      if (fault) throw fault;
    },
    idle() {
      const live = [...steps.entries()].filter(([c]) => c.exitCode === null && c.signalCode === null);
      if (!live.length) return { idleMs: 0, doing: "" };
      return { idleMs: Math.max(0, now() - at), doing: live.map(([, d]) => d).join(", ") };
    },
  };
}

/**
 * A station's watch over the steps it runs under the lease: `progress` and `onStalled` go to holdRepoLease, and
 * `watched(name)` gives each step its progress file (in `dir`, the run's directory) and the hook that tracks its process.
 * `stalled()` is why the lease was given up, once it was. `stop` ends the running steps and says whether they are gone:
 * the lease is released only once they are, and a lease lost any other way stops them too, so a step never runs on
 * under a lease the next in line may already hold.
 */
export function watchSteps(dir: string, track: (child: ChildProcess) => void, stop: () => Promise<boolean>) {
  const progress = stepProgress();
  let why = "";
  let running = 0;
  let cut = false;
  let lostWhy = "";
  let stopping: Promise<boolean> | undefined;
  return {
    progress,
    onStalled: (said: string) => { why = said; return stopping = stop(); },
    onLost: (said: string) => { lostWhy = said; if (running > 0) cut = true; return stopping = stop(); },
    stalled: () => why,
    /** Whether a lost lease stopped a step while it ran; cleared by asking. */
    cut: () => { const was = cut; cut = false; return was; },
    /** Why the lease went while `step` ran or before it, in the words a station ends on. */
    lostLine: (repository: string | null | undefined, step: string, during = false) => why
      ? `stopped at ${step}: ${why}, so the lease on ${repository}'s deploys went to the next in line once it had stopped; nothing merged, and the change can land again once the cause is clear`
      : `the lease on ${repository}'s deploys was lost ${during ? "while" : "before"} ${step}${during ? " ran, so it was stopped" : ""}${lostWhy ? ` (${lostWhy})` : ""}`,
    /** Run one step watched: `go` starts it with the env and child hook this watch needs. */
    async run<R>(name: string, go: (env: Record<string, string>, onChild: (child: ChildProcess) => void) => Promise<R>): Promise<R> {
      const w = this.watched(name);
      try { return await go(w.env, w.onChild); }
      finally { if (stopping) await stopping; }
    },
    watched(name: string) {
      const file = path.join(dir, `step-progress-${name.replace(/[^\w.-]/g, "_")}`);
      fs.rmSync(file, { force: true });
      return { env: { CAST_STEP_PROGRESS_FILE: file }, onChild: (child: ChildProcess) => { running++; child.once("exit", () => { running--; }); track(child); progress.watch(child, name, file); } };
    },
  };
}

/** What a station may shorten in tests: how long a step may show no progress (default STALL_MS), how often the lease
 *  renews, and how long what a killed step left running gets to end (default STOP_GRACE_MS). */
export type StepTiming = { stallMs?: number; renewMs?: number; drainMs?: number };
