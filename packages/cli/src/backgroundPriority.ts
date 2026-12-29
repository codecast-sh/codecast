// Sessions running at background priority: the ones a person put there from
// the resource sheet, and the unattended ones the load governor puts there
// while the machine is over its budget (loadGovernor.ts).
//
// Work that cannot leave the machine (a render over a local footage library)
// still need not compete with everything interactive. At background priority
// macOS runs a process on the efficiency cores and gives way to anything else;
// on Linux it is niced only with permission to restore it. Each tick
// also accounts for processes born since the last resource report.
import { getPriority, setPriority as renice } from "node:os";
import { readFile } from "node:fs/promises";
import { codecastPath } from "./codecastDir.js";
import { writeFileAtomicAsync } from "./fsAtomic.js";
import { execFileAsync } from "./proc.js";
import type { ResourceProcess } from "@codecast/shared/contracts";
import { sameStartedAt } from "./resourceMonitor.js";

type Nice = (pid: number) => number | undefined;
export type SetPriority = ((pid: number, background: boolean) => Promise<boolean | "denied">) & { nice?: Nice };

// Nice 0 -> 10 usually works even when the reverse is forbidden. Require
// CAP_SYS_NICE (bit 23) rather than assuming uid 0 has it in a container.
async function canLower(): Promise<boolean> {
  if (process.platform !== "linux") return process.platform === "darwin";
  const status = await readFile("/proc/self/status", "utf8").catch(() => "");
  const caps = /^CapEff:\s*([0-9a-f]+)/im.exec(status)?.[1];
  return !!caps && (parseInt(caps.slice(-8), 16) & (1 << 23)) !== 0;
}

const setPriority: SetPriority = async (pid, background) => {
  try {
    if (process.platform === "linux") {
      // Only manage the default nice level. Respect other priority changes.
      const current = getPriority(pid);
      if (current !== (background ? 0 : 10)) return !background;
      renice(pid, background ? 10 : 0);
    } else if (process.platform === "darwin") {
      await execFileAsync("taskpolicy", [background ? "-b" : "-B", "-p", String(pid)], { timeout: 2000, killSignal: "SIGKILL" });
    } else return false;
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { info?: { code?: string } };
    const code = err.info?.code ?? err.code;
    return code === "EACCES" || code === "EPERM" ? "denied" : false;
  }
};

if (process.platform === "linux") {
  setPriority.nice = pid => {
    try { return getPriority(pid); } catch { return undefined; }
  };
}

/** Sessions the server says a person backgrounded, and the ones the governor holds there. */
const byPerson = new Set<string>();
const byGovernor = new Set<string>();
/**
 * Sessions a message is being typed into, to when the hold lapses. A process at
 * background priority gets almost no CPU on a busy Mac, so it never redraws the
 * paste and the daemon reads the message as lost: a `cast send` into a confined
 * session was written three times and failed while the text sat in its
 * composer (jx70102, 2026-11-11). The server also exempts a session with a
 * pending message, but its answer only arrives with an accepted resource
 * report, which a loaded machine sends minutes apart; the daemon knows at once.
 */
const delivering = new Map<string, number>();
export const DELIVERY_HOLD_MS = 3 * 60_000;
export const isDeliveryHeld = (id: string, now = Date.now()) => (delivering.get(id) ?? 0) > now;
const wanted = { has: (id: string) => !isDeliveryHeld(id) && (byPerson.has(id) || byGovernor.has(id)) };
/** Processes this daemon put at background priority: pid to the start time it had. */
const applied = new Map<number, number>();
// Linux forks inherit nice. Keep the children already present at the time
// of a downgrade separate, even if we restart before the next capture.
const existingChildren = new Map<number, Map<number, number | undefined>>();
// Restoring a Linux parent ends inheritance, but the last snapshot may
// predate a fork. Keep its identity until a new capture can see the child.
const released = new Map<number, { start: number; at: number }>();
const denied = new Map<number, number>();
let lastSeen: ResourceProcess[] = [];
const isApplied = (p: Pick<ResourceProcess, "pid" | "startedAt">) => applied.has(p.pid) && sameStartedAt(applied.get(p.pid), p.startedAt);

