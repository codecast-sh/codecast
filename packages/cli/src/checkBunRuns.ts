/**
 * How many bun check runs (checkBun.ts) this machine takes at once. They have
 * a pool of their own: each takes seconds, a few threads and one to three
 * gigabytes, so waiting behind tsc first passes that take minutes would cost
 * more than the run. The queue they wait in is checkCapacity.ts's.
 */

import * as os from "node:os";
import { listQueue, machineCapacity } from "./checkCapacity.js";
import { listWatchers, type WatchState } from "./check.js";
import type { BunPin } from "./checkConfig.js";
import { queueHolder } from "./checkPlaces.js";
import { machineMemoryProbe, memoryMarginBytes, procTable, treeRssBytes, underPressure, type MachineMemory } from "./watcherMemory.js";

/** Threads a run on the machine's own bun uses: a check is one of several on a shared machine, never the only thing on it. */
export const BUN_CHECK_THREADS = 4;
/**
 * Threads a run on a pinned bun uses. Most of a program of codecast's is one type its files share (the generated Convex
 * `api`), which more threads do not divide: cli took 57s on one and 43s on four, so the other cores do more for the
 * programs beside it (checkSideBySide.ts).
 */
export const PINNED_BUN_THREADS = 1;
/** The threads each run of a tree uses, by the bun it pins. */
export const bunThreads = (pin: BunPin | null): number => (pin ? PINNED_BUN_THREADS : BUN_CHECK_THREADS);

export const BUN_RUNS_ENV = "CAST_CHECK_BUN_RUNS";
export const isBunRun = (w: WatchState): boolean => w.checker === "bun";
/** The key a project's bun run peaks are learned under, apart from its tsc watcher's: the two compilers need different memory. */
export const bunPeakKey = (project: string): string => `${project}.bun-check`;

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

/** As many runs of this many threads as put one thread on each core, up to 16 threads and 8 runs, unless CAST_CHECK_BUN_RUNS sets it. */
export function bunRunCap(threads: number, cores = os.availableParallelism?.() ?? os.cpus().length, env: NodeJS.ProcessEnv = process.env): number {
  const set = parseInt(env[BUN_RUNS_ENV] ?? "", 10);
  if (Number.isInteger(set) && set >= 1) return set;
  return Math.max(1, Math.min(8, Math.floor(Math.min(16, cores) / threads)));
}

/**
 * Whether the machine has room for one more bun run of `project` now, and when not, how many runs in flight it waits
 * for: they hold the slots, or (`short`) the memory it needs beside them. The memory they have yet to take is not free:
 * several start within seconds of each other, and each holds little until its program is loaded. `head`, the bun run
 * first in line before this one, keeps its slot and its memory: it may take fewer beside it than this one would
 * (bunRunCap).
 */
export function bunRunRoom(root: string, project: string, cap: number, head?: { root: string; project: string; bunRun: number }): { fits: boolean; running: number; short: boolean } {
  const live = listWatchers().filter(isBunRun);
  const runs = live.length + (head ? 1 : 0);
  const slots = head ? Math.min(cap, bunRunCap(head.bunRun)) : cap;
  if (runs >= slots) return { fits: false, running: live.length, short: false };
  const needOf = (tree: string, p: string) => machineCapacity(tree, bunPeakKey(p)).needBytes ?? 0;
  const table = live.length ? procTable() : null;
  const unclaimed = live.reduce((a, w) => a + Math.max(0, needOf(w.root, w.project) - (table?.size ? treeRssBytes(w.pid, table) ?? 0 : 0)), 0);
  const need = needOf(root, project) + (head ? needOf(head.root, head.project) : 0) + unclaimed;
  const fits = bunRunFits(runs, slots, need, machineMemoryProbe.read(), machineMemoryProbe.totalBytes());
  return { fits, running: fits ? 0 : live.length, short: !fits };
}

/** Whether a program of an ask may run in bun beside the ask's others (checkSideBySide.ts): there is room, and nobody else waits for it. */
export const bunRunSpare = (root: string, project: string, threads: number): boolean => !listQueue(undefined, { holder: queueHolder() }).length && bunRunRoom(root, project, bunRunCap(threads)).fits;
