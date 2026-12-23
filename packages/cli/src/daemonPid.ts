import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "./proc.js";

export function probeDaemonPid(
  pid: number,
  probe: (pid: number) => void = pid => { process.kill(pid, 0); },
): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    probe(pid);
    return pid;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") return pid;
    if (code === "ESRCH") return null;
    throw error;
  }
}

export function readDaemonPid(
  file: string,
  fallback: () => number | null,
  probe?: (pid: number) => void,
): number | null {
  if (!existsSync(file)) return fallback();
  return probeDaemonPid(Number(readFileSync(file, "utf8").trim()), probe) ?? fallback();
}

/** When a process started, rounded down to the second (the finest ps reports), or null when ps cannot say. */
export function processStartedAtMs(pid: number): number | null {
  const { stdout } = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" },
  });
  const ms = Date.parse((stdout ?? "").trim());
  return Number.isFinite(ms) ? ms : null;
}

/** A tick in the same second as the rounded start could belong to the previous daemon. */
export function stampPredatesStart(tick: number, started: number): boolean {
  return tick < started + 1000;
}

/**
 * Whether the version in daemon.state was left by a daemon before `pid`. Every
 * daemon writes its version and its first heartbeat tick in one save, so a tick
 * from before this process started belongs to its predecessor, and the process
 * is still booting. Its own next tick ends that, whatever version it runs.
 * The time of any other save tells the same about the state it holds.
 *
 * A state with no tick comes from a daemon too old to write one: false. When ps
 * does not answer, macOS holds off (it always has ps, so this is a busy
 * machine and a later pass asks again); a Linux box may have no ps at all.
 */
export function versionStampPredates(
  lastHeartbeatTick: number | undefined,
  pid: number,
  startedAt: (pid: number) => number | null = processStartedAtMs,
): boolean {
  if (!lastHeartbeatTick) return false;
  const started = startedAt(pid);
  if (started === null) return process.platform === "darwin";
  return stampPredatesStart(lastHeartbeatTick, started);
}
