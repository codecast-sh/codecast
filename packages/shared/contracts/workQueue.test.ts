import { describe, expect, test } from "bun:test";
import {
  NO_PRIORITY_RANK, QUEUE_MIN_FREE_BYTES, queueFreeFloor, QUEUE_START_SPACING_MS,
  QUEUE_KEY_GAP, canRun, movedKey, ordinal, placeStart, queueKey, respacedKeys, roomOf, startNowDevice,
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
  });
  test("a 16 GB machine is held to the same rule: a quarter free, or calm pressure on a Mac", () => {
    // jb-m2-pro: 16 GB, about 3 GB estimated free, elevated pressure most of the day.
    const server = sample({ memoryTotal: 16 * GB, memoryAvailable: 3 * GB, memoryAvailableIsEstimate: true, pressure: "elevated" });
    expect(roomOf(dev("a"), server, NOW)).toEqual({ state: "full", free: 3 * GB });
    expect(roomOf(dev("a"), { ...server, pressure: "normal" }, NOW)).toEqual({ state: "room", free: 3 * GB });
    expect(roomOf(dev("a"), sample({ memoryTotal: 16 * GB, memoryAvailable: 4 * GB }), NOW).state).toBe("room");
    expect(roomOf(dev("a"), sample({ memoryTotal: 16 * GB, memoryAvailable: 4 * GB - 1 }), NOW).state).toBe("full");
  });
  test("a reserved machine has room at elevated pressure; only critical holds it back", () => {
    // jb-m2-pro reads elevated in nine samples of ten; a named start there waited 2h20m.
    const server = dev("server", { reserved_for: "home server" });
    const busy = sample({ memoryTotal: 16 * GB, memoryAvailable: 3 * GB, memoryAvailableIsEstimate: true, pressure: "elevated" });
    expect(roomOf(server, busy, NOW)).toEqual({ state: "room", free: 3 * GB });
    expect(roomOf(server, { ...busy, pressure: "critical" }, NOW).state).toBe("full");
    expect(roomOf(server, { ...busy, pressure: "unknown" }, NOW).state).toBe("full");
    expect(roomOf(server, { ...busy, pressure: "normal", memoryAvailableIsEstimate: false, memoryAvailable: GB }, NOW).state).toBe("full");
    expect(roomOf(server, busy, NOW + RESOURCE_STALE_MS).state).toBe("full");
  });
  test("a 24 GB laptop needs a quarter free, and an estimated figure leaves it to OS pressure", () => {
    // Armen's MacBook Air: 24 GB, 10.4 GB estimated free, normal pressure, agents running.
    const laptop = sample({ memoryTotal: 24 * GB, memoryAvailable: 10.4 * GB, memoryAvailableIsEstimate: true });
    expect(roomOf(dev("a"), laptop, NOW)).toEqual({ state: "room", free: 10.4 * GB });
    expect(roomOf(dev("a"), { ...laptop, pressure: "elevated" }, NOW).state).toBe("full");
    expect(queueFreeFloor(24 * GB)).toBe(6 * GB);
    expect(queueFreeFloor(128 * GB)).toBe(QUEUE_MIN_FREE_BYTES);
    const measured = { ...laptop, memoryAvailableIsEstimate: false };
    expect(roomOf(dev("a"), { ...measured, memoryAvailable: 6 * GB }, NOW).state).toBe("room");
    expect(roomOf(dev("a"), { ...measured, memoryAvailable: 6 * GB - 1 }, NOW).state).toBe("full");
    expect(placeStart({ paths: [], pinned: null }, [{ device: dev("a"), sample: laptop }], NOW)).toEqual({ start: true, device: "a" });
  });
  test("each boundary takes the room away", () => {
    expect(roomOf(dev("a"), sample({ memoryAvailable: QUEUE_MIN_FREE_BYTES - 1 }), NOW)).toEqual({ state: "full", free: QUEUE_MIN_FREE_BYTES - 1 });
    expect(roomOf(dev("a"), sample({ pressure: "elevated" }), NOW).state).toBe("full");
    expect(roomOf(dev("a"), sample({ pressure: "unknown" }), NOW).state).toBe("full");
    expect(roomOf(dev("a", { online: false }), sample(), NOW).state).toBe("full");
    expect(roomOf(dev("a"), null, NOW)).toEqual({ state: "full", free: null });
  });
  test("a sample counts for two minutes and no longer", () => {
    expect(roomOf(dev("a"), sample({ at: NOW - RESOURCE_STALE_MS }), NOW).state).toBe("room");
    expect(roomOf(dev("a"), sample({ at: NOW - RESOURCE_STALE_MS - 1 }), NOW)).toEqual({ state: "full", free: null });
  });
  test("a queued start there in the last two minutes leaves no room", () => {
    expect(roomOf(dev("a", { queue_started_at: NOW - QUEUE_START_SPACING_MS + 1 }), sample(), NOW).state).toBe("full");
    expect(roomOf(dev("a", { queue_started_at: NOW - QUEUE_START_SPACING_MS }), sample(), NOW).state).toBe("room");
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
  test("waits while every machine that can run it is full", () => {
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
  test("a reserved machine holds back only the work sent to it by name", () => {
    const reserved = dev("server", { reserved_for: "home server" });
    const full = [{ device: reserved, sample: sample({ memoryTotal: 16 * GB, memoryAvailable: GB }) }];
    expect(placeStart({ ...path, pinned: "server" }, full, NOW)).toEqual({ start: false });
    expect(placeStart({ ...path, pinned: "server" }, [{ device: reserved, sample: sample({ memoryTotal: 16 * GB }) }], NOW)).toEqual({ start: true, device: "server" });
    // Unnamed work never lands there, so it does not wait on it either.
    expect(canRun(path, reserved)).toBe(false);
    expect(placeStart(path, full, NOW)).toEqual({ start: true, device: null });
    expect(startNowDevice(path, full)).toBeNull();
  });
  test("never stuck: with no reporting machine able to run it, it starts on its normal route", () => {
    // An offline or unreporting machine does not hold it back.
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