// A daemon restart leaves the OS priority in place. Record the process identities
// before lowering them, so even a restart inside taskpolicy can be reconciled.
// Only restore a known start time. A PID alone can belong to another process.
let journal: string | undefined = codecastPath("background-priority.json");
let saved: string | undefined;
let serial = Promise.resolve();

async function recover(file: string): Promise<void> {
  let entries: unknown;
  try {
    entries = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    entries = [];
  }
  if (Array.isArray(entries)) {
    for (const pair of entries) {
      if (Array.isArray(pair) && Number.isSafeInteger(pair[0]) && pair[0] > 0 && Number.isFinite(pair[1])) {
        if (Number.isFinite(pair[3])) released.set(pair[0], { start: pair[1], at: pair[3] });
        else applied.set(pair[0], pair[1]);
        if (Array.isArray(pair[2])) {
          const children = new Map<number, number | undefined>();
          for (const child of pair[2]) {
            if (Array.isArray(child) && Number.isSafeInteger(child[0])) children.set(child[0], child[1] ?? undefined);
          }
          existingChildren.set(pair[0], children);
        }
      }
    }
  }
  saved = encode(applied);
}

function encode(entries: Map<number, number>): string {
  const rows = [...entries].map(([pid, start]) => {
    const children = existingChildren.get(pid);
    return children?.size ? [pid, start, [...children]] : [pid, start];
  });
  for (const [pid, { start, at }] of released) {
    if (!entries.has(pid)) rows.push([pid, start, [...(existingChildren.get(pid) ?? [])], at]);
  }
  return JSON.stringify(rows);
}

async function save(entries: Map<number, number>): Promise<void> {
  if (!journal) return;
  const text = encode(entries);
  if (text === saved) return;
  await writeFileAtomicAsync(journal, text);
  saved = text;
}

// Walk from verified parents before releasing any of them. A restart can
// be the first time we see a whole subtree, in arbitrary process-list order.
function trackForks(live: Map<number, ResourceProcess>, nice: Nice, fresh: boolean) {
  const children = new Map<number, ResourceProcess[]>();
  for (const p of live.values()) {
    const group = children.get(p.ppid);
    if (group) group.push(p);
    else children.set(p.ppid, [p]);
  }
  const adopt = (pid: number, until?: number) => {
    const prior = existingChildren.get(pid);
    for (const child of children.get(pid) ?? []) {
      if (child.startedAt === undefined || !Number.isFinite(child.startedAt) || isApplied(child) || released.has(child.pid)) continue;
      if (until !== undefined && child.startedAt > until) continue;
      if (prior?.has(child.pid) && sameStartedAt(prior.get(child.pid), child.startedAt)) continue;
      if (nice(child.pid) === 10) applied.set(child.pid, child.startedAt);
    }
  };
  if (fresh) {
    for (const [pid, { start, at }] of released) {
      const p = live.get(pid);
      if (p && !Number.isFinite(p.startedAt)) continue;
      // ps rounds elapsed time down to seconds, so a start can appear
      // almost a second later than the fork.
      if (p && sameStartedAt(start, p.startedAt)) adopt(pid, at + 1000);
      released.delete(pid);
      existingChildren.delete(pid);
    }
  }
  // Map iteration also visits newly added descendants.
  for (const [pid] of applied) {
    const parent = live.get(pid);
    if (!parent || !Number.isFinite(parent.startedAt) || !isApplied(parent)) continue;
    const current = nice(pid);
    if (current === undefined) continue;
    if (current !== 10) {
      // A planned write may never have reached the OS.
      applied.delete(pid);
      existingChildren.delete(pid);
      continue;
    }
    adopt(pid);
  }
  return children;
}

