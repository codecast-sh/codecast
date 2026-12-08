import { describe, expect, test } from "bun:test";
import {
  NO_PRIORITY_RANK, QUEUE_MIN_FREE_BYTES, QUEUE_MIN_TOTAL_BYTES, QUEUE_START_SPACING_MS,
  QUEUE_KEY_GAP, canRun, movedKey, ordinal, placeStart, queueKey, respacedKeys, roomOf, startNowDevice, waitReason, waitWords,
  type QueueDevice, type QueueSample,
} from "./workQueue";
import { RESOURCE_STALE_MS } from "./systemResources";

const GB = 1024 ** 3;
const NOW = 1_800_000_000_000;
const dev = (id: string, over: Partial<QueueDevice> = {}): QueueDevice => ({ device_id: id, online: true, local_project_roots: ["/Users/j/code"], ...over });
const sample = (over: Partial<QueueSample> = {}): QueueSample => ({ at: NOW - 10_000, memoryTotal: 64 * GB, memoryAvailable: 32 * GB, pressure: "normal", ...over });

describe("roomOf", () => {
  test("a fresh, big, calm machine with 16 GB free has room", () => {
    expect(roomOf(dev("a"), sample(), NOW)).toEqual({ state: "room", free: 32 * GB });
    expect(roomOf(dev("a"), sample({ memoryAvailable: QUEUE_MIN_FREE_BYTES }), NOW).state).toBe("room");
    expect(roomOf(dev("a"), sample({ memoryTotal: QUEUE_MIN_TOTAL_BYTES }), NOW).state).toBe("room");
  });
  test("each boundary takes the room away", () => {
    expect(roomOf(dev("a"), sample({ memoryAvailable: QUEUE_MIN_FREE_BYTES - 1 }), NOW)).toEqual({ state: "full", free: QUEUE_MIN_FREE_BYTES - 1, why: "memory" });
    expect(roomOf(dev("a"), sample({ pressure: "elevated" }), NOW).state).toBe("full");
    expect(roomOf(dev("a"), sample({ pressure: "unknown" }), NOW).state).toBe("full");
    expect(roomOf(dev("a", { online: false }), sample(), NOW).state).toBe("full");
    expect(roomOf(dev("a", { reserved_for: "Union line" }), sample(), NOW).state).toBe("full");
    expect(roomOf(dev("a"), null, NOW)).toEqual({ state: "full", free: null, why: "unavailable" });
  });
  test("a sample counts for two minutes and no longer", () => {
    expect(roomOf(dev("a"), sample({ at: NOW - RESOURCE_STALE_MS }), NOW).state).toBe("room");
    expect(roomOf(dev("a"), sample({ at: NOW - RESOURCE_STALE_MS - 1 }), NOW)).toEqual({ state: "full", free: null, why: "unavailable" });
  });
  test("a queued start there in the last two minutes leaves no room", () => {
    expect(roomOf(dev("a", { queue_started_at: NOW - QUEUE_START_SPACING_MS + 1 }), sample(), NOW).state).toBe("full");
    expect(roomOf(dev("a", { queue_started_at: NOW - QUEUE_START_SPACING_MS }), sample(), NOW).state).toBe("room");
  });
  test("under 20 GB in all is too small, whatever the sample's age", () => {
    expect(roomOf(dev("a"), sample({ memoryTotal: QUEUE_MIN_TOTAL_BYTES - 1, memoryAvailable: 1 }), NOW)).toEqual({ state: "too_small", total: QUEUE_MIN_TOTAL_BYTES - 1 });
    expect(roomOf(dev("a"), sample({ at: NOW - 3_600_000, memoryTotal: 16 * GB, memoryAvailable: GB }), NOW).state).toBe("too_small");
  });
});

