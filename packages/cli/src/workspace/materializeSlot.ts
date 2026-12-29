/**
 * One place in this machine's materialize slot (machineCaps.ts, default 2) for the span of making something: a
 * checkout and its setup install are tens of thousands of small writes, and six at once pinned a 3,000 IOPS volume
 * while two on a Mac froze the daemon's own renames for seconds (Dec 14). Every process that makes a worktree here
 * (cast ws acquire, a line run's tree, a merge scratch tree, the warm pool, the daemon) comes through
 * workspace/lifecycle.ts, which makes its checkouts, copies and installs inside this, so the cap holds across all of
 * them. Waiters start in turn, and one that waits says so once on stderr. A holder that dies frees its place
 * (lockFile.ts acquireFileSlot). No signal handlers: a flow runner's own must run first, and the exit listener and the
 * dead-pid reclaim give the place back.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { takeMachineSlot } from "../machineSlot.js";

/** When every making inside a `makingWithin` must have its place by; Infinity inside a `makingFirst`. */
const deadline = new AsyncLocalStorage<number>();

/** A making that ran out of the wait `makingWithin` gave it. Its message leads with what the machine lacked: `device
 *  short of memory`, or `device busy` when every place was held with memory to spare. */
export class NoRoomToMake extends Error {}

/**
 * Run `run` with every making inside it waiting at most `ms` in all, from now, then failing with NoRoomToMake. A deploy
 * step takes this (deployAtCommit.ts): queued behind a machine short of memory it sat out its whole 90-minute Send
 * (dp-5768, Dec 15), where failing in minutes lets its target go out from another machine. A making inside it also
 * takes the place kept beyond the cap and waits ahead of other makers, since change runs holding every place once
 * failed a release that had memory to spare (dp-7593, Dec 20). Anything else that makes a tree (cast ws acquire, a
 * line run's tree, the warm pool) waits its turn however long, as before.
 */
export function makingWithin<T>(ms: number, run: () => Promise<T>): Promise<T> {
  return deadline.run(Date.now() + ms, run);
}

/**
 * Run `run` with every making inside it ahead of other makers, in the place kept beyond the cap too, and waiting however
 * long: a landing's tree (mergeScratch.ts), made while it holds the repository's lease. On 2026-12-29 one waited over 28
 * minutes for a place behind other sessions' worktrees, with 24 landings waiting behind it.
 */
export function makingFirst<T>(run: () => Promise<T>): Promise<T> {
  return deadline.run(Infinity, run);
}

export async function materializing<T>(what: string, make: () => Promise<T>): Promise<T> {
  const until = deadline.getStore();
  const slot = await takeMachineSlot("materialize", {
    what,
    signals: false,
    setAside: until !== undefined,
    ...(until === undefined || until === Infinity ? {} : { waitMs: Math.max(0, until - Date.now()) }),
    onWait: (why) => process.stderr.write(`waiting to make ${what}: ${why}; it starts in turn when one frees (cast slot ls lists them)\n`),
  });
  if (!slot.release && until !== undefined && until !== Infinity) throw new NoRoomToMake(`${/short of memory/.test(slot.why) ? "device short of memory" : "device busy"}: could not make ${what} in time (${slot.why})`);
  if (!slot.release) throw new Error(`could not make ${what}: ${slot.why}`);
  try {
    return await make();
  } finally {
    slot.release();
  }
}