function reconcile(run: SetPriority, fresh = false): Promise<void> {
  // A delivery or a release can arrive while the previous change is in flight.
  // Take the latest process list and policy when this turn actually starts.
  const next = serial.then(async () => {
    const processes = lastSeen;
    // A failed ps capture is reported as an empty list.
    if (!processes.length) return;
    if (journal && saved === undefined) await recover(journal);
    const live = new Map(processes.map((p) => [p.pid, p]));
    for (const tracked of [applied, denied]) {
      for (const [pid, start] of tracked) {
        const p = live.get(pid);
        if (!p || !sameStartedAt(start, p.startedAt)) {
          tracked.delete(pid);
          if (tracked === applied) existingChildren.delete(pid);
        }
      }
    }
    const children = run.nice && (applied.size || released.size || byGovernor.size || byPerson.size) ? trackForks(live, run.nice, fresh) : undefined;
    // Once a parent is restored, a restart cannot infer inheritance from it.
    // Persist newly discovered forks first, but never block a release on I/O.
    if (children && applied.size) await save(applied).catch(reportPriorityError);
    const change = async (pid: number, start: number, background: boolean) => {
      if (denied.has(pid)) return;
      const result = await run(pid, background);
      if (result === "denied") {
        denied.set(pid, start);
        console.warn(`[priority] permission denied attempting to ${background ? "lower" : "restore"} PID ${pid}, skipping further attempts for this process`);
      } else if (result) {
        if (background) {
          released.delete(pid);
          applied.set(pid, start);
        } else {
          applied.delete(pid);
          if (children) released.set(pid, { start, at: Date.now() });
        }
      }
    };
    for (const [pid, start] of applied) {
      const p = live.get(pid);
      if (!p || !Number.isFinite(p.startedAt)) continue;
      if (!p.sessionId || !wanted.has(p.sessionId)) await change(pid, start, false);
    }
    const lower = processes.filter((p): p is ResourceProcess & { startedAt: number } =>
      !!p.sessionId && wanted.has(p.sessionId) && Number.isFinite(p.startedAt) && !denied.has(p.pid) && !isApplied(p)
      && (!run.nice || run.nice(p.pid) === 0));
    if (lower.length && (run !== setPriority || await canLower())) {
      const planned = new Map(applied);
      for (const p of lower) {
        planned.set(p.pid, p.startedAt);
        const prior = children?.get(p.pid);
        if (prior) existingChildren.set(p.pid, new Map(prior.map(child => [child.pid, child.startedAt])));
        else existingChildren.delete(p.pid);
      }
      await save(planned);
      for (const p of lower) {
        if (p.sessionId && wanted.has(p.sessionId)) await change(p.pid, p.startedAt, true);
      }
    }
    for (const pid of existingChildren.keys()) if (!applied.has(pid) && !released.has(pid)) existingChildren.delete(pid);
    await save(applied);
  });
  // Keep the last successful snapshot so a failed write retries next tick.
  // A failed initial read leaves saved undefined and prevents new downgrades.
  serial = next.catch(reportPriorityError);
  return serial;
}

function reportPriorityError(error: unknown): void {
  console.warn("[priority] reconciliation failed, will retry", (error as NodeJS.ErrnoException)?.code ?? "invalid journal or priority operation");
}

/** Applies the wanted set to this tick's processes and marks the ones running at background priority. */
export async function applyBackground(processes: ResourceProcess[], run: SetPriority = setPriority): Promise<ResourceProcess[]> {
  lastSeen = processes;
  await reconcile(run, true);
  return processes.map((p) => (isApplied(p) ? { ...p, background: true as const } : p));
}

/** The server's answer to a report: applied at once to the processes last seen, so a press takes effect within a report. */
export async function setBackgroundSessions(ids: readonly string[], run: SetPriority = setPriority): Promise<void> {
  if (replace(byPerson, ids)) await reconcile(run);
}

/** The governor's set: applied at once to the processes last seen, like a person's press. */
export async function setGovernorBackground(ids: readonly string[], run: SetPriority = setPriority): Promise<void> {
  if (replace(byGovernor, ids)) await reconcile(run);
}

/** Lifts a session out of background priority while a message goes in; each attempt renews it, and the next tick after it lapses confines it again. */
export async function holdForDelivery(id: string, run: SetPriority = setPriority, now = Date.now()): Promise<void> {
  const held = isDeliveryHeld(id, now);
  delivering.set(id, now + DELIVERY_HOLD_MS);
  if (!held) await reconcile(run);
}

function replace(set: Set<string>, ids: readonly string[]): boolean {
  const next = new Set(ids);
  if (next.size === set.size && [...next].every((id) => set.has(id))) return false;
  set.clear();
  for (const id of next) set.add(id);
  return true;
}

export function resetBackgroundForTest(file?: string): void {
  journal = file;
  saved = undefined;
  byPerson.clear();
  byGovernor.clear();
  applied.clear();
  released.clear();
  existingChildren.clear();
  denied.clear();
  delivering.clear();
  lastSeen = [];
}
