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
import fs from "node:fs";
import path from "node:path";
import { execFileAsync } from "./proc.js";
import { isRemoteDevice } from "./remote/device.js";
import type { ProcessInfo } from "./resourceMonitor.js";
import { CLAUDE_VERSIONED_BINARY_RE } from "./stableClaudeBinary.js";

export const DAEMON_NICE = -15;
export const AGENT_NICE = -5;
/** What `ps -o pri` shows for a normal process at nice 0. */
const NORMAL_PRI = 19;
/** A `cast` command that has run this long is a host, a runner or a worker, or is stuck behind the tests. */
const LONG_RUNNING_MS = 30_000;
/** sudo's own refusal exits 1, and the script exits with these. */
const REFUSED = 1, FAILED = 3, NO_TOOLS = 4;
/** `timeout`'s own exit when it ends the script. */
const OUT_OF_TIME = 124;

/**
 * Root's half: nice value, owner, then a pid and its executable per process.
 * Each is checked again here, since a pid can have passed to another process
 * since it was listed. Reset-on-fork goes before the raise, so no child started
 * in between inherits it. A process that exited meanwhile is no failure. The
 * script raises itself first: behind the tests, each process took it seconds.
 */
const RAISE = `nice=$1; owner=$2; shift 2
command -v chrt >/dev/null && command -v renice >/dev/null || { echo "chrt or renice is not installed" >&2; exit ${NO_TOOLS}; }
renice -n ${DAEMON_NICE} -p $$ >/dev/null 2>&1
same() { [ "$(stat -c %u "/proc/$1" 2>/dev/null)" = "$owner" ] && [ "$(readlink "/proc/$1/exe" 2>/dev/null)" = "$2" ]; }
failed=
while [ $# -ge 2 ]; do
  if same "$1" "$2"; then
    tasks=; for t in "/proc/$1/task/"*; do tasks="$tasks \${t##*/}"; done
    if error=$(chrt -a -R -o -p 0 "$1" 2>&1); then error=$(renice -n "$nice" -p $tasks 2>&1 >/dev/null); fi
    if same "$1" "$2" && [ "$(ps -o ni= -p "$1" | tr -d ' ')" != "$nice" ]; then failed="pid $1: $error"; fi
  fi
  shift 2
done
[ -z "$failed" ] || { echo "$failed" >&2; exit ${FAILED}; }`;

export type Target = { pid: number; exe: string };
type Identify = (pid: number) => { uid: number; exe: string } | undefined;
const identify: Identify = (pid) => {
  try {
    return { uid: fs.statSync(`/proc/${pid}`).uid, exe: fs.readlinkSync(`/proc/${pid}/exe`) };
  } catch {
    return undefined; // exited, or another user's
  }
};

const CODEX_BINARY_RE = /\/(@openai\/codex[^/]*|\.codex\/packages)\/.*\/codex$/;
/** An update renames the running `cast` to a backup beside the new one, then deletes it. */
const CAST_BINARY_RE = /^cast(\.backup[^/]*)?$/;
const AGENT_NAME_RE = /^(claude|codex|\d+\.\d+\.\d+)$/; // Claude also shows under its version number

/** An agent's executable, or this daemon's own. */
function ours(exe: string, castPath: string): boolean {
  const file = exe.replace(/ \(deleted\)$/, "");
  return CLAUDE_VERSIONED_BINARY_RE.test(file) || CODEX_BINARY_RE.test(file)
    || (path.dirname(file) === path.dirname(castPath) && CAST_BINARY_RE.test(path.basename(file)));
}

/** This user's agents and codecast processes still at normal priority. One a person lowered stays lowered. */
export function toRaise(snapshot: ReadonlyMap<number, ProcessInfo>, now = Date.now(), look: Identify = identify, owner = process.getuid?.(), castPath = process.execPath): Target[] {
  const found: Target[] = [];
  for (const p of snapshot.values()) {
    if (p.pri !== NORMAL_PRI) continue;
    const name = p.command?.split("/").pop() ?? "";
    if (!AGENT_NAME_RE.test(name) && !(name === "cast" && p.startedAt !== undefined && now - p.startedAt >= LONG_RUNNING_MS)) continue;
    const seen = look(p.pid);
    if (seen && seen.uid === owner && ours(seen.exe, castPath)) found.push({ pid: p.pid, exe: seen.exe });
  }
  return found;
}

type Run = (file: string, args: string[]) => Promise<unknown>;
const runQuietly: Run = (file, args) => execFileAsync(file, args);

export class HostPriority {
  private stopped = false;
  private said = false;
  private busy = false;
  constructor(private log: (line: string) => void, private run: Run = runQuietly, private applies = () => process.platform === "linux" && isRemoteDevice()) {}

  private async raise(nice: number, targets: Target[]): Promise<void> {
    if (!targets.length || this.stopped || !this.applies()) return;
    try {
      // `timeout` runs inside sudo: this user cannot signal what root runs.
      await this.run("sudo", ["-n", "timeout", "25", "sh", "-c", RAISE, "sh", String(nice), String(process.getuid?.()), ...targets.flatMap((t) => [String(t.pid), t.exe])]);
    } catch (err) {
      const { code, stderr, message } = err as { code?: unknown; stderr?: string; message?: string };
      // Hundreds of agents after a daemon's first start on a busy host: the next tick goes on with the rest.
      if (code === OUT_OF_TIME) return;
      // Without sudo or the tools no later tick does better; the next daemon tries again. Anything else may pass.
      if (code === REFUSED || code === NO_TOOLS) this.stopped = true;
      if (this.said) return;
      this.said = true;
      this.log(`[RESOURCES] could not give the daemon and its agents CPU ahead of the commands they run: ${(stderr || message || String(err)).trim().split("\n").pop()}`);
    }
  }

  async raiseDaemon(pid = process.pid): Promise<void> {
    if (!this.applies()) return;
    const seen = identify(pid);
    if (seen) await this.raise(DAEMON_NICE, [{ pid, exe: seen.exe }]);
  }

  /** Each resource tick, so agents started since the last one are raised too. Ticks never overlap here. */
  async raiseAgents(snapshot: ReadonlyMap<number, ProcessInfo>, targets = () => toRaise(snapshot)): Promise<void> {
    if (this.busy || this.stopped || !this.applies()) return;
    this.busy = true;
    try { await this.raise(AGENT_NICE, targets()); } finally { this.busy = false; }
  }
}
