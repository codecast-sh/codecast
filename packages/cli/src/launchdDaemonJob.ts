// The daemon's launchd job on macOS: whether it is loaded, the pid launchd runs it as, and whether that
// instance is this process.
import { execFileAsync, spawnSync } from "./proc.js";

export const DAEMON_LAUNCHD_LABEL = "sh.codecast.daemon";

// Parse the running instance pid out of `launchctl print gui/<uid>/<label>` output.
// Pure so ownership detection is testable without a live launchd.
export function parseLaunchdPrintPid(printOutput: string): number | null {
  const m = printOutput.match(/^\s*pid = (\d+)\b/m);
  if (!m) return null;
  const pid = parseInt(m[1], 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

export function readLaunchdDaemonJob(): { loaded: boolean; pid: number | null } {
  if (process.platform !== "darwin" || !process.getuid) return { loaded: false, pid: null };
  try {
    const res = spawnSync("launchctl", ["print", `gui/${process.getuid()}/${DAEMON_LAUNCHD_LABEL}`], {
      encoding: "utf-8",
      timeout: 5000,
    });
    if (res.status !== 0) return { loaded: false, pid: null };
    return { loaded: true, pid: parseLaunchdPrintPid(res.stdout || "") };
  } catch {
    return { loaded: false, pid: null };
  }
}

// The same question for the timers. The sync read above stays for the
// restart and lock paths, which cannot await.
export async function readLaunchdDaemonJobAsync(): Promise<{ loaded: boolean; pid: number | null }> {
  if (process.platform !== "darwin" || !process.getuid) return { loaded: false, pid: null };
  try {
    const { stdout } = await execFileAsync("launchctl", ["print", `gui/${process.getuid()}/${DAEMON_LAUNCHD_LABEL}`], {
      encoding: "utf-8",
      timeout: 5000,
    });
    return { loaded: true, pid: parseLaunchdPrintPid(stdout || "") };
  } catch {
    return { loaded: false, pid: null };
  }
}

// "Managed by launchd" must mean "launchd's supervised instance IS this process".
// The old env probe (XPC_SERVICE_NAME) survives into every {...process.env} child,
// so a self-spawned replacement believed launchd owned it: its restarts went
// through `kickstart -k`, which cannot kill a process that isn't the job instance
// and instead spawned duplicates that lost the pid-file race — while the shell
// watchdog kickstarted the "dead" job every cycle. Ask launchd, not the env.
export function isManagedByLaunchd(): boolean {
  return readLaunchdDaemonJob().pid === process.pid;
}
export async function isManagedByLaunchdAsync(): Promise<boolean> {
  return (await readLaunchdDaemonJobAsync()).pid === process.pid;
}
