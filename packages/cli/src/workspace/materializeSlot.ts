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

import { takeMachineSlot } from "../machineSlot.js";

export async function materializing<T>(what: string, make: () => Promise<T>): Promise<T> {
  const slot = await takeMachineSlot("materialize", {
    what,
    signals: false,
    onWait: (why) => process.stderr.write(`waiting to make ${what}: ${why}; it starts in turn when one frees (cast slot ls lists them)\n`),
  });
  if (!slot.release) throw new Error(`could not make ${what}: ${slot.why}`);
  try {
    return await make();
  } finally {
    slot.release();
  }
}
