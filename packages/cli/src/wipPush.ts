/**
 * The process side of a snapshot push (pushWipSnapshot in wipSnapshot.ts): it
 * ends when it cannot finish, and none outlives the daemon that started it.
 *
 * On Dec 23 one machine ran eight pushes of one partial clone, the oldest for
 * 8.5 hours, seven of them left by earlier daemons (ct-117143). Each push
 * therefore leads a process group of its own, which its limit or the daemon's
 * exit ends whole. A daemon killed outright runs nothing on its way out, so
 * the next one ends what it left, known by its command line.
 */

import { runGitGroup } from "./gitGroup.js";
import { descendantRows, killProcessTree, snapshotProcessTableAsync, type ProcRow } from "./processTable.js";

/** Longer than a real upload takes. The daemon's maintenance pass waits for the push, so this also bounds that. */
export const WIP_PUSH_TIMEOUT_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;

/** Run a snapshot push, ended whole at its limit. Never rejects. */
export function runWipPush(args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): ReturnType<typeof runGitGroup> {
  return runGitGroup(args, { env: opts.env, timeoutMs: opts.timeoutMs ?? WIP_PUSH_TIMEOUT_MS });
}

/** End every push (and fetch, gitFetch.ts) this process runs. Synchronous, for the daemon's "exit". */
export { stopGitGroups as stopWipPushes } from "./gitGroup.js";

const WIP_PUSH_RE = /^\S*git .*\bpush .*\b[0-9a-f]{40,64}:refs\/codecast\/wip(?:-kept)?\//;
const INIT_RE = /^\S*\/?(init|systemd|launchd)(\s|$)/;

/** Snapshot pushes of this user whose daemon is gone: init adopted them, or the user's own systemd did. */
export function orphanWipPushes(procs: ProcRow[], uid = process.getuid?.()): ProcRow[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  return procs.filter((p) => {
    if (p.uid !== uid || !WIP_PUSH_RE.test(p.command)) return false;
    return p.ppid <= 1 || INIT_RE.test(byPid.get(p.ppid)?.command ?? "");
  });
}

/** End the pushes a dead daemon left, each with its children. Returns how many. `only` narrows it for tests. */
export async function reapOrphanWipPushes(only: (row: ProcRow) => boolean = () => true): Promise<number> {
  if (process.platform === "win32") return 0;
  const procs = await snapshotProcessTableAsync();
  const orphans = orphanWipPushes(procs).filter(only);
  await Promise.all(orphans.map((p) => killProcessTree([...descendantRows(procs, p.pid).reverse(), p], KILL_GRACE_MS)));
  return orphans.length;
}

const BACKOFF_FIRST_MS = 30 * 60_000;
const BACKOFF_MAX_MS = 6 * 60 * 60_000;

/** Which checkouts wait before their next push, because the last one could not finish. */
export class WipPushBackoff {
  private readonly parkedBy = new Map<string, { until: number; waitMs: number }>();

  parked(cwd: string, now = Date.now()): boolean {
    return (this.parkedBy.get(cwd)?.until ?? 0) > now;
  }

  /** Record a push that could not finish; returns how long the checkout now waits. */
  fail(cwd: string, now = Date.now()): number {
    const last = this.parkedBy.get(cwd)?.waitMs;
    const waitMs = last ? Math.min(last * 2, BACKOFF_MAX_MS) : BACKOFF_FIRST_MS;
    this.parkedBy.set(cwd, { until: now + waitMs, waitMs });
    return waitMs;
  }

  clear(cwd: string): void {
    this.parkedBy.delete(cwd);
  }
}
