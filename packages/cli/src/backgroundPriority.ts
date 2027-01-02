// Sessions running at background priority: the ones a person put there from
// the resource sheet, and the unattended ones the load governor puts there
// while the machine is over its budget (loadGovernor.ts).
//
// Work that cannot leave the machine (a render over a local footage library)
// still need not compete with everything interactive. At background priority
// macOS runs a process on the efficiency cores and gives way to anything else.
// Linux sessions are never lowered: nothing an ordinary user can do to a
// running process there both slows it and can be undone. A raised nice value
// and SCHED_IDLE cannot be taken back, a service's cgroup is root's, and an
// autogroup's nice value changes nothing inside a cgroup (measured 2027-01-02).
// The set of sessions comes back from the server with
// every resource report, and each tick applies it to every process the session
// owns, so what it starts later is caught too.
import fs from "node:fs";
import { execFileAsync } from "./proc.js";
import type { ResourceProcess } from "@codecast/shared/contracts";
import { codecastPath } from "./codecastDir.js";
import { AtomicFileWriter } from "./fsAtomic.js";
import { sameStartedAt } from "./resourceMonitor.js";

export type SetPriority = (pid: number, background: boolean) => Promise<boolean>;

/** Whether a session can be lowered here and get its normal share back. */
export const CAN_LOWER = process.platform === "darwin";

const exists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

export const setPriority: SetPriority = async (pid, background) => {
  if (!CAN_LOWER) return false;
  try {
    await execFileAsync("taskpolicy", [background ? "-b" : "-B", "-p", String(pid)], { timeout: 2000, killSignal: "SIGKILL" });
    return true;
  } catch {
    // One that exited since the process list was read needs no raising.
    return !background && !exists(pid);
  }
};

let log: (line: string) => void = () => {};
/** Where this module reports raises that failed and processes it took over. */
export const logBackgroundTo = (to: (line: string) => void): void => { log = to; };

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
/**
 * Processes at background priority by a daemon's hand: pid to the start time it
 * had. Kept on disk as well, because the process stays lowered when the daemon
 * restarts; one whose raise failed stays here and is tried again every tick.
 */
const applied = new Map<number, number | undefined>();
/** Processes raised already, so one that lowered itself (`taskpolicy -b cmd`), which no raise from outside changes, is not raised every tick. */
const raised = new Map<number, number | undefined>();
/** Pids in `applied` whose last raise failed. */
const failing = new Set<number>();
let lastSeen: ResourceProcess[] = [];
type Seen = Pick<ResourceProcess, "pid" | "startedAt">;
const holds = (map: ReadonlyMap<number, number | undefined>, p: Seen) => map.has(p.pid) && sameStartedAt(map.get(p.pid), p.startedAt);
const isApplied = (p: Seen) => holds(applied, p);

const recordFile = () => codecastPath("background-priority.json");
const recordText = () => JSON.stringify([...applied].filter(([, startedAt]) => startedAt !== undefined));
let recorded: string | null = null;
let writer: AtomicFileWriter | null = null;
let saving: Promise<void> = Promise.resolve();

/** Takes over what the last daemon lowered. */
function loadRecord(): void {
  if (recorded !== null) return;
  recorded = "[]";
  try {
    for (const [pid, startedAt] of JSON.parse(fs.readFileSync(recordFile(), "utf8")) as Array<[number, number]>) applied.set(pid, startedAt);
    recorded = recordText();
  } catch {}
}

function saveRecord(): void {
  const text = recordText();
  if (text === recorded) return;
  recorded = text;
  writer ??= new AtomicFileWriter(recordFile(), recordText);
  // A write that failed is asked again at the next tick.
  saving = writer.write().catch(() => { recorded = ""; });
}

