import { describe, expect, test } from "bun:test";
import { RUN_ROOM, RUN_SETTLE_MS, runRoom, runUnseen, type RunLoad } from "./runRoom";
import { RESOURCE_STALE_MS, type ResourcePoint } from "./systemResources";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const NOW = 1_800_000_000_000;
const point = (over: Partial<ResourcePoint> = {}): ResourcePoint => ({
  at: NOW - 10_000, memoryTotal: 64 * GB, memoryAvailable: 30 * GB, memoryAvailableIsEstimate: false, pressure: "normal",
  load1: 2, logicalCpus: 8, diskFreeBytes: 200 * GB, swapBytesPerSecond: 0, ...over,
});
const room = (last: Partial<ResourcePoint> = {}, over: Partial<RunLoad> = {}, before: Partial<ResourcePoint> = {}) =>
  runRoom({ points: [point({ at: NOW - 70_000, ...before }), point(last)], justSent: 0, ...over }, NOW);

describe("runRoom", () => {
  test("a machine inside every limit has room, and its numbers are said", () => {
    expect(room()).toMatchObject({ state: "room", numbers: "200 GB disk free, 30.0 GB memory available, load 0.3 per core" });
  });

  test("each limit alone makes it full, exactly at its edge", () => {
    expect(room({ diskFreeBytes: 60 * GB - 1 }).state).toBe("full");
    expect(room({ diskFreeBytes: 60 * GB }).state).toBe("room");
    expect(room({ memoryAvailable: 7 * GB })).toMatchObject({ state: "full", why: "7.0 GB memory available, needs 8.0 GB" });
    expect(room({ memoryAvailable: 8 * GB }).state).toBe("room");
    expect(room({ load1: 16 }).state).toBe("full");
    expect(room({ load1: 15.9 }).state).toBe("room");
  });

  test("a machine's own disk limit takes the place of the usual one", () => {
    expect(room({ diskFreeBytes: 40 * GB }, { diskFloorBytes: 35 * GB }).state).toBe("room");
    expect(room({ diskFreeBytes: 34 * GB }, { diskFloorBytes: 35 * GB }).state).toBe("full");
  });

  test("swap that is full and quiet has room; swap that is half empty and busy is full", () => {
    expect(room({ swapUsedBytes: 2 * GB, swapBytesPerSecond: 16_000 }).state).toBe("room");
    expect(room({ swapUsedBytes: GB, swapBytesPerSecond: 20 * MB }, {}, { swapBytesPerSecond: 20 * MB })).toMatchObject({ state: "full", why: "swapping 20.0 MB a second" });
  });

  test("one burst of swapping closes nothing, and one with no report before it is not known", () => {
    expect(room({ swapBytesPerSecond: 50 * MB }).state).toBe("room");
    expect(runRoom({ points: [point({ swapBytesPerSecond: RUN_ROOM.swapBytesPerSecond })], justSent: 0 }, NOW).state).toBe("unknown");
  });

  test("no rate yet is unknown, never quiet", () => {
    expect(room({ swapBytesPerSecond: undefined })).toEqual({ state: "unknown", why: "does not report its swap activity yet" });
  });

  test("a machine that reported disk and swap and is late now is full; one that never did is unknown", () => {
    const late = { at: NOW - 9 * 60_000 }, earlier = { at: NOW - 10 * 60_000 };
    const old = { diskFreeBytes: undefined, swapBytesPerSecond: undefined };
    expect(room({ at: NOW - RESOURCE_STALE_MS }).state).toBe("room");
    expect(room(late, {}, earlier)).toEqual({ state: "full", numbers: "last report 9 minutes ago", why: "last report 9 minutes ago" });
    expect(room({ ...late, ...old }, {}, earlier).state).toBe("full");
    expect(room({ ...late, ...old }, {}, { ...earlier, ...old })).toEqual({ state: "unknown", why: "last report 9 minutes ago" });
  });

  test("no report and an older cast's are unknown", () => {
    expect(runRoom({ points: [], justSent: 0 }, NOW).state).toBe("unknown");
    expect(room({ diskFreeBytes: undefined, swapBytesPerSecond: undefined })).toEqual({ state: "unknown", why: "does not report its free disk and swap activity yet" });
  });

  test("a broken limit is full even while another number is missing", () => {
    expect(room({ diskFreeBytes: undefined, load1: 68, logicalCpus: 4 }).state).toBe("full");
  });

  test("a Mac's estimate alone shows a shortage but never room", () => {
    expect(room({ memoryAvailableIsEstimate: true }).state).toBe("unknown");
    expect(room({ memoryAvailableIsEstimate: true, memoryUsableBytes: 12 * GB }).state).toBe("room");
    expect(room({ memoryAvailableIsEstimate: true, memoryUsableBytes: 7 * GB }).state).toBe("full");
  });

  test("runs just sent there count before its numbers show them", () => {
    expect(room({ memoryAvailable: 20 * GB }, { justSent: 1 }).state).toBe("room");
    expect(room({ memoryAvailable: 20 * GB }, { justSent: 2 })).toMatchObject({ state: "full", why: "4.0 GB memory available, needs 8.0 GB, counting 2 runs just sent there" });
    expect(room({ load1: 13 }, { justSent: 2 }).state).toBe("full");
    expect(runUnseen(undefined, NOW)).toBe(true);
    expect(runUnseen(NOW - RUN_SETTLE_MS + 1, NOW)).toBe(true);
    expect(runUnseen(NOW - RUN_SETTLE_MS, NOW)).toBe(false);
  });

  test("the machine whose tightest number is loosest has the most room", () => {
    const spare = (r: ReturnType<typeof room>) => (r.state === "room" ? r.spare : 0);
    expect(spare(room())).toBeGreaterThan(spare(room({ memoryAvailable: 9 * GB })));
    expect(spare(room({ diskFreeBytes: 900 * GB, load1: 15 }))).toBeLessThan(spare(room()));
  });
});
