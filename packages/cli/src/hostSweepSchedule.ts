// When the daemon's host disk sweep runs (hostDiskSweep.ts): every 6 hours, or
// every 30 minutes while the disk runs short. The last sweep's start is kept in
// a stamp file as well as in memory. With memory alone each daemon started out
// owing a sweep, so it swept at its first health tick: offload-2's daemon was
// stopped from outside 38 times on 2026-12-16 and swept 10 times in under three
// hours, about 6 minutes after each start. A stamp that cannot be read, or that
// lies in the future, counts as no sweep; one that cannot be written still
// spaces this process's sweeps.

import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./fsAtomic.js";

export const HOST_SWEEP_INTERVAL_MS = 6 * 3600_000;
export const HOST_SWEEP_LOW_DISK_SPACING_MS = 30 * 60_000;

export function hostSweepSchedule(configDir: string, file = "host-sweep.json", interval = HOST_SWEEP_INTERVAL_MS) {
  const stamp = path.join(configDir, file);
  let lastHere = 0;
  return {
    /** Whether a sweep is due, given whether the disk runs short. */
    async due(low: boolean, now = Date.now()): Promise<boolean> {
      let at = 0;
      try {
        at = Number(JSON.parse(await fsp.readFile(stamp, "utf-8"))?.at) || 0;
      } catch {}
      const last = Math.max(lastHere, at <= now ? at : 0);
      return now - last >= (low ? HOST_SWEEP_LOW_DISK_SPACING_MS : interval);
    },
    /** Record that a sweep starts now. */
    async mark(now = Date.now()): Promise<void> {
      lastHere = now;
      await writeFileAtomicAsync(stamp, JSON.stringify({ at: now })).catch(() => {});
    },
  };
}
