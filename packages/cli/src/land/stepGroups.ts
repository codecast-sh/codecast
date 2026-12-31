import type { EventEmitter } from "node:events";
import { constants } from "node:os";
import { spawn, type ChildProcess } from "../proc.js";
import { sameProcess, snapshotProcessTableAsync, type ProcRow } from "../processTable.js";
import { watchSteps } from "./stepProgress.js";

// EPERM: the process lives but belongs to someone else; only "no such process" is dead.
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === "EPERM"; } };

/** How long a step gets to stop after SIGTERM before its tree is left for the sweep instead. */
export const STOP_GRACE_MS = 60_000;

/** Each ship or Merge station owns its groups. Losing one lease must never stop another checkout's step. */
export function stepGroups(o: { readTable?: () => Promise<ProcRow[]> } = {}) {
  const running = new Map<number, { child: ChildProcess; members: ProcRow[] }>();
  const readTable = o.readTable ?? (() => snapshotProcessTableAsync({ timeout: 3000 }));
  const shellOpen = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
  let reap: ReturnType<typeof setInterval> | undefined;
  const prune = () => {
    for (const pid of running.keys()) if (!alive(-pid)) running.delete(pid);
    if (!running.size) { clearInterval(reap); reap = undefined; }
  };
  function trackStep(child: ChildProcess): void {
    if (!child.pid) return;
    running.set(child.pid, { child, members: [] });
    child.once("close", () => {
      // A closed shell may have redirected descendants. Forget the id only
      // after the kernel says its group is gone, including normal exits.
      prune();
      if (running.size && !reap) { reap = setInterval(prune, 20); reap.unref(); }
    });
  }

  /** Both passes address the retained groups, never just the shells still open.
   * A short grace returning true proves the same thing as a long one. */
  async function stopSteps(graceMs = STOP_GRACE_MS, signal: NodeJS.Signals = "SIGTERM"): Promise<boolean> {
    prune();
    if (!running.size) return true;
    const until = Date.now() + graceMs;
    const rows = await readTable();
    for (const [pid, group] of running) {
      if (!alive(-pid)) { running.delete(pid); continue; }
      const members = rows.filter(r => r.pgid === pid);
      // While our child lives its pid cannot be recycled. After it closes,
      // a survivor must match a pre-signal identity before another group
      // signal is safe. Missing/young/unreadable identities keep the lease.
      const proven = shellOpen(group.child) || members.some(r => group.members.some(old => sameProcess(old, r)));
      if (!proven) continue;
      group.members = members;
      try { process.kill(-pid, signal); } catch { /* Probe below, including EPERM. */ }
    }
    let retry = signal === "SIGTERM";
    do {
      prune();
      if (!running.size) return true;
      if (Date.now() >= until) return false;
      if (retry) {
        retry = false;
        const missing = [...running].filter(([, group]) => !group.members.length && shellOpen(group.child));
        if (missing.length) {
          // One timeout must not lose the identities KILL needs. Read once more
          // during grace, but only a shell still open after the read owns its pid.
          const again = await readTable();
          for (const [pid, group] of missing) {
            if (running.get(pid) === group && shellOpen(group.child)) group.members = again.filter(r => r.pgid === pid);
          }
          continue;
        }
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(20, until - Date.now())));
    } while (true);
  }

  const watch = (dir: string, graceMs = STOP_GRACE_MS) => watchSteps(dir, trackStep,
    () => stopSteps(graceMs).then(ok => ok || stopSteps(graceMs, "SIGKILL")));
  return { trackStep, stopSteps, watch };
}

/** Keep listening until exit, since a second signal (including one re-raised by a lock handler)
 * must not interrupt the first signal's wait for the group and lease. */
export function onStepSignal(signals: EventEmitter, handle: (code: number) => void, hangup = false) {
  const codes = { SIGINT: 130, SIGTERM: 143, ...(hangup ? { SIGHUP: 129 } : {}) };
  let stopping = false;
  const handlers = Object.entries(codes).map(([sig, code]) => [sig, () => {
    if (stopping) return;
    stopping = true;
    handle(code);
  }] as const);
  for (const [sig, listener] of handlers) signals.on(sig, listener);
  return () => { for (const [sig, listener] of handlers) signals.off(sig, listener); };
}

/** Fit the stop and release inside the runner's 10s kill grace. If a deploy is still running,
 * leave the turn to lapse so another machine cannot immediately push over it. */
export async function stopThenRelease(stop: (ms: number) => Promise<boolean>, release: () => Promise<unknown>, log?: (line: string) => void) {
  const budget = 8000;
  const until = Date.now() + budget;
  if (!await stop(budget)) {
    log?.(`A deploy step did not stop within ${budget / 1000}s. The lease stays held until it lapses.`);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([release(), new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, until - Date.now())); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run a shell command, streaming nothing, capturing the tail of its output. stderr joins stdout inside the shell, so
 *  the capture keeps the order the command wrote in (two pipes read separately race). Given `onChild`, the command runs
 *  in a process group of its own, handed over so a caller can stop the whole group (the Merge station on SIGTERM). One
 *  that a signal ended exits 128 + the signal, as a shell says it. */
export function runShell(command: string, cwd: string, log: (line: string) => void, env: Record<string, string> = {}, onChild?: (child: ChildProcess) => void): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", ["-c", `exec 2>&1\n${command}`], { cwd, env: { ...process.env, CAST_SHIP: "1", ...env }, ...(onChild ? { detached: true } : {}) });
    onChild?.(child);
    let output = "";
    const take = (b: Buffer) => { output = (output + b.toString()).slice(-200_000); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const started = Date.now();
    const tick = setInterval(() => log(`  ... ${command.split(" ")[0]} still running (${Math.round((Date.now() - started) / 1000)}s)`), 60_000);
    child.on("close", (code, signal) => { clearInterval(tick); resolve({ code: code ?? (signal ? 128 + constants.signals[signal] : 1), output }); });
    child.on("error", (err) => { clearInterval(tick); resolve({ code: 127, output: String(err) }); });
  });
}
