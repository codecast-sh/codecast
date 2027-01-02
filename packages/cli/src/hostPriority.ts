/**
 * CPU order on a Linux host: the daemon first, then the agents and codecast's
 * own long-running processes, then everything they start.
 *
 * All of them share one service's share of the CPU, each process with an equal
 * claim. On Codecast Worker 7 (2027-01-02, load 150 on 16 cores, mostly test
 * runs) the daemon waited 87% of the time for a CPU and 138 agents used half a
 * core while queueing for six: uploads hit their time limit, and reviews of
 * three minutes took up to thirty. With the daemon raised it waited 13% and no
 * upload failed. These processes use little CPU, so the tests lose almost none of theirs.
 *
 * Only root may raise a process, so this goes through sudo and only on a cloud
 * host; a person's own machine keeps its order (threadQos.ts has the Mac's
 * half). SCHED_RESET_ON_FORK returns every child to normal priority, so a
 * test an agent starts never inherits its claim.
 */
import { execFileAsync } from "./proc.js";
import { isRemoteDevice } from "./remote/device.js";
import type { ProcessInfo } from "./resourceMonitor.js";

export const DAEMON_NICE = -15;
export const AGENT_NICE = -5;
/** What `ps -o pri` shows for a normal process at nice 0. */
const NORMAL_PRI = 19;
/** A `cast` command that has run this long is a host, a runner or a worker, or is stuck behind the tests. */
const LONG_RUNNING_MS = 30_000;

/** Reset-on-fork goes first, so no child started in between inherits the raise. */
const RAISE = `nice=$1; shift; tasks=
for p; do chrt -a -R -o -p 0 "$p" || continue; for t in /proc/"$p"/task/*; do tasks="$tasks \${t##*/}"; done; done
[ -z "$tasks" ] || renice -n "$nice" -p $tasks
exit 0`;
/** Claude shows up under its name or its version number. */
const AGENT = /^(claude|codex|\d+\.\d+\.\d+)$/;

type Run = (file: string, args: string[]) => Promise<unknown>;
const runQuietly: Run = (file, args) => execFileAsync(file, args, { timeout: 30_000, killSignal: "SIGKILL" });

/** The agents and codecast processes still at normal priority. One a person lowered stays lowered. */
export function toRaise(snapshot: ReadonlyMap<number, ProcessInfo>, now = Date.now()): number[] {
  return [...snapshot.values()].filter((p) => {
    const name = p.command?.split("/").pop() ?? "";
    return p.pri === NORMAL_PRI && (AGENT.test(name) || (name === "cast" && p.startedAt !== undefined && now - p.startedAt >= LONG_RUNNING_MS));
  }).map((p) => p.pid);
}

export class HostPriority {
  private refused = false;
  private busy = false;
  constructor(private log: (line: string) => void, private run: Run = runQuietly, private applies = () => process.platform === "linux" && isRemoteDevice()) {}

  private async raise(nice: number, pids: number[]): Promise<void> {
    if (!pids.length || this.refused || !this.applies()) return;
    try {
      await this.run("sudo", ["-n", "sh", "-c", RAISE, "sh", String(nice), ...pids.map(String)]);
    } catch (err) {
      // No passwordless sudo here. Asking again every tick would only fill the log; the next daemon tries again.
      this.refused = true;
      this.log(`[RESOURCES] could not give the daemon and its agents CPU ahead of the commands they run: ${err instanceof Error ? err.message.split("\n").pop() : String(err)}`);
    }
  }

  raiseDaemon(pid = process.pid): Promise<void> {
    return this.raise(DAEMON_NICE, [pid]);
  }

  /** Each resource tick, so agents started since the last one are raised too. Ticks never overlap here. */
  async raiseAgents(snapshot: ReadonlyMap<number, ProcessInfo>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try { await this.raise(AGENT_NICE, toRaise(snapshot)); } finally { this.busy = false; }
  }
}
