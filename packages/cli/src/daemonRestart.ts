import { daemonBuildUnchanged } from "./daemonBuildGate.js";
import { processStartedAtMs, stampPredatesStart } from "./daemonPid.js";

export interface RestartDeps {
  /** launchd's daemon pid and the pid file's, normally one. */
  pids: () => Set<number>;
  readInstalledBuildId: () => string | null;
  readRunningBuildId: () => string | null;
  lastHeartbeatTick: () => number | undefined;
  waitForPidExit: (pid: number, timeoutMs: number) => boolean;
  sigkillMs: number;
  kill?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  startedAt?: (pid: number) => number | null;
  now?: () => number;
}

/** A busy machine takes this long to boot a daemon to the point where it publishes its build. */
const PUBLISH_WAIT_MS = 30_000;

/**
 * Whether a daemon that came up around an install runs the new code. Starting
 * after the install proves it. Otherwise (the same second, the tail of the
 * update, or a busy machine where ps does not answer) the build it publishes at
 * boot decides, and this waits for that. Only new code can have published the
 * installed build, so a match needs no pid beside it.
 */
function runsInstalledCode(pid: number, installedAt: number, deps: RestartDeps): boolean {
  const { startedAt = processStartedAtMs, now = Date.now } = deps;
  const deadline = now() + PUBLISH_WAIT_MS;
  let installed: string | null = null;
  do {
    const started = startedAt(pid);
    if (started !== null && started >= installedAt) return true;
    // Read before the build: a daemon writes its build first, then its tick.
    const tick = deps.lastHeartbeatTick();
    installed ??= deps.readInstalledBuildId();
    if (daemonBuildUnchanged(deps.readRunningBuildId(), installed)) return true;
    // Without a start time, launchd's replacement may still be booting and
    // the mismatched build and tick may both belong to its predecessor.
    if (installed && tick && started !== null && !stampPredatesStart(tick, started)) return false;
  } while (!deps.waitForPidExit(pid, 500) && now() < deadline);
  return false;
}

/**
 * Stop the daemon from before a restart: the pids that ran then (`previous`),
 * and after an install (`installedAt`) any that came up since on the old code.
 * Only those pids are signalled, so the replacement a supervisor starts
 * meanwhile keeps running.
 */
export function stopOutdatedPids(previous: ReadonlySet<number>, installedAt: number | null, deps: RestartDeps): void {
  const kill = deps.kill ?? ((pid, signal) => { process.kill(pid, signal); });
  for (const pid of deps.pids()) {
    if (!previous.has(pid) && (installedAt === null || runsInstalledCode(pid, installedAt, deps))) continue;
    try { kill(pid, "SIGTERM"); } catch {}
    if (!deps.waitForPidExit(pid, deps.sigkillMs)) {
      try { kill(pid, "SIGKILL"); } catch {}
      deps.waitForPidExit(pid, 2000);
    }
  }
}
