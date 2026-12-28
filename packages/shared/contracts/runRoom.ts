// Whether a machine has room for one more change run, from the numbers it reports (machine_resources). The work queue's
// roomOf (workQueue.ts) asks the same of a new session, which needs less: a run brings a worktree, a typecheck, tests
// and a review, so it also needs disk, a CPU that keeps up, and memory that is not being swapped. PURE isomorphic code.
import { fmtBytes, RESOURCE_STALE_MS, type ResourcePoint } from "./systemResources";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** What a machine needs to have room for a run, all of it. The disk limit can be set per machine (RunLoad.diskFloorBytes). */
export const RUN_ROOM = {
  diskFreeBytes: 60 * GB,
  memoryAvailableBytes: 8 * GB,
  loadPerCore: 2,
  /** Swap traffic, in plus out, from which a machine counts as swapping. How full swap is says nothing: it can be left over from days ago. */
  swapBytesPerSecond: MB,
} as const;

/** How long after a run's start a machine's numbers show what it takes. */
export const RUN_SETTLE_MS = 5 * 60_000;
/** What a run the numbers do not show yet is counted as. ESTIMATES, not measured. */
export const RUN_NEEDS_ESTIMATE = { memoryBytes: 8 * GB, load: 2 } as const;

/** Whether a machine's numbers, reported at `reportedAt`, do not show a live run yet: not started, or started too shortly before them. */
export const runUnseen = (startedAt: number | undefined, reportedAt: number): boolean => startedAt === undefined || reportedAt - startedAt < RUN_SETTLE_MS;

/** A machine's numbers as the rule reads them: `points` its stored reports, oldest first. */
export type RunLoad = {
  points: readonly ResourcePoint[];
  /** Live runs there its last report does not show yet (runUnseen). */
  justSent: number;
  /** This machine's own disk limit, in place of RUN_ROOM.diskFreeBytes. */
  diskFloorBytes?: number;
};

export type RunRoom =
  | { state: "room"; numbers: string; spare: number }
  | { state: "full"; numbers: string; why: string }
  /** No numbers, or some missing (an older cast, a machine just started). Never the same as empty. */
  | { state: "unknown"; why: string };

/**
 * Whether the machine is swapping: null when that is not known. One busy report is a burst and closes nothing; it takes
 * two in a row. A busy report with none before it could be either.
 */
function swapping(points: readonly ResourcePoint[]): boolean | null {
  const [last, before] = [points[points.length - 1], points[points.length - 2]];
  if (last?.swapBytesPerSecond === undefined) return null;
  if (last.swapBytesPerSecond < RUN_ROOM.swapBytesPerSecond) return false;
  return before?.swapBytesPerSecond === undefined ? null : before.swapBytesPerSecond >= RUN_ROOM.swapBytesPerSecond;
}

/**
 * Room, full, or not known. A broken limit makes a machine full even while another number is missing. A machine that has
 * reported disk and swap before and is late now is full too: one that is overloaded is late with its report.
 */
export function runRoom(load: RunLoad, now: number): RunRoom {
  const last = load.points[load.points.length - 1];
  if (!last) return { state: "unknown", why: "reports no numbers" };
  const age = now - last.at;
  if (age > RESOURCE_STALE_MS) {
    const why = `last report ${Math.round(age / 60_000)} minutes ago`;
    const reports = load.points.some((p) => p.diskFreeBytes !== undefined && p.swapBytesPerSecond !== undefined);
    return reports ? { state: "full", numbers: why, why } : { state: "unknown", why };
  }

  const memory = Math.max(0, (last.memoryUsableBytes ?? last.memoryAvailable) - load.justSent * RUN_NEEDS_ESTIMATE.memoryBytes);
  // The Mac's memoryAvailable counts pages it would first have to compress or swap, so alone it proves only a shortage.
  const memoryKnown = last.memoryUsableBytes !== undefined || !last.memoryAvailableIsEstimate;
  const perCore = (last.load1 + load.justSent * RUN_NEEDS_ESTIMATE.load) / Math.max(1, last.logicalCpus);
  const disk = last.diskFreeBytes;
  const floor = load.diskFloorBytes ?? RUN_ROOM.diskFreeBytes;
  const swaps = swapping(load.points);

  const short = [
    disk !== undefined && disk < floor && `${fmtBytes(disk)} disk free, needs ${fmtBytes(floor)}`,
    memory < RUN_ROOM.memoryAvailableBytes && `${fmtBytes(memory)} memory available, needs ${fmtBytes(RUN_ROOM.memoryAvailableBytes)}`,
    swaps === true && `swapping ${fmtBytes(last.swapBytesPerSecond)} a second`,
    perCore >= RUN_ROOM.loadPerCore && `load ${perCore.toFixed(1)} per core, needs under ${RUN_ROOM.loadPerCore}`,
  ].filter((s): s is string => !!s);
  const sent = load.justSent ? `, counting ${load.justSent} run${load.justSent === 1 ? "" : "s"} just sent there` : "";
  const numbers = [
    disk !== undefined && `${fmtBytes(disk)} disk free`,
    `${fmtBytes(memory)} memory available`,
    `load ${perCore.toFixed(1)} per core${sent}`,
  ].filter(Boolean).join(", ");
  if (short.length) return { state: "full", numbers, why: short.join("; ") + sent };

  const missing = [disk === undefined && "free disk", !memoryKnown && "memory", swaps === null && "swap activity"].filter(Boolean);
  if (missing.length) return { state: "unknown", why: `does not report its ${missing.join(" and ")} yet` };
  // How far the tightest number is above its limit: the machine whose tightest is loosest has the most room.
  const spare = Math.min(disk! / Math.max(1, floor), memory / RUN_ROOM.memoryAvailableBytes, RUN_ROOM.loadPerCore / Math.max(perCore, 0.01));
  return { state: "room", numbers, spare };
}