async function reconcile(processes: ResourceProcess[], run: SetPriority): Promise<void> {
  // No list: none read since this daemon started, or the read failed. It says nothing about what still runs.
  if (!processes.length) return;
  loadRecord();
  const live = new Map(processes.map((p) => [p.pid, p]));
  for (const [pid] of raised) if (!live.has(pid) || !holds(raised, live.get(pid)!)) raised.delete(pid);
  const failed: number[] = [];
  for (const [pid] of applied) {
    const p = live.get(pid);
    if (!p || !isApplied(p)) {
      applied.delete(pid);
      failing.delete(pid);
    } else if (!p.sessionId || !wanted.has(p.sessionId)) {
      if (await run(pid, false)) {
        applied.delete(pid);
        failing.delete(pid);
        raised.set(pid, p.startedAt);
      } else if (!failing.has(pid)) {
        failing.add(pid);
        failed.push(pid);
      }
    }
  }
  if (failed.length) log(`could not raise ${failed.length} processes from background priority, trying again every tick: pid ${failed.join(", ")}`);
  for (const p of processes) {
    if (!p.sessionId || !wanted.has(p.sessionId) || isApplied(p)) continue;
    if (await run(p.pid, true)) applied.set(p.pid, p.startedAt);
  }
  saveRecord();
}

/**
 * Sessions' processes seen at background priority that no record names: a child
 * inherits it, and keeps it when only its parent is raised. Taken into the
 * record, so they are raised like the rest.
 */
function adopt(processes: ResourceProcess[], lowered: ReadonlySet<number>): void {
  const found = processes.filter((p) => lowered.has(p.pid) && (p.sessionId ? !wanted.has(p.sessionId) : !!p.sharedSessionIds) && !isApplied(p) && !holds(raised, p));
  for (const p of found) applied.set(p.pid, p.startedAt);
  if (found.length) log(`raising ${found.length} session processes found at background priority: pid ${found.map((p) => p.pid).join(", ")}`);
}

/**
 * Applies the wanted set to this tick's processes and marks the ones running at
 * background priority. `lowered` names the pids the OS shows there.
 */
export async function applyBackground(processes: ResourceProcess[], run: SetPriority = setPriority, lowered: ReadonlySet<number> = new Set()): Promise<ResourceProcess[]> {
  if (!processes.length) return processes;
  lastSeen = processes;
  loadRecord();
  adopt(processes, lowered);
  await reconcile(processes, run);
  return processes.map((p) => (isApplied(p) ? { ...p, background: true as const } : p));
}

/** The server's answer to a report: applied at once to the processes last seen, so a press takes effect within a report. */
export async function setBackgroundSessions(ids: readonly string[], run: SetPriority = setPriority): Promise<void> {
  if (replace(byPerson, ids)) await reconcile(lastSeen, run);
}

/** The governor's set: applied at once to the processes last seen, like a person's press. */
export async function setGovernorBackground(ids: readonly string[], run: SetPriority = setPriority): Promise<void> {
  if (replace(byGovernor, ids)) await reconcile(lastSeen, run);
}

/** Lifts a session out of background priority while a message goes in; each attempt renews it, and the next tick after it lapses confines it again. */
export async function holdForDelivery(id: string, run: SetPriority = setPriority, now = Date.now()): Promise<void> {
  const held = isDeliveryHeld(id, now);
  delivering.set(id, now + DELIVERY_HOLD_MS);
  if (!held) await reconcile(lastSeen, run);
}

function replace(set: Set<string>, ids: readonly string[]): boolean {
  const next = new Set(ids);
  if (next.size === set.size && [...next].every((id) => set.has(id))) return false;
  set.clear();
  for (const id of next) set.add(id);
  return true;
}

/** Empties this module's memory. With `restart` the record on disk stays, as it does for the next daemon. */
export async function resetBackgroundForTest(opts: { restart?: boolean } = {}): Promise<void> {
  await saving;
  if (!opts.restart) fs.rmSync(recordFile(), { force: true });
  byPerson.clear();
  byGovernor.clear();
  applied.clear();
  raised.clear();
  failing.clear();
  delivering.clear();
  lastSeen = [];
  recorded = null;
  writer = null;
}
