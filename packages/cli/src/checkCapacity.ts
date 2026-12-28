/**
 * The shared typecheck's capacity: how many watchers fit this machine (a
 * count and, when measured, memory), who makes room, and the queue an ask
 * waits in for a slot. Split out of check.ts, which re-exports it; the two
 * import each other's functions, called only after both have loaded.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { machineCap } from "./machineCaps.js";
import { thisMachineTooSmall } from "./repoNeed.js";
import { CheckFailure, type ShortHere } from "./checkOutcome.js";
import { WAITING_JOBS_LIMIT } from "@codecast/shared/contracts";
import { queueMark } from "./stationQueue.js";
import { isPidAlive } from "./workspace/chrome.js";
import { projectHeapMb } from "./checkConfig.js";
import { admissionBudget, coldReservationBytes, expectedBytes, floorBytes, learnedSizes, machineFor, roomBytes, wholeBytes, type FloorBasis, machineMemoryProbe, memoryMarginBytes, underPressure, watcherCeilingBytes, budgetBytes, fitsBudget, fmtGb, holdBytes, percentile, procTable, readPeaks, reservationBytes, treeRssBytes, usablePeaks, type MachineMemory, type Peak, type ProcTable } from "./watcherMemory.js";
import { checkHome, isWanted, launchdHolds, listWatchers, lockFor, logPath, logWatcherEvent, mainCheckoutOf, readWatchState, removeOwnState, sleep, watchDir, watcherDeath, watcherLabel, type CheckProject, type WatcherStarter, type WatchState } from "./check.js";

/** The line an evicted watcher's log ends with, so an asker still on it is told to ask again (75) rather than of a death (70). */
export const EVICTED_LINE = "stopped to make room for another watcher";
/** The line a watcher's log ends with when an ask stops it to start another in its place, so other asks still on it follow the new one. */
export const REPLACED_LINE = "stopped for a new watcher to take its place";

/**
 * What a new watcher must fit within: a count (machineCap("check"), 16 unless
 * set), and, when `budgetBytes` is set, memory: every live watcher's hold
 * plus `needBytes` (watcherMemory.ts). A bare number is a count alone.
 */
export interface Capacity {
  maxWatchers: number;
  /** Fit by memory even on an empty machine: for an ask behind the first, which gets no "one always runs" pass. */
  strict?: boolean;
  budgetBytes?: number;
  needBytes?: number;
  holdOf?: (w: WatchState & { dir: string }) => number;
  /** The machine is short of memory: a new watcher only replaces older ones. */
  pressure?: boolean;
  /** Whether the machine can hold the asking project at all: none fits, however many watchers are stopped, below it. Linux only. */
  floor?: MemoryFloor;
}

/**
 * The asking project's least need against what the machine could give a new
 * watcher now with every live one stopped. The budget alone cannot say this:
 * it caps a need at itself so an oversized project gets its "alone" pass, and
 * on a machine whose budget is 0 (an 8 GB host keeps all of it in reserve)
 * every project fit alone and the kernel killed 13 watchers in a day (ct-112182).
 * Linux only: MemAvailable is the kernel's own estimate, and the OOM killer
 * (or earlyoom) acts past it. macOS compresses and swaps instead of killing,
 * and its figure (machineMemoryProbe) leaves out the anonymous memory the
 * compressor can free, so a busy Mac reads 4 to 6 GB with room for a 6 GB
 * program, and its learned sizes come from running the program there.
 */
export interface MemoryFloor {
  needBytes: number;
  basis: FloorBasis;
  /** null when the machine's memory cannot be read: then only the cap and the budget admit. */
  roomBytes: number | null;
  availableBytes: number | null;
  /** What the live watchers hold, which stopping them would free. */
  heldBytes: number;
  marginBytes: number;
  totalBytes: number;
  /** The most one watcher could ever have here (wholeBytes). */
  wholeBytes: number;
}

/** The floor is not met now: stopping every watcher would still leave too little. */
export const shortOfMemory = (f: MemoryFloor | undefined): boolean => !!f && f.roomBytes !== null && f.needBytes > f.roomBytes;
/** The project can never fit this machine, whatever else stops. */
export const neverFits = (f: MemoryFloor): boolean => f.needBytes > f.wholeBytes;

const BASIS: Record<FloorBasis, string> = { p95: "its learned p95", cold: "the estimate for a program not measured here yet", killed: "what it reached when memory last killed it" };

