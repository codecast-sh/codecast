import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HOST_SWEEP_INTERVAL_MS, HOST_SWEEP_LOW_DISK_SPACING_MS, hostSweepSchedule } from "./hostSweepSchedule.js";

const MIN = 60_000;
const t0 = Date.parse("2026-12-16T20:00:00Z");
const configDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "host-sweep-schedule-"));

test("a daemon that starts after a sweep waits out the spacing from that sweep, not from its own start (offload-2, 2026-12-16)", async () => {
  const dir = configDir();
  await hostSweepSchedule(dir).mark(t0);
  // The next daemon on the machine, its first health tick 6 minutes in.
  const next = hostSweepSchedule(dir);
  expect(await next.due(false, t0 + 6 * MIN)).toBe(false);
  expect(await next.due(false, t0 + HOST_SWEEP_INTERVAL_MS - 1)).toBe(false);
  expect(await next.due(false, t0 + HOST_SWEEP_INTERVAL_MS)).toBe(true);
  // A disk running short brings the next sweep to 30 minutes after the last.
  expect(await next.due(true, t0 + HOST_SWEEP_LOW_DISK_SPACING_MS - 1)).toBe(false);
  expect(await next.due(true, t0 + HOST_SWEEP_LOW_DISK_SPACING_MS)).toBe(true);
});

test("no stamp, an unreadable one or one from the future counts as no sweep", async () => {
  const dir = configDir();
  const schedule = hostSweepSchedule(dir);
  expect(await schedule.due(false, t0)).toBe(true);
  fs.writeFileSync(path.join(dir, "host-sweep.json"), "{not json");
  expect(await schedule.due(false, t0)).toBe(true);
  // A clock set back must not hold every sweep off until it catches up.
  fs.writeFileSync(path.join(dir, "host-sweep.json"), JSON.stringify({ at: t0 + 24 * 3600_000 }));
  expect(await schedule.due(false, t0)).toBe(true);
});

test("a stamp that cannot be written still spaces this process's sweeps", async () => {
  const parent = configDir();
  // A file where the config directory should be: every write under it fails.
  const dir = path.join(parent, "not-a-dir");
  fs.writeFileSync(dir, "");
  const schedule = hostSweepSchedule(dir);
  await schedule.mark(t0);
  expect(await schedule.due(false, t0 + 6 * MIN)).toBe(false);
  expect(await schedule.due(false, t0 + HOST_SWEEP_INTERVAL_MS)).toBe(true);
  expect(await hostSweepSchedule(dir).due(false, t0 + 6 * MIN)).toBe(true);
});
