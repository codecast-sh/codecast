/**
 * A git command that talks to a remote, in a process group of its own, so its limit or the daemon's exit ends it whole.
 * Ending git alone leaves its transport and index-pack running, which go on writing to the repository.
 */

import { childDone, spawn } from "./proc.js";

const KILL_GRACE_MS = 5_000;
const STDERR_MAX = 64 * 1024;

const running = new Set<number>();

export interface GitGroupOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Told the child's pid (its group id) as soon as it runs, and given the way to end the group before the limit. */
  onStart?: (pid: number, end: () => void) => void;
  /** This process may exit before git does. A caller awaiting the result keeps the event loop alive itself. */
  unref?: boolean;
}

/** Run `git <args>` in a process group of its own, ended whole at `timeoutMs`. Never rejects. */
export async function runGitGroup(args: string[], opts: GitGroupOptions): Promise<{ code: number | null; stderr: string; timedOut: boolean }> {
  const posix = process.platform !== "win32";
  const child = spawn("git", args, { stdio: ["ignore", "ignore", "pipe"], detached: posix, env: opts.env ?? process.env });
  const pid = child.pid;
  if (pid && posix) running.add(pid);
  let stderr = "";
  child.stderr?.on("data", (d) => { if (stderr.length < STDERR_MAX) stderr += String(d); });
  let ending: Promise<void> | undefined;
  const stop = () => { ending ??= end(); };
  const timer = setTimeout(stop, opts.timeoutMs);
  const end = async () => {
    if (pid && posix) {
      // Loaded only here, to keep it off the daemon's boot graph.
      const { endStation } = await import("./workflow/stationProcs.js");
      await endStation(pid, KILL_GRACE_MS).catch(() => {});
      // An unreadable process table proves nothing to endStation. While our child is unreaped its group id is still its own.
      if (child.exitCode === null && child.signalCode === null) signalGroup(pid, "SIGKILL");
    } else child.kill("SIGKILL");
  };
  if (pid) opts.onStart?.(pid, stop);
  if (opts.unref) {
    timer.unref?.();
    child.unref();
    (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
  }
  try {
    const code = await childDone(child);
    return { code, stderr, timedOut: !!ending };
  } catch (e) {
    return { code: null, stderr: (e as Error).message, timedOut: !!ending };
  } finally {
    clearTimeout(timer);
    await ending;
    if (pid) running.delete(pid);
  }
}

function signalGroup(group: number, signal: NodeJS.Signals): void {
  try { process.kill(-group, signal); } catch { /* gone */ }
}

/** End every group this process runs. Synchronous, for the daemon's "exit". */
export function stopGitGroups(): void {
  for (const group of running) signalGroup(group, "SIGTERM");
}