describe("queueKey", () => {
  test("orders by rank, then arrival, with no priority last", () => {
    const rows = [
      { id: "none-early", key: queueKey(null, NOW) },
      { id: "r2-early", key: queueKey(2, NOW) },
      { id: "r1-late", key: queueKey(1, NOW + 60_000) },
      { id: "r1-early", key: queueKey(1, NOW) },
      { id: "r400", key: queueKey(400, NOW) },
    ];
    expect(rows.sort((a, b) => a.key - b.key).map((r) => r.id)).toEqual(["r1-early", "r1-late", "r2-early", "r400", "none-early"]);
  });
  test("two no-priority rows a millisecond apart keep their order: the keys stay exact", () => {
    expect(queueKey(null, NOW + 1)).toBeGreaterThan(queueKey(null, NOW));
    expect(Number.isSafeInteger(queueKey(null, NOW))).toBe(true);
    expect(queueKey(5000, NOW)).toBe(queueKey(NO_PRIORITY_RANK, NOW));
  });
  test("respacing keeps the order, opens every gap to a second, and leaves wide gaps alone", () => {
    expect(respacedKeys([10, 10.5, 10.75, 5000, 5000])).toEqual([10, 10 + QUEUE_KEY_GAP, 10 + 2 * QUEUE_KEY_GAP, 5000, 5000 + QUEUE_KEY_GAP]);
    expect(respacedKeys([])).toEqual([]);
  });
  test("a drag lands between its neighbours, or past an end", () => {
    expect(movedKey(10, 20)).toBe(15);
    expect(movedKey(10, null)).toBeGreaterThan(10);
    expect(movedKey(null, 20)).toBeLessThan(20);
  });
});

describe("placeStart", () => {
  const path = { paths: ["/Users/j/code/app"], pinned: null };
  test("goes to the machine with room that has the most free memory", () => {
    const machines = [
      { device: dev("a"), sample: sample({ memoryAvailable: 20 * GB }) },
      { device: dev("b"), sample: sample({ memoryAvailable: 40 * GB }) },
      { device: dev("c"), sample: sample({ memoryAvailable: 60 * GB, pressure: "critical" }) },
    ];
    expect(placeStart(path, machines, NOW)).toEqual({ start: true, device: "b" });
  });
  test("waits while every big machine that can run it is full", () => {
    expect(placeStart(path, [{ device: dev("a"), sample: sample({ memoryAvailable: 4 * GB }) }], NOW)).toEqual({ start: false });
  });
  test("only machines holding the checkout count", () => {
    const machines = [
      { device: dev("a", { local_project_roots: ["/home/x"] }), sample: sample({ memoryAvailable: 60 * GB }) },
      { device: dev("b"), sample: sample({ memoryAvailable: 4 * GB }) },
    ];
    expect(placeStart(path, machines, NOW)).toEqual({ start: false });
  });
  test("a pinned start goes only to its machine", () => {
    const machines = [
      { device: dev("a"), sample: sample({ memoryAvailable: 60 * GB }) },
      { device: dev("b"), sample: sample({ memoryAvailable: 4 * GB }) },
    ];
    expect(placeStart({ ...path, pinned: "b" }, machines, NOW)).toEqual({ start: false });
    machines[1].sample = sample({ memoryAvailable: 20 * GB });
    expect(placeStart({ ...path, pinned: "b" }, machines, NOW)).toEqual({ start: true, device: "b" });
  });
  test("a start with no path runs on any local machine, never a remote", () => {
    const machines = [
      { device: dev("remote", { is_remote: true, local_project_roots: [] }), sample: sample({ memoryAvailable: 60 * GB }) },
      { device: dev("laptop", { local_project_roots: [] }), sample: sample({ memoryAvailable: 20 * GB }) },
    ];
    expect(placeStart({ paths: [], pinned: null }, machines, NOW)).toEqual({ start: true, device: "laptop" });
    expect(canRun({ paths: [], pinned: null }, machines[0].device)).toBe(false);
  });
  test("too small, never stuck: with no big machine able to run it, it starts on its normal route", () => {
    const small = sample({ memoryTotal: 16 * GB, memoryAvailable: GB });
    expect(placeStart(path, [{ device: dev("a"), sample: small }], NOW)).toEqual({ start: true, device: null });
    // An offline or unreporting machine does not hold it back either.
    expect(placeStart(path, [{ device: dev("a", { online: false }), sample: sample({ memoryAvailable: GB }) }], NOW)).toEqual({ start: true, device: null });
    expect(placeStart(path, [{ device: dev("a"), sample: null }], NOW)).toEqual({ start: true, device: null });
    // Nor does one whose reports stopped: a stale sample counts like none.
    expect(placeStart(path, [{ device: dev("a"), sample: sample({ at: NOW - RESOURCE_STALE_MS - 1, memoryAvailable: GB }) }], NOW)).toEqual({ start: true, device: null });
    expect(placeStart(path, [], NOW)).toEqual({ start: true, device: null });
  });
  test("the two-minute spacing holds a second start back", () => {
    const machines = [{ device: dev("a", { queue_started_at: NOW - QUEUE_START_SPACING_MS + 30_000 }), sample: sample({ at: NOW }) }];
    expect(placeStart(path, machines, NOW)).toEqual({ start: false });
    expect(placeStart(path, machines, NOW + 30_000)).toEqual({ start: true, device: "a" });
  });
});

