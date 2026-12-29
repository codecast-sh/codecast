import type { ChildProcess } from "../proc.js";
import { watchSteps } from "./stepProgress.js";

// EPERM: the process lives but belongs to someone else; only "no such process" is dead.
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === "EPERM"; } };

/** How long a step gets to stop after SIGTERM before its tree is left for the sweep instead. */
export const STOP_GRACE_MS = 60_000;

/** Each ship or Merge station owns its groups. Losing one lease must never stop another checkout's step. */
export function stepGroups() {
  const running = new Set<ChildProcess>();

  function trackStep(child: ChildProcess): void {
    running.add(child);
    child.once("close", () => running.delete(child));
  }

  /** Stop every running step's whole process group with SIGTERM (deploy.sh's launchd job boots itself out on it), or
   *  `signal`, and wait until each group is gone. False when one is still running after the grace: its tree must stay. */
  async function stopSteps(graceMs = STOP_GRACE_MS, signal: NodeJS.Signals = "SIGTERM"): Promise<boolean> {
    const live = [...running].filter((c) => c.exitCode === null && c.signalCode === null && c.pid);
    for (const c of live) { try { process.kill(-c.pid!, signal); } catch {} }
    const until = Date.now() + graceMs;
    const ended = await Promise.all(live.map((c) => new Promise<boolean>((resolve) => {
      if (c.exitCode !== null || c.signalCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), graceMs);
      c.once("close", () => { clearTimeout(timer); resolve(true); });
    })));
    if (!ended.every(Boolean)) return false;
    // `close` says only that nothing writes to the step's output any more: a member writing elsewhere may still run,
    // and one that has exited stays in the group until whatever adopted it reaps it.
    while (live.some((c) => alive(-c.pid!))) {
      if (Date.now() >= until) return false;
      await new Promise((res) => setTimeout(res, 20));
    }
    return true;
  }

  const watch = (dir: string) => watchSteps(dir, trackStep, () => stopSteps().then((ok) => ok || stopSteps(undefined, "SIGKILL")));
  return { trackStep, stopSteps, watch };
}
