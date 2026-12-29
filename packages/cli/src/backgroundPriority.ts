// Sessions running at background priority: the ones a person put there from
// the resource sheet, and the unattended ones the load governor puts there
// while the machine is over its budget (loadGovernor.ts).
//
// Work that cannot leave the machine (a render over a local footage library)
// still need not compete with everything interactive. At background priority
// macOS runs a process on the efficiency cores and gives way to anything else;
// on Linux it is niced only with permission to restore it. The set of sessions comes back from the server with
// every resource report, and each tick applies it to every process the session
// owns, so the renders it starts later inherit nothing and are caught anyway.
import { getPriority, setPriority as renice } from "node:os";
import { readFile } from "node:fs/promises";
import { codecastPath } from "./codecastDir.js";
import { writeFileAtomicAsync } from "./fsAtomic.js";
import { execFileAsync } from "./proc.js";
import type { ResourceProcess } from "@codecast/shared/contracts";
import { sameStartedAt } from "./resourceMonitor.js";

export type SetPriority = (pid: number, background: boolean) => Promise<boolean | "denied">;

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
        applied.set(pair[0], pair[1]);
      }
    }
  }
  saved = JSON.stringify([...applied]);
}

async function save(entries: Map<number, number>): Promise<void> {
  if (!journal) return;
  const text = JSON.stringify([...entries]);
  if (text === saved) return;
  await writeFileAtomicAsync(journal, text);
  saved = text;
}

function reconcile(run: SetPriority): Promise<void> {
  // A delivery or a release can arrive while the previous change is in flight.
  // Take the latest process list and policy when this turn actually starts.
  const next = serial.then(async () => {
    const processes = lastSeen;
    // A failed ps capture is reported as an empty list.
    if (!processes.length) return;
    if (journal && saved === undefined) await recover(journal);
    const live = new Map(processes.map((p) => [p.pid, p]));
    for (const [pid, start] of denied) {
      const p = live.get(pid);
      if (!p || !sameStartedAt(start, p.startedAt)) denied.delete(pid);
    }
    const change = async (pid: number, start: number, background: boolean) => {
      if (denied.has(pid)) return;
      const result = await run(pid, background);
      if (result === "denied") {
        denied.set(pid, start);
        console.warn(`[priority] permission denied attempting to ${background ? "lower" : "restore"} PID ${pid}, skipping further attempts for this process`);
      } else if (result) {
        if (background) applied.set(pid, start);
        else applied.delete(pid);
      }
    };
    for (const [pid, start] of applied) {
      const p = live.get(pid);
      if (!p) applied.delete(pid);
      else if (!Number.isFinite(p.startedAt)) continue;
      else if (!isApplied(p)) applied.delete(pid);
      else if (!p.sessionId || !wanted.has(p.sessionId)) await change(pid, start, false);
    }
    const lower = processes.filter((p): p is ResourceProcess & { startedAt: number } =>
      !!p.sessionId && wanted.has(p.sessionId) && Number.isFinite(p.startedAt) && !denied.has(p.pid) && !isApplied(p));
    if (lower.length && (run !== setPriority || await canLower())) {
      const planned = new Map(applied);
      for (const p of lower) planned.set(p.pid, p.startedAt);
      await save(planned);
      for (const p of lower) {
        if (p.sessionId && wanted.has(p.sessionId)) await change(p.pid, p.startedAt, true);
      }
    }
    await save(applied);
  });
  // Keep the last successful snapshot so a failed write retries next tick.
  // A failed initial read leaves saved undefined and prevents new downgrades.
  serial = next.catch(error => {
    console.warn("[priority] reconciliation failed, will retry", (error as NodeJS.ErrnoException)?.code ?? "invalid journal or priority operation");
  });
  return serial;
}

/** Applies the wanted set to this tick's processes and marks the ones running at background priority. */
export async function applyBackground(processes: ResourceProcess[], run: SetPriority = setPriority): Promise<ResourceProcess[]> {
  lastSeen = processes;
  await reconcile(run);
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
  denied.clear();
  delivering.clear();
  lastSeen = [];
}