describe("startNowDevice", () => {
  const path = { paths: ["/Users/j/code/app"], pinned: null };
  test("pin first, else the able machine with the most free memory, room or not, else the normal route", () => {
    const machines = [
      { device: dev("a"), sample: sample({ memoryAvailable: 2 * GB, pressure: "critical" }) },
      { device: dev("b"), sample: sample({ memoryAvailable: 6 * GB }) },
    ];
    expect(startNowDevice({ ...path, pinned: "a" }, machines)).toBe("a");
    expect(startNowDevice(path, machines)).toBe("b");
    expect(startNowDevice({ paths: ["/elsewhere"], pinned: null }, machines)).toBeNull();
  });
});

test("ordinal", () => {
  expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 103, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "103rd", "111th"]);
});

describe("waitReason", () => {
  const start = { paths: ["/Users/j/code/app"], pinned: null };
  const at = (over: Partial<QueueDevice>, s: Partial<QueueSample>) => ({ device: dev("big", over), sample: sample(s) });

  test("names each condition roomOf failed, on the machine closest to room", () => {
    expect(waitReason(start, [at({}, { memoryAvailable: 9 * GB })], NOW)).toEqual({ device_id: "big", why: "memory", free: 9 * GB });
    expect(waitReason(start, [at({}, { pressure: "elevated" })], NOW)).toEqual({ device_id: "big", why: "pressure", free: 32 * GB });
    expect(waitReason(start, [at({ queue_started_at: NOW - 1000 }, {})], NOW)).toEqual({ device_id: "big", why: "spacing", free: 32 * GB });
    const two = [{ device: dev("a"), sample: sample({ memoryAvailable: 4 * GB }) }, { device: dev("b"), sample: sample({ memoryAvailable: 12 * GB }) }];
    expect(waitReason(start, two, NOW)?.device_id).toBe("b");
  });

  test("whenever placeStart holds a start, the reason is a condition roomOf failed; when it starts, there is none", () => {
    const frees = [4 * GB, QUEUE_MIN_FREE_BYTES - 1, QUEUE_MIN_FREE_BYTES, 40 * GB];
    const pressures: QueueSample["pressure"][] = ["normal", "elevated", "unknown"];
    const spacings = [undefined, NOW - 1000, NOW - QUEUE_START_SPACING_MS];
    const fleets: Array<Array<{ device: QueueDevice; sample: QueueSample }>> = [];
    for (const f of frees) for (const p of pressures) for (const q of spacings) {
      const m = { device: dev("a", { queue_started_at: q }), sample: sample({ memoryAvailable: f, pressure: p }) };
      fleets.push([m], [m, { device: dev("b", { online: false }), sample: sample() }], [m, { device: dev("small"), sample: sample({ memoryTotal: 8 * GB }) }]);
    }
    for (const fleet of fleets) {
      const placed = placeStart(start, fleet, NOW);
      const wait = waitReason(start, fleet, NOW);
      if (placed.start) {
        expect(wait).toBeNull();
        continue;
      }
      expect(wait).not.toBeNull();
      const m = fleet.find((x) => x.device.device_id === wait!.device_id)!;
      const room = roomOf(m.device, m.sample, NOW);
      expect(room).toEqual({ state: "full", free: wait!.free, why: wait!.why });
    }
  });

  test("says it in words", () => {
    expect(waitWords({ device_id: "x", why: "memory", free: 9.6 * GB }, "jb-m5-max")).toBe("jb-m5-max has 9 GB free, needs 16 GB");
    expect(waitWords({ device_id: "x", why: "pressure", free: 30 * GB }, "jb-m5-max")).toBe("jb-m5-max is under memory pressure");
    expect(waitWords({ device_id: "x", why: "spacing", free: 30 * GB }, "jb-m5-max")).toBe("another session just started on jb-m5-max");
  });
});
