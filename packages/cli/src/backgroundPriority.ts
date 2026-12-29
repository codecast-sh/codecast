// Sessions running at background priority: the ones a person put there from
// the resource sheet, and the unattended ones the load governor puts there
// while the machine is over its budget (loadGovernor.ts).
//
// Work that cannot leave the machine (a render over a local footage library)
// still need not compete with everything interactive. At background priority
// macOS runs a process on the efficiency cores and gives way to anything else;
// on Linux it is niced. The set of sessions comes back from the server with
// every resource report, and each tick applies it to every process the session
// owns, so the renders it starts later inherit nothing and are caught anyway.
import { readFile } from "node:fs/promises";
import { codecastPath } from "./codecastDir.js";
import { writeFileAtomicAsync } from "./fsAtomic.js";
import { execFileAsync } from "./proc.js";
import type { ResourceProcess } from "@codecast/shared/contracts";
import { sameStartedAt } from "./resourceMonitor.js";

export type SetPriority = (pid: number, background: boolean) => Promise<boolean>;

const setPriority: SetPriority = async (pid, background) => {
  const [cmd, args] = process.platform === "darwin"
    ? ["taskpolicy", [background ? "-b" : "-B", "-p", String(pid)]]
    : ["renice", ["-n", background ? "10" : "0", "-p", String(pid)]];
  try {
    await execFileAsync(cmd, args, { timeout: 2000, killSignal: "SIGKILL" });
    return true;
  } catch {
    return false;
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
const applied = new Map<number, number | undefined>();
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
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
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

async function save(entries: Map<number, number | undefined>): Promise<void> {
  if (!journal) return;
  const text = JSON.stringify([...entries].filter(([, start]) => start !== undefined));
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
    for (const [pid, start] of applied) {
      const p = live.get(pid);
      if (!p || !isApplied(p)) applied.delete(pid);
      else if (start !== undefined && p.startedAt === undefined) continue;
      else if (!p.sessionId || !wanted.has(p.sessionId)) {
        if (await run(pid, false)) applied.delete(pid);
      }
    }
    const lower = processes.filter(p => p.sessionId && wanted.has(p.sessionId) && !isApplied(p));
    if (lower.length) {
      const planned = new Map(applied);
      for (const p of lower) planned.set(p.pid, p.startedAt);
      await save(planned);
      for (const p of lower) {
        if (p.sessionId && wanted.has(p.sessionId) && await run(p.pid, true)) applied.set(p.pid, p.startedAt);
      }
    }
    await save(applied);
  });
  serial = next.catch(() => {});
  return next;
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
  delivering.clear();
  lastSeen = [];
}
