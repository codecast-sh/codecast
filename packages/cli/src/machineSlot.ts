/**
 * Named slots on this machine: at most a few holders of one name at once (its
 * cap in machineCaps.ts MACHINE_SLOTS), and one while the machine is short of
 * memory (never none: pressure that outlasts every holder would starve them all). Each place is a lock held by a live pid (lockFile.ts acquireFileSlot),
 * so a holder that died frees its place on the next try, and a waiter says so
 * in the slot's waiting/ directory for `cast slot ls`. Memory is the machine's
 * own pressure (watcherMemory.ts underPressure: the kernel's level, or swap
 * filling while little is available), never a count of processes: one checked
 * codecast worktree alone holds about 15 GB of typecheck watchers.
 *
 * Callers: a flow station's machine_slot= (workflow/stationSlot.ts) and
 * `cast slot run` (slotCommand.ts).
 */

import { ciPlaces } from "./memoryScope.js";
import * as os from "node:os";
import { acquireFileSlot, listFileSlots, type SlotEntry } from "./lockFile.js";
import { codecastPath } from "./codecastDir.js";
import { MACHINE_SLOTS, machineCap, type MachineCapKey } from "./machineCaps.js";
import { machineMemoryProbe, underPressure } from "./watcherMemory.js";

export const machineSlotDir = (name: string): string => codecastPath("slots", name);

/** Why `name` is not a slot of this machine, or null when it is one. */
export function machineSlotProblem(name: string): string | null {
  return (MACHINE_SLOTS as string[]).includes(name) ? null : `${name} names no machine slot; the slots: ${MACHINE_SLOTS.join(", ")}`;
}

/** How often a waiter reads the machine's memory again (each read is a vm_stat and a sysctl). */
const PRESSURE_RECHECK_MS = 10_000;

export type SlotTaken = { release: () => void } | { release: null; why: string };

/**
 * Take a place in slot `name`, waiting up to `waitMs` (forever when unset).
 * `setAside` may also take the one place kept beyond the cap and waits ahead
 * of every other holder (a deploy's tree: materializeSlot.ts makingWithin).
 * `onWait` hears, once, why it waits; a wait that runs out, or that `stop`
 * gives up, comes back with why instead of a release. The place is also given
 * back when the process exits, and, unless `signals` is false, when it takes
 * a signal (lockFile.ts acquireFileLock re-raises it after).
 */
export async function takeMachineSlot(name: string, opts: { waitMs?: number; what: string; onWait?: (why: string) => void; signals?: boolean; stop?: () => boolean; setAside?: boolean }): Promise<SlotTaken> {
  const cap = machineCap(name as MachineCapKey);
  // One place beyond the cap is set aside for `setAside` holders, who also wait ahead of everyone else. Memory short
  // still leaves one place for all.
  const places = cap + (opts.setAside ? 1 : 0);
  const taken = (verb: string) => `all ${cap} ${name} slots on this machine${opts.setAside ? " and the one kept for deploys" : ""} ${verb} taken`;
  let pressure = false;
  let sharedRoom = Infinity;
  let checkedAt = -Infinity;
  const room = () => {
    if (Date.now() - checkedAt >= PRESSURE_RECHECK_MS) {
      checkedAt = Date.now();
      const memory = machineMemoryProbe.read();
      pressure = !!memory && underPressure(memory, os.totalmem());
    }
    if (name === "local_ci") sharedRoom = ciPlaces();
    return Math.min(sharedRoom, pressure ? 1 : places);
  };
  try {
    const release = await acquireFileSlot(machineSlotDir(name), places, {
      priority: opts.setAside,
      waitMs: opts.waitMs,
      room,
      stop: opts.stop,
      signals: opts.signals,
      describe: `${name} slots`,
      what: opts.what,
      onWait: () => opts.onWait?.(sharedRoom === 0 ? "the shared memory limit has too little room for Local CI" : pressure ? "the machine is short of memory" : taken("are")),
    });
    return { release };
  } catch (err) {
    const message = (err as Error).message;
    return { release: null, why: opts.stop?.() ? "the run ended while it waited" : sharedRoom === 0 ? "the shared memory limit had too little room for Local CI" : pressure ? "the machine stayed short of memory" : /are taken/.test(message) ? taken("stayed") : message };
  }
}

/** Every slot of this machine with its cap, its holders and its waiters, oldest first. */
export function listMachineSlots(): Array<{ name: string; cap: number; running: SlotEntry[]; waiting: SlotEntry[] }> {
  return MACHINE_SLOTS.map((name) => {
    const slots = listFileSlots(machineSlotDir(name));
    return { name, cap: machineCap(name), running: slots.holding, waiting: slots.waiting };
  });
}