const waitWords = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`);

/** The machine's numbers against the project's need, for a queue note or a refusal. */
export function floorWords(project: string, f: MemoryFloor): string {
  return `with every watcher stopped this machine could give a new one ${fmtGb(f.roomBytes ?? 0)} (${fmtGb(f.totalBytes)} total, ${fmtGb(f.availableBytes ?? 0)} available, ${fmtGb(f.heldBytes)} held by watchers, ${fmtGb(f.marginBytes)} kept free) and the ${project} typecheck needs ${fmtGb(f.needBytes)} (${BASIS[f.basis]})`;
}

/**
 * A watcher memory killed (no-room), told with what the machine could give
 * its project now beside what it needs, which counts the size it died at
 * (Linux; elsewhere the watcher's own line, with the machine's size, stands).
 */
export function withRoomNow(failure: CheckFailure, root: string, project: string): CheckFailure {
  if (failure.kind !== "no-room") return failure;
  const floor = machineCapacity(root, project).floor;
  return floor ? new CheckFailure(`${failure.message}; now ${floorWords(project, floor)}`, failure.kind, failure.detail) : failure;
}

export function neverFitsWords(project: string, f: MemoryFloor): string {
  return `this machine can never hold the ${project} typecheck: its ${fmtGb(f.totalBytes)} of memory leaves at most ${fmtGb(f.wholeBytes)} for one watcher once ${fmtGb(f.marginBytes)} is kept free, and ${project} needs ${fmtGb(f.needBytes)} (${BASIS[f.basis]}). Check it on a machine with at least ${fmtGb(machineFor(f.needBytes))} of memory`;
}

/**
 * What a project needs against the most this machine could give it with every watcher stopped, when that is too little;
 * null when it may fit, when its watcher is already up, or off Linux (MemoryFloor). `cast check --elsewhere` sends such
 * a project to a host at once: queued here it only waited (f68a7744, 7.6 GB, stopped all 4 Ship runs it had; ct-113748).
 */
export function shortHere(root: string, target: CheckProject): ShortHere | null {
  const state = readWatchState(watchDir(root, target.name));
  if (state && isPidAlive(state.pid)) return null;
  const floor = machineCapacity(root, target.name).floor;
  if (!floor) return null;
  const roomBytes = Math.min(floor.wholeBytes, floor.roomBytes ?? floor.wholeBytes);
  return floor.needBytes > roomBytes ? { needBytes: floor.needBytes, roomBytes, wholeBytes: floor.wholeBytes } : null;
}

/** The repository a tree checks out: its main checkout, else itself. */
const repos = new Map<string, string>();
export function repoOf(root: string): string {
  if (!repos.has(root)) repos.set(root, mainCheckoutOf(root) ?? root);
  return repos.get(root)!;
}

export type MachineCapacity = Capacity & { ceilingBytes: number; /** The ceiling of a watcher with this heap cap. */ ceilingOf: (heapMb?: number) => number; coldBytes: number; budgetBytes: number; capBytes: number; pressure: boolean; memory: MachineMemory | null; floor: MemoryFloor | undefined };

/**
 * The capacity rule, from its inputs: the machine's memory (its size, and
 * what it can give now), the count limit, what each project has been
 * measured to reach, and what each live watcher measures now (null when
 * that cannot be read). Pure, so a scenario can be run with another
 * machine's numbers. There is no count floor: one watcher always runs on an
 * empty machine (`fitsBudget`), and memory decides every one beyond it. The
 * exception, on Linux, is a machine that cannot hold the project at all
 * (`floor`), where none starts.
 */
export function capacityFor(input: {
  totalBytes: number;
  maxWatchers: number;
  env?: NodeJS.ProcessEnv;
  /** The heap cap the project asking for a watcher is given (projectHeapMb); none is the default cap. */
  heapMb?: number;
  /** Peaks of the project asking for a watcher. */
  needPeaks: () => Peak[];
  /** Peaks of a live watcher's project. */
  peaksOf: (w: WatchState & { dir: string }) => Peak[];
  /** p95 of every project measured on this machine, for the estimate of one that is not. */
  learnedP95s: number[];
  measure: (w: WatchState & { dir: string }) => number | null;
  /** The live watchers, whose measured memory is theirs to give back. */
  watchers?: () => Array<WatchState & { dir: string }>;
  /** What the machine can give now; null (or absent) admits by the cap alone. */
  memory?: () => MachineMemory | null;
  /** The floor applies on linux only; by default this machine's platform. */
  platform?: NodeJS.Platform;
}): MachineCapacity {
  const env = input.env ?? process.env;
  const budget = budgetBytes(input.totalBytes, env);
  // A need above the whole budget means "alone" either way; capping it there keeps one project that died of memory
  // from holding every ask queued behind it to a reservation the machine can never offer.
  const ceilingOf = (heapMb?: number): number => Math.min(watcherCeilingBytes(env, heapMb), Math.max(budget, 1));
  const ceiling = ceilingOf(input.heapMb);
  const cold = coldReservationBytes(budget, input.learnedP95s, env);
  const holdOf = (w: WatchState & { dir: string }): number => {
    const known = input.peaksOf(w);
    const measured = input.measure(w);
    // Its size unreadable (ps failed or timed out under load) is unknown, not zero: it holds what its project reaches.
    if (measured === null) return Math.max(w.peakRssBytes ?? 0, expectedBytes(known, ceilingOf(w.heapMb), cold));
    return holdBytes(w, measured, known, ceilingOf(w.heapMb), cold);
  };
  // Lazy, and measured once: sizing the head of the queue needs only its reservation, never the machine.
  let memory: MachineMemory | null = null;
  let watcherBytes = 0;
  let admitted: ReturnType<typeof admissionBudget> | undefined;
  const admit = () => {
    if (admitted) return admitted;
    memory = input.memory?.() ?? null;
    // What killing the live watchers would give back: their holds, the same figure makeRoom counts a victim as freeing,
    // so the budget and the eviction that fits within it add up.
    watcherBytes = memory ? (input.watchers?.() ?? []).reduce((a, w) => a + holdOf(w), 0) : 0;
    return (admitted = admissionBudget({ totalBytes: input.totalBytes, capBytes: budget, watcherBytes, memory }));
  };
  const whole = wholeBytes(input.totalBytes);
  let floor: MemoryFloor | undefined;
  return {
    maxWatchers: input.maxWatchers,
    get budgetBytes() { return admit().budgetBytes; },
    get pressure() { return admit().pressure; },
    get memory() { admit(); return memory; },
    get floor(): MemoryFloor | undefined {
      if ((input.platform ?? process.platform) !== "linux") return undefined;
      if (floor) return floor;
      admit();
      // Its cold estimate is sized against the whole machine, not the budget, which can be 0 here.
      const least = floorBytes(input.needPeaks(), coldReservationBytes(whole, input.learnedP95s, env));
      const m = memory as MachineMemory | null;
      return (floor = {
        needBytes: least.bytes, basis: least.basis, roomBytes: m ? roomBytes(m, input.totalBytes, watcherBytes) : null, availableBytes: m?.availableBytes ?? null,
        heldBytes: watcherBytes, marginBytes: input.totalBytes - whole, totalBytes: input.totalBytes, wholeBytes: whole,
      });
    },
    capBytes: budget,
    // Lazy: status readers need the budget and holds, not a reservation for a project they are not asking about.
    get needBytes() { return reservationBytes(input.needPeaks(), ceiling, cold); },
    holdOf,
    ceilingBytes: ceiling,
    ceilingOf,
    coldBytes: cold,
  };
}

/** This machine's capacity for one more watcher of `project` in `root`, measured now. */
export function machineCapacity(root: string, project: string, maxWatchers = machineCap("check"), table?: ProcTable): MachineCapacity {
  const peaksOf = new Map<string, Peak[]>();
  const peaks = (repo: string, p: string) => {
    const key = `${repo}\0${p}`;
    if (!peaksOf.has(key)) peaksOf.set(key, readPeaks(repo, p));
    return peaksOf.get(key)!;
  };
  return capacityFor({
    totalBytes: machineMemoryProbe.totalBytes(),
    maxWatchers,
    heapMb: projectHeapMb(root, project),
    needPeaks: () => peaks(repoOf(root), project),
    peaksOf: (w) => peaks(w.repo ?? repoOf(w.root), w.project),
    learnedP95s: learnedSizes().flatMap((l) => (l.warm && l.p95Bytes ? [l.p95Bytes] : [])),
    measure: (w) => {
      table ??= procTable();
      return table.size ? treeRssBytes(w.pid, table) : null;
    },
    watchers: listWatchers,
    memory: machineMemoryProbe.read,
    platform: machineMemoryProbe.platform,
  });
}

/**
 * A watcher asked within this long is never stopped to make room. On
 * 2026-11-24 the median victim had been asked 7 minutes before, and 30% of
 * all starts rebuilt a program evicted from the same tree a median 6 minutes
 * earlier (ct-100924): the session using it simply asked again. An ask that
 * cannot fit without one waits in the queue instead.
 */
export const RECENT_ASK_MS = 15 * 60_000;
/**
 * How long the first ask in line waits on that protection, counted from when
 * it joined the queue (queued_at, kept across asks that gave up and asked
 * again), not from when it reached the front. Past it, the head stops the
 * least recently asked watcher that predates it rather than wait out a
 * machine of recently asked ones: an unbounded wait ended in exit 75, which
 * fails a ship's check. Watchers asked since it joined give way only when the
 * older ones cannot make room, since small projects asked again and again
 * never age (ct-113914). Under QUEUE_WAIT_MS, so a single ask never times out on it.
 */
export const HEAD_PATIENCE_MS = 90_000;

/**
 * Stop watchers until one more fits, the fewest it takes: watchers between
 * passes first, then passes nobody waits on, and within each the oldest one
 * whose stopping alone makes room, else the one that frees the most. Watchers
 * in `protect` (the programs the same `cast check` run already asked for) go
 * last: stopping one only to rebuild it on that run's next ask is pure waste.
 * A watcher asked within RECENT_ASK_MS is never stopped, unless the asker
 * has been in line since `queuedAt` for HEAD_PATIENCE_MS. Then a watcher last
 * asked before that, or one of the asker's own idle programs, gives way first,
 * and one asked since only when those cannot make room. A pass someone is
 * waiting on is never stopped. Returns what was stopped, or null when it
 * cannot fit without stopping a wanted pass or a recent ask (nothing is
 * stopped then). A watcher's state file goes with it, so a later ask for that
 * project starts a fresh one.
 */
export function makeRoom(capacity: number | Capacity, kill: (pid: number) => void = (pid) => process.kill(pid, "SIGTERM"), now = Date.now(), protect: ReadonlySet<string> = new Set(), evict = true, queuedAt = now): Array<WatchState & { dir: string }> | null {
  const cap: Capacity = typeof capacity === "number" ? { maxWatchers: capacity } : capacity;
  // Stopping watchers for a project the machine cannot hold even with all of them stopped only loses their programs.
  if (shortOfMemory(cap.floor)) return null;
  const askedAt = (w: WatchState) => w.askedAt ?? w.startedAt;
  const byAsk = (a: WatchState, b: WatchState) => askedAt(a) - askedAt(b);
  const live = listWatchers();
  const holds = new Map(live.map((w) => [w.dir, cap.budgetBytes === undefined ? 0 : cap.holdOf?.(w) ?? 0]));
  const fits = (rest: Array<WatchState & { dir: string }>) =>
    rest.length < cap.maxWatchers && (cap.budgetBytes === undefined || (cap.strict
      ? rest.reduce((a, w) => a + holds.get(w.dir)!, 0) + (cap.needBytes ?? 0) <= cap.budgetBytes
      : fitsBudget(rest.map((w) => holds.get(w.dir)!), cap.needBytes ?? 0, cap.budgetBytes)));
  const patient = now - queuedAt >= HEAD_PATIENCE_MS;
  // The asker's own idle programs give way once it is patient, whenever it asked them: its place in line outlives
  // the asks that gave up, so each retry re-asks them after queuedAt, and the rule alone would keep them forever
  // (a change's Check failed unjudged five times on one host while its own answered watchers held web's room).
  const stale = live.filter((w) => now - askedAt(w) >= RECENT_ASK_MS || (patient && (askedAt(w) < queuedAt || (protect.has(w.dir) && !w.inProgress))));
  // A patient head that the stale watchers cannot make room for stops recently asked ones too, after every stale one.
  // Small projects asked again and again never go stale, so under memory pressure, where a new watcher only replaces
  // others, a big one (web needing 10 GB beside 7.4 GB of small watchers) otherwise waited forever (ct-113914).
  const recent = patient ? live.filter((w) => !stale.includes(w)) : [];
  // Tiers in the order they give way; each is oldest ask first.
  const inTiers = [
    (w: WatchState & { dir: string }) => !protect.has(w.dir) && !w.inProgress,
    (w: WatchState & { dir: string }) => !protect.has(w.dir) && w.inProgress && !isWanted(w, now),
    (w: WatchState & { dir: string }) => protect.has(w.dir) && !w.inProgress,
    (w: WatchState & { dir: string }) => protect.has(w.dir) && w.inProgress && !isWanted(w, now),
  ];
  const tiers = [stale, recent].flatMap((set) => inTiers.map((inTier) => set.filter(inTier).sort(byAsk)));
  const victims: Array<WatchState & { dir: string }> = [];
  let rest = live;
  while (!fits(rest)) {
    const pool = evict ? tiers.map((t) => t.filter((w) => !victims.includes(w))).find((t) => t.length) : undefined;
    if (!pool) return null;
    const next = pool.find((w) => fits(rest.filter((r) => r !== w))) ?? pool.reduce((a, w) => (holds.get(w.dir)! > holds.get(a.dir)! ? w : a));
    victims.push(next);
    rest = rest.filter((w) => w !== next);
  }
  const held = [...holds.values()].reduce((a, b) => a + b, 0);
  const why = cap.budgetBytes === undefined ? `cap ${cap.maxWatchers}` : `cap ${cap.maxWatchers}, ${fmtGb(held)} reserved of ${fmtGb(cap.budgetBytes)}${cap.pressure ? " under memory pressure" : ""}, need ${fmtGb(cap.needBytes ?? 0)}`;
  // A successor may already hold a victim's dir (a --fresh restart): then the room counted is not there, and nothing is stopped.
  if (victims.some((v) => readWatchState(v.dir)?.pid !== v.pid)) return null;
  for (const victim of victims) {
    try {
      fs.appendFileSync(logPath(victim.dir), `${EVICTED_LINE} (${why})\n`);
    } catch {}
    try {
      kill(victim.pid);
    } catch {}
    removeOwnState(victim.dir, victim.pid);
    // The bracketed tail is for the next audit: how fresh the victim was, and what stopping it freed, exactly.
    const askedS = Math.round((now - askedAt(victim)) / 1000);
    logWatcherEvent("evict", victim, `asked ${Math.round(askedS / 60)}m ago, ${live.length} live, ${why}${cap.budgetBytes === undefined ? "" : `, frees ${fmtGb(holds.get(victim.dir)!)}`} [asked_s=${askedS} frees_bytes=${holds.get(victim.dir)!}]`);
  }
  return victims;
}

// ---------------------------------------------------------------------------
// Cold builds: first passes, the expensive part, run a few at a time
// ---------------------------------------------------------------------------

/**
 * After a reboot every resumed session asked at once and 16 watchers built
 * cold together: 51 GB, load 234 on 18 cores, fseventsd at 190% (2026-11-21).
 * Memory admitted them all because it was free at that instant. So a new
 * watcher also waits for a cold-build slot: one per 6 cores, 1 to 3, unless
 * CAST_CHECK_COLD_BUILDS sets it.
 */
export const COLD_BUILDS_ENV = "CAST_CHECK_COLD_BUILDS";
/** A project past this (its learned p95) builds as two. */
export const BIG_BUILD_BYTES = 8 * 2 ** 30;

export function coldBuildCap(cores = os.availableParallelism?.() ?? os.cpus().length, env: NodeJS.ProcessEnv = process.env): number {
  const set = parseInt(env[COLD_BUILDS_ENV] ?? "", 10);
  if (Number.isInteger(set) && set >= 1) return set;
  return Math.max(1, Math.min(3, Math.floor(cores / 6)));
}

/**
 * Whether one more cold build fits beside the running ones, each given as its
 * project's learned p95 (null: not measured). A big project counts as two.
 * One always runs on a machine building nothing, however big.
 */
export function coldBuildsFit(running: Array<number | null>, need: number | null, cap: number): boolean {
  const weight = (p95: number | null) => (p95 !== null && p95 > BIG_BUILD_BYTES ? 2 : 1);
  return running.length === 0 || running.reduce((a: number, p) => a + weight(p), 0) + weight(need) <= cap;
}

/** A watcher still on its first pass. finishedAt: watchers from before firstFinishedAt existed. A bun run is counted in its own pool. */
export const isColdBuild = (w: WatchState): boolean => !w.checker && !(w.firstFinishedAt ?? w.finishedAt);

/**
 * bun check runs (checkBun.ts) have a pool of their own: each takes seconds,
 * four threads and one to three gigabytes, so waiting behind tsc first passes
 * that take minutes would cost more than the run. One per four cores, 1 to 4,
 * unless CAST_CHECK_BUN_RUNS sets it; memory admits them as it does watchers.
 */
export const BUN_RUNS_ENV = "CAST_CHECK_BUN_RUNS";
export const isBunRun = (w: WatchState): boolean => w.checker === "bun";

/**
 * Whether one more bun run fits: under the run cap, and, beside other runs,
 * in the memory the machine has free now. A run never stops a watcher to make
 * room: it frees its memory in seconds, and a stopped watcher rebuilds its
 * whole program on its next ask. The first run always starts, as the first
 * watcher does, or a loaded machine would never check.
 */
export function bunRunFits(runs: number, cap: number, needBytes: number, memory: MachineMemory | null, totalBytes = os.totalmem()): boolean {
  if (runs >= cap) return false;
  if (runs === 0 || !memory) return true;
  return !underPressure(memory, totalBytes) && memory.availableBytes - memoryMarginBytes(totalBytes) >= needBytes;
}

export function bunRunCap(cores = os.availableParallelism?.() ?? os.cpus().length, env: NodeJS.ProcessEnv = process.env): number {
  const set = parseInt(env[BUN_RUNS_ENV] ?? "", 10);
  if (Number.isInteger(set) && set >= 1) return set;
  return Math.max(1, Math.min(4, Math.floor(cores / 4)));
}

/** A project's learned p95, or null while none is known. */
export function learnedP95(repo: string, project: string): number | null {
  const usable = usablePeaks(readPeaks(repo, project));
  return usable.length ? percentile(usable, 95) : null;
}

/** The live watchers still on their first pass, by their projects' learned p95. */
export function runningColdBuilds(live = listWatchers()): Array<number | null> {
  return live.filter(isColdBuild).map((w) => learnedP95(w.repo ?? repoOf(w.root), w.project));
}

// ---------------------------------------------------------------------------
// The slot queue: asks that need a new watcher wait their turn, by rank, then oldest first
// ---------------------------------------------------------------------------

export const queueDir = (): string => path.join(checkHome(), "queue");
const BEHIND_CHECK_MS = 5_000;
/**
 * How long one try for capacity.lock lasts before the ask lets go of its program's start.lock and tries again. With the
 * longest start (5 s for the old job, 30 s for the new watcher) it stays under the 75 s another ask for the same
 * program waits for that start.lock.
 */
const CAPACITY_TRY_MS = 15_000;
/** The longest an ask waits in the queue before it exits 75 (ask again; it keeps its place for QUEUE_PLACE_MS). */
export const QUEUE_WAIT_MS = 3 * 60_000;

/** Where an ask stood when it stopped waiting for a first pass to end. */
export const lineWords = (project: string, ahead: number, since: number): string =>
  `${project} is ${ahead > 0 ? `behind ${ahead} other${ahead === 1 ? "" : "s"}` : "first"} in line for a typecheck slot, waiting since ${new Date(since).toISOString().slice(11, 16)} UTC`;

/** A capacity that also sets aside room for the ask first in line: its memory and its watcher slot. */
function withHeadNeed(cap: Capacity, headNeed: number): Capacity {
  return { maxWatchers: cap.maxWatchers - 1, budgetBytes: cap.budgetBytes, needBytes: (cap.needBytes ?? 0) + headNeed, holdOf: cap.holdOf, pressure: cap.pressure, strict: true, floor: cap.floor };
}

interface QueueTicket {
  pid: number;
  root: string;
  project: string;
  at: number;
  /** The session that asked (CODECAST_CONVERSATION_ID), whose rank orders the ticket. */
  conversation?: string;
  file: string;
}

/**
 * Where the daemon keeps the work-queue rank of each session on this machine
 * (convex machineResources.report's `ranks`, by conversation id).
 */
export const ranksPath = (): string => path.join(checkHome(), "ranks.json");
/** Ranks older than this come from a daemon that stopped reporting: the queue goes back to oldest first. */
export const RANKS_STALE_MS = 10 * 60_000;

/** The ranks the daemon last wrote, or null when there are none, they are stale, or the file cannot be read. */
export function readRanks(now = Date.now()): Map<string, number> | null {
  try {
    const f = JSON.parse(fs.readFileSync(ranksPath(), "utf-8")) as { at?: unknown; ranks?: unknown };
    if (typeof f.at !== "number" || now - f.at > RANKS_STALE_MS || !f.ranks || typeof f.ranks !== "object") return null;
    return new Map(Object.entries(f.ranks as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
  } catch {
    return null;
  }
}

/**
 * The daemon's write after an accepted resource report: the ranks the server
 * handed back, or none (the work_queue feature off, or a server that sends
 * none), which puts the queue back to oldest first. Written whole and
 * renamed into place, so an asker never reads half a file.
 */
export function writeRanks(ranks: Record<string, number> | undefined, now = Date.now()): void {
  const file = ranksPath();
  if (!ranks) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: now, ranks }));
  fs.renameSync(tmp, file);
}

/**
 * Live tickets in the order they are served: an asking session with a rank
 * first, lower rank first, then by when each joined. With no ranks (none
 * written, stale or unreadable) that is oldest first. A ticket whose asker
 * died is cleared.
 */
export function listQueue(ranks: Map<string, number> | null = readRanks()): QueueTicket[] {
  const dir = queueDir();
  if (!fs.existsSync(dir)) return [];
  const out: QueueTicket[] = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      const t = JSON.parse(fs.readFileSync(file, "utf-8")) as Omit<QueueTicket, "file">;
      if (isPidAlive(t.pid)) out.push({ ...t, file });
      else fs.rmSync(file, { force: true });
    } catch {}
  }
  const rankOf = (t: QueueTicket) => (t.conversation ? ranks?.get(t.conversation) : undefined) ?? Infinity;
  // Two unranked tickets give Infinity - Infinity, NaN, which falls through to arrival.
  return out.sort((a, b) => rankOf(a) - rankOf(b) || a.at - b.at || a.file.localeCompare(b.file));
}

/** The asks waiting here, in served order, as the machine's resource report carries them. */
export function waitingJobs(): Array<{ kind: "typecheck"; project: string; conversationId?: string; at: number }> {
  return listQueue().slice(0, WAITING_JOBS_LIMIT).map((t) => ({ kind: "typecheck", project: t.project.slice(0, 120), ...(t.conversation && t.conversation.length <= 64 ? { conversationId: t.conversation } : {}), at: t.at }));
}

/** How long a program keeps its place in the queue across asks that gave up and asked again: past the 3 hours a change's Check may wait, so the longest waiter never goes to the back. */
export const QUEUE_PLACE_MS = 4 * 60 * 60_000;
const queuedAtPath = (dir: string): string => path.join(dir, "queued_at");

/** When this program first joined the queue, so a re-ask keeps its place rather than going to the back. */
function queuePlace(dir: string, now = Date.now()): number {
  try {
    const at = parseInt(fs.readFileSync(queuedAtPath(dir), "utf-8"), 10);
    if (at && now - at < QUEUE_PLACE_MS) return at;
  } catch {}
  fs.writeFileSync(queuedAtPath(dir), String(now));
  return now;
}

/**
 * One check's programs take their places in line together, when it starts: each used to join only once its turn within
 * the check came, behind every check that had started since, so with the slots always taken all checks finished late
 * together instead of one after the other (ct-120092).
 */
export function takePlaces(dirs: string[], now = Date.now()): void {
  for (const dir of dirs) { fs.mkdirSync(dir, { recursive: true }); queuePlace(dir, now); }
}

/** Give up the place of a program that has its verdict, from here or from a host. */
export const leavePlace = (dir: string): void => fs.rmSync(queuedAtPath(dir), { force: true });

/**
 * Who holds the watchers a full queue waits on, for the run record: a pass someone is asking for, a pass nobody waits
 * on any more, an idle watcher, and of those the ones nobody has asked in RECENT_ASK_MS, which the first in line may
 * stop at once. A run record is all that is left of a full machine, and "its queue stayed full" could not say whether
 * it was busy or only occupied (ct-114347, Dec 21: 21 watchers).
 */
export function liveWords(live: Array<Pick<WatchState, "inProgress" | "askedAt" | "startedAt" | "root">>, now = Date.now()): string {
  const building = live.filter((w) => w.inProgress);
  const wanted = building.filter((w) => isWanted(w, now));
  const idle = live.filter((w) => !w.inProgress);
  const old = idle.filter((w) => now - (w.askedAt ?? w.startedAt) >= RECENT_ASK_MS);
  const trees = new Set(live.map((w) => w.root)).size;
  return `${live.length} live watcher${live.length === 1 ? "" : "s"} in ${trees} tree${trees === 1 ? "" : "s"}: ${wanted.length} mid-pass for an ask, ${building.length - wanted.length} mid-pass with nobody waiting, ${idle.length} idle (${old.length} not asked in ${RECENT_ASK_MS / 60_000} min)`;
}

/** Start the project's watcher and wait until it is up. The caller holds its start.lock and capacity.lock, and `mayStart` is asked last. */
async function bringUp(
  target: CheckProject,
  root: string,
  opts: { start: WatcherStarter; note: (line: string) => void; isUp?: () => boolean; startNote?: string; bunRun?: boolean },
  mayStart: () => boolean = () => true,
): Promise<void> {
  const project = target.name;
  const dir = watchDir(root, project);
  const logFrom = (() => { try { return fs.statSync(logPath(dir)).size; } catch { return 0; } })();
  // A job still running under this label (a watcher just evicted, still on its way out) would make launchd
  // leave the start alone, and the ask would wait for a watcher that never comes.
  const label = watcherLabel(dir);
  // A bun run unloads its job on the way out with a detached call that can land after the next run's start
  // under the same label and kill it, so a run also waits for that unload (a job killed outright stays
  // loaded; the start reloads it after the wait).
  for (const settle = Date.now() + 5_000; Date.now() < settle && (opts.bunRun ? launchdHolds(label) !== "gone" : launchdHolds(label) === "running"); ) await sleep(250);
  if (!mayStart()) throw new CheckFailure(`the ${project} typecheck was stopped while it was queued`, "busy");
  opts.start(root, target);
  logWatcherEvent("start", { project, root });
  fs.rmSync(queuedAtPath(dir), { force: true });
  opts.note(opts.startNote ?? `starting the ${project} typecheck watcher for ${root} (first pass builds the whole program; later asks take seconds)`);
  const deadline = Date.now() + 30_000;
  const live = opts.isUp ?? (() => { const s = readWatchState(dir); return !!s && isPidAlive(s.pid); });
  while (Date.now() < deadline && !live()) await sleep(200);
  if (!live()) throw withRoomNow(watcherDeath(project, dir, "did not start", logFrom), root, project);
}

/**
 * Memory the watchers on their first pass are still going to take: what each is expected to reach less what it holds
 * now. The machine's free memory still counts it as free, so without this two programs started seconds apart would
 * each be let into the same room.
 */
function unclaimedBytes(live: Array<WatchState & { dir: string }>, holdOf: (w: WatchState & { dir: string }) => number, table: ProcTable): number {
  return live.filter(isColdBuild).reduce((a, w) => a + Math.max(0, holdOf(w) - (table.size ? treeRssBytes(w.pid, table) ?? 0 : 0)), 0);
}

/**
 * Whether one more first pass of `project` fits in what the machine has to spare: nobody waits in the queue, a
 * cold-build slot is free, and its memory fits beside every live watcher with nothing stopped for it.
 */
function spareRoom(root: string, project: string): boolean {
  if (listQueue().length) return false;
  const live = listWatchers();
  if (!coldBuildsFit(runningColdBuilds(live), learnedP95(repoOf(root), project), coldBuildCap())) return false;
  const table = procTable();
  const cap = machineCapacity(root, project, undefined, table);
  const need = cap.needBytes ?? 0;
  if (cap.memory && need + unclaimedBytes(live, cap.holdOf!, table) > cap.memory.availableBytes - memoryMarginBytes(machineMemoryProbe.totalBytes())) return false;
  return makeRoom({ maxWatchers: cap.maxWatchers, budgetBytes: cap.budgetBytes, needBytes: need, holdOf: cap.holdOf, strict: true, floor: cap.floor }, () => {}, Date.now(), undefined, false) !== null;
}

/**
 * Start the project's watcher beside others this ask already runs (checkSideBySide.ts), when the machine has the room
 * to spare. It takes no place in the queue, stops nothing, and starts nothing once anybody waits. Returns whether it
 * started; false leaves the program to its turn.
 */
export async function startIfSpare(target: CheckProject, root: string, opts: { start: WatcherStarter; note: (line: string) => void }): Promise<boolean> {
  if (!spareRoom(root, target.name)) return false;
  const dir = watchDir(root, target.name);
  fs.mkdirSync(dir, { recursive: true });
  const release: Array<() => void> = [];
  try {
    release.push(await lockFor(path.join(dir, "start.lock"), { describe: `cast check ${target.name}`, waitMs: 1_000 }));
    release.push(await lockFor(path.join(checkHome(), "capacity.lock"), { describe: "cast check watcher start", waitMs: 1_000 }));
    // Again under the lock every start takes: the room, and an asker that joined the queue since.
    const state = readWatchState(dir);
    if ((state && isPidAlive(state.pid)) || !spareRoom(root, target.name)) return false;
    await bringUp(target, root, opts);
    return true;
  } catch (err) {
    // A lock somebody has is a slot to try again. A watcher that did not come up is not: true sends the program to its
    // own ask, which starts it again and reports how it fails, where false would start it anew at every offer.
    if (err instanceof CheckFailure) return err.kind !== "locked";
    throw err;
  } finally {
    for (const r of release.reverse()) r();
  }
}

/**
 * Start the project's watcher once a slot is free and every earlier ask has
 * had its turn. An ask for a project whose watcher another asker started
 * meanwhile leaves the queue and rides that watcher. Returns whether this
 * call started it.
 */
export async function startWhenSlotFrees(
  target: CheckProject,
  root: string,
  opts: {
    start: WatcherStarter; note: (line: string) => void; kill: (pid: number) => void; maxWatchers?: number; deadline: number; protect?: ReadonlySet<string>; queueWaitMs?: number; capacityTryMs?: number;
    /** Whether what `start` started is up; by default, a live watcher in the state file. A bun run (checkBun.ts) can finish before an ask sees it live. */
    isUp?: () => boolean;
    /** The line noted on starting, in place of the watcher's. */
    startNote?: string;
    /** A bun check run: it waits for a bun-run slot instead of a cold-build one. */
    bunRun?: boolean;
    /** The asking session, whose rank orders its ticket; by default CODECAST_CONVERSATION_ID. */
    conversation?: string;
    /**
     * The caller can wait (the change flow's Check): once this program has waited out one ask, so the hosts were tried,
     * it stays in line until `deadline` while first passes are what it waits for. A place in line counts only while an
     * ask stands in it, and a program that needs both slots never got them within QUEUE_WAIT_MS of passes that take 3 to
     * 6 minutes: small ones took each slot that freed between its asks (ct-120092, web on Linux B, 35 min in 4 asks).
     */
    patient?: boolean;
  },
): Promise<boolean> {
  const project = target.name;
  const dir = watchDir(root, project);
  // A project this machine can never hold is told so at once, rather than queued for memory that cannot come.
  if (!opts.bunRun && opts.maxWatchers === undefined) {
    const floor = machineCapacity(root, project).floor;
    if (floor && neverFits(floor)) throw new CheckFailure(neverFitsWords(project, floor), "no-room", { never: true });
  }
  // A caller's own count (tests) is a count alone; otherwise memory admits, under the machine's count.
  const capacity = (): Capacity => (opts.maxWatchers !== undefined ? { maxWatchers: opts.maxWatchers } : machineCapacity(root, project));
  // A queued ask answers within a few minutes, as 75 with a hint, rather than outlive the caller's own timeout.
  const queueDeadline = Math.min(opts.deadline, Date.now() + (opts.queueWaitMs ?? QUEUE_WAIT_MS));
  let cap: Capacity | null = null;
  fs.mkdirSync(queueDir(), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const at = queuePlace(dir);
  const staying = !!opts.patient && Date.now() - at >= (opts.queueWaitMs ?? QUEUE_WAIT_MS);
  const file = path.join(queueDir(), `${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
  const conversation = opts.conversation ?? (process.env.CODECAST_CONVERSATION_ID || undefined);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, root, project, at, ...(conversation ? { conversation } : {}) }));
  let lastNote = "";
  let lastBehindCheck = 0;
  const coldCap = opts.bunRun ? bunRunCap() : coldBuildCap();
  const need = learnedP95(repoOf(root), project);
  const slots = opts.bunRun ? "bun check run" : "cold build";
  /** A bun run last waited for memory, not for a slot. */
  let bunShort = false;
  /** Cold builds this ask last waited for; 0 when a slot was free or it waits only on the first in line. */
  let coldRunning = 0;
  /** As the first in line: the machine could not hold this project even with every watcher stopped. */
  let short: MemoryFloor | null = null;
  const queuedSince = Date.now();
  // Whoever asked for this check may stop it while it only waits here, and not once it starts (stationQueue.ts).
  const leaveQueue = queueMark.wait();
  /** Why this ask's last try could not take a lock other asks were using; null when it took them. */
  let lockedOut: string | null = null;
  // Another ask having a lock is one more thing to wait in line for, up to the queue's deadline. One start after another
  // on a loaded host kept capacity.lock past a single 60 s wait, and that ended a landing (ct-116828). A lock file that
  // cannot be created at all ends the ask at once.
  const lockInQueue = async (file: string, describe: string, waitMs: number): Promise<(() => void) | null> => {
    try {
      return await lockFor(file, { describe, waitMs });
    } catch (err) {
      if (!(err instanceof CheckFailure) || err.kind !== "locked") throw err;
      lockedOut = err.message;
      return null;
    }
  };
  /** When this ask stops waiting. First passes end, so a caller that can wait outstays them; memory may never free. */
  const waitsUntil = () => (staying && coldRunning && !short ? opts.deadline : queueDeadline);
  const endPastDeadline = () => {
    if (Date.now() <= waitsUntil()) return;
    const waited = Math.round((Date.now() - queuedSince) / 1000);
    if (short) throw new CheckFailure(`this machine could not check ${project}: after ${waited}s in the queue, ${floorWords(project, short)}`, "no-room");
    const why = lockedOut ? `other asks kept the lock it needs to start (${lockedOut})`
      : coldRunning ? `${coldRunning} ${slots}${coldRunning === 1 ? " is" : "s are"} still running (${coldCap} at a time on this machine)`
      : bunShort ? "the machine has not had the memory it needs free beside the bun check runs in flight"
      : `the live watchers hold passes someone is waiting on or were asked in the last ${RECENT_ASK_MS / 60_000} min`;
    throw new CheckFailure(`the ${project} typecheck is still queued after ${waited}s: ${why}`, "busy", { live: liveWords(listWatchers()), ...(coldRunning && !lockedOut ? { line: lineWords(project, listQueue().findIndex((t) => t.file === file), at) } : {}) });
  };
  try {
    for (;;) {
      // Every wait inside the queue is bounded by the queue's own deadline, so it answers on time.
      const left = () => Math.max(1_000, waitsUntil() - Date.now());
      short = null;
      lockedOut = null;
      const release = await lockInQueue(path.join(dir, "start.lock"), `cast check ${project}`, left());
      if (!release) {
        endPastDeadline();
        continue;
      }
      try {
        const state = readWatchState(dir);
        if (state && isPidAlive(state.pid)) {
          fs.rmSync(queuedAtPath(dir), { force: true });
          return false;
        }
        let queue = listQueue();
        let ahead = queue.findIndex((t) => t.file === file);
        // A first pass starts only with a cold-build slot free; one behind the first in line also leaves the first's.
        // A bun run waits for a run slot and for memory as the machine has it now (bunRunFits), and stops nothing.
        const bunRoom = (): boolean => {
          const runs = listWatchers().filter(isBunRun).length;
          coldRunning = runs >= coldCap ? runs : 0;
          const fits = bunRunFits(runs, coldCap, opts.maxWatchers !== undefined ? 0 : machineCapacity(root, `${project}.bun-check`).needBytes ?? 0, opts.maxWatchers !== undefined ? null : machineMemoryProbe.read());
          bunShort = !fits && !coldRunning;
          return fits;
        };
        const coldSlotFree = (): boolean => {
          const running = runningColdBuilds();
          const head = ahead > 0 ? [learnedP95(repoOf(queue[0]!.root), queue[0]!.project)] : [];
          const free = coldBuildsFit([...running, ...head], need, coldCap);
          coldRunning = free ? 0 : running.length;
          return free;
        };
        // The first in line may stop idle watchers to make room. One further back starts only if it fits as things are
        // with the first's need also set aside, so a big program waiting on a busy machine neither holds up a small one
        // that fits now nor is starved by them. It checks without a lock, every few seconds, and locks only to start.
        const fitsBehind = (): boolean => {
          if (Date.now() - lastBehindCheck < BEHIND_CHECK_MS) return false;
          lastBehindCheck = Date.now();
          if (opts.bunRun) return bunRoom();
          const head = queue[0];
          if (!head || opts.maxWatchers !== undefined || !coldSlotFree()) return false;
          return makeRoom(withHeadNeed(capacity(), machineCapacity(head.root, head.project).needBytes ?? 0), () => {}, Date.now(), opts.protect, false) !== null;
        };
        if (ahead === 0 || (ahead > 0 && fitsBehind())) {
          // Held until the new watcher is up: other asks count it by the state file it writes then, and one that looked
          // sooner would take the same slot and the same memory.
          const releaseCapacity = await lockInQueue(path.join(checkHome(), "capacity.lock"), "cast check watcher start", Math.min(opts.capacityTryMs ?? CAPACITY_TRY_MS, left()));
          if (releaseCapacity) try {
            // The order again, under the lock every start takes: ranks.json may have changed since the read above, and
            // two asks that each read themselves first in line must not both start as the first.
            queue = listQueue();
            ahead = queue.findIndex((t) => t.file === file);
            cap = capacity();
            short = !opts.bunRun && shortOfMemory(cap.floor) ? cap.floor! : null;
            // Under the lock, so two asks cannot both take the last cold-build slot. A running first pass is never
            // stopped for another: the ask waits for one to finish.
            const evicted = opts.bunRun ? (bunRoom() ? [] : null) : coldSlotFree() ? makeRoom(ahead === 0 ? cap : withHeadNeed(cap, machineCapacity(queue[0]!.root, queue[0]!.project).needBytes ?? 0), opts.kill, Date.now(), opts.protect, ahead === 0, at) : null;
            if (evicted) {
              const limit = cap.budgetBytes === undefined ? `under ${cap.maxWatchers} watchers` : `within the ${fmtGb(cap.budgetBytes)} typecheck watchers share`;
              for (const w of evicted) opts.note(`stopped the ${w.project} watcher for ${w.root} (${w.inProgress ? "a pass nobody waits on" : "idle"}, asked ${Math.round((Date.now() - (w.askedAt ?? w.startedAt)) / 60_000)}m ago) to stay ${limit} on this machine`);
              const small = thisMachineTooSmall(root);
              if (small) opts.note(small);
              await bringUp(target, root, opts, leaveQueue);
              return true;
            }
          } finally {
            releaseCapacity();
          }
        }
        if (`${ahead}:${coldRunning}:${bunShort}:${!!short}:${!!lockedOut}` !== lastNote) {
          lastNote = `${ahead}:${coldRunning}:${bunShort}:${!!short}:${!!lockedOut}`;
          const live = listWatchers();
          const busy = live.map((w) => w.project).join(", ");
          if (ahead !== 0) cap = capacity();
          cap ??= capacity();
          // Name what actually blocks it: every slot taken, or memory.
          const room = cap.budgetBytes === undefined || live.length >= cap.maxWatchers ? `the ${cap.maxWatchers} typecheck slot${cap.maxWatchers === 1 ? "" : "s"}` : `typecheck memory (needs ${fmtGb(cap.needBytes ?? 0)} of ${fmtGb(cap.budgetBytes)})`;
          const cold = `waiting for ${coldRunning} ${slots}${coldRunning === 1 ? "" : "s"} to finish (${coldCap} ${opts.bunRun ? "" : `first pass${coldCap === 1 ? "" : "es"} `}at a time on this machine)`;
          opts.note(lockedOut
            ? `queued: other asks are starting watchers, one at a time (${lockedOut}); trying again`
            : short && ahead === 0 && !coldRunning
            ? `queued for memory: ${floorWords(project, short)}; starting when memory frees, or after ${waitWords(queueDeadline - queuedSince)} exiting 2, this machine could not check (cast queue lists them)`
            : bunShort
            ? `queued: the machine has less memory free than the ${project} bun check needs beside the runs in flight; starting when it does (cast queue lists them)`
            : coldRunning && ahead === 0
            ? `queued: ${cold}; starting when one does (cast queue lists them)`
            : coldRunning
            ? `queued: ${ahead} ask${ahead === 1 ? "" : "s"} ahead, ${cold} (cast queue lists them)`
            : ahead === 0
            ? `queued for ${room}: the live watchers hold passes someone is waiting on or were asked in the last ${RECENT_ASK_MS / 60_000} min (${busy}); starting when one frees, or after ${QUEUE_WAIT_MS / 60_000} min exiting 75 to ask again (cast queue lists them)`
            : `queued: ${ahead} ask${ahead === 1 ? "" : "s"} ahead for ${room} (${busy ? `${busy}; ` : ""}cast queue lists them)`);
        }
      } finally {
        release();
      }
      endPastDeadline();
      await sleep(1_000);
    }
  } finally {
    leaveQueue();
    fs.rmSync(file, { force: true });
  }
}
