import { describe, expect, test } from "bun:test";
import { arriving, arrivingNow, sendFault, soundingNow, spokeSince, unheardAfter, voiceFault } from "./audioHealth";

const probe = (over: Partial<Parameters<typeof voiceFault>[0]> = {}) => ({
  identity: "jason",
  expected: true,
  packets: 10,
  element: { current: true, paused: false },
  ...over,
});

describe("voiceFault", () => {
  test("a playing element on the current track is fine", () => {
    expect(voiceFault(probe())).toBe("ok");
  });
  test("nothing is owed for a muted or unsubscribed voice", () => {
    expect(voiceFault(probe({ expected: false, element: null }))).toBe("ok");
  });
  test("names each way a voice goes silent here", () => {
    expect(voiceFault(probe({ element: null }))).toBe("missing");
    expect(voiceFault(probe({ element: { current: false, paused: false } }))).toBe("stale");
    expect(voiceFault(probe({ element: { current: true, paused: true } }))).toBe("paused");
  });
});

test("arriving needs packets to move between two readings", () => {
  expect(arriving(undefined, 5)).toBe(false);
  expect(arriving(5, 5)).toBe(false);
  expect(arriving(5, 9)).toBe(true);
  expect(arriving(5, null)).toBe(false);
});

describe("unheardAfter", () => {
  test("one faulted beat is repaired quietly; the second names the voice", () => {
    const misses = new Map<string, number>();
    const beat = [{ identity: "jason", fault: "stale" as const, arriving: true }];
    expect(unheardAfter(misses, beat)).toEqual([]);
    expect(unheardAfter(misses, beat)).toEqual(["jason"]);
  });
  test("a voice that is not arriving is not blamed on this machine", () => {
    const misses = new Map<string, number>();
    const beat = [{ identity: "jason", fault: "missing" as const, arriving: false }];
    unheardAfter(misses, beat);
    expect(unheardAfter(misses, beat)).toEqual([]);
  });
  test("a fixed voice, or one who left, clears", () => {
    const misses = new Map<string, number>();
    const bad = [{ identity: "jason", fault: "paused" as const, arriving: true }];
    unheardAfter(misses, bad);
    unheardAfter(misses, bad);
    expect(unheardAfter(misses, [{ identity: "jason", fault: "ok", arriving: true }])).toEqual([]);
    unheardAfter(misses, bad);
    unheardAfter(misses, bad);
    expect(unheardAfter(misses, [])).toEqual([]);
  });
});

describe("a voice that stopped coming", () => {
  test("an open voice whose packets stopped is silent, and told on the second beat", () => {
    expect(voiceFault(probe({ arriving: false }))).toBe("silent");
    expect(voiceFault(probe({ arriving: null }))).toBe("ok");
    expect(voiceFault(probe({ expected: false, arriving: false }))).toBe("ok");
    expect(arrivingNow(undefined, 10)).toBeNull();
    expect(arrivingNow(10, 10)).toBe(false);
    const misses = new Map<string, number>();
    const beat = () => unheardAfter(misses, [{ identity: "cam", fault: "silent", arriving: false }]);
    expect(beat()).toEqual([]);
    expect(beat()).toEqual(["cam"]);
    expect(unheardAfter(misses, [{ identity: "cam", fault: "ok", arriving: true }])).toEqual([]);
  });
});

describe("sendFault", () => {
  const open = { open: true, sender: "live" as const, sent: 300 };
  test("an open microphone sending its 50 a second is fine", () => {
    expect(sendFault(open, 150)).toBe("ok");
    expect(sendFault(open, null)).toBe("ok");
  });
  test("names each way this side's voice stops leaving", () => {
    expect(sendFault({ ...open, sender: "ended" }, 150)).toBe("ended");
    expect(sendFault({ ...open, sender: "paused" }, 150)).toBe("paused");
    expect(sendFault({ ...open, sent: 152 }, 150)).toBe("stalled");
    // A replaced sender counts from zero again: a new starting point.
    expect(sendFault({ ...open, sent: 3 }, 9000)).toBe("ok");
  });
  test("a closed microphone owes nothing", () => {
    expect(sendFault({ open: false, sender: "ended", sent: null }, 150)).toBe("ok");
    expect(sendFault({ open: true, sender: null, sent: null }, null)).toBe("ok");
  });
});

describe("soundingNow", () => {
  test("no sound is a fault only against speech", () => {
    expect(soundingNow(0.2, 0.2, true)).toBe(false);
    expect(soundingNow(0.2, 0.2, false)).toBe(null);
    // A tenth of a second at the server's own speaking threshold.
    expect(soundingNow(0.2, 0.2 + 0.018 ** 2 * 0.1, true)).toBe(true);
  });
  test("nothing to compare is not silence: a first reading, a new counter, a browser that keeps none", () => {
    expect(soundingNow(undefined, 0.2, true)).toBe(null);
    expect(soundingNow(0.2, 0, true)).toBe(null);
    expect(soundingNow(0.2, null, true)).toBe(null);
  });
});

test("speech counts only when its sound must fall since the last beat", () => {
  const spoke = (isSpeaking: boolean, began: number, trusted = 0) =>
    spokeSince({ isSpeaking, lastSpokeAt: new Date(began) }, 7_000, 10_000, trusted);
  // Still talking, since long before.
  expect(spoke(true, 1_000)).toBe(true);
  // News this fresh can be ahead of the jitter buffer.
  expect(spoke(true, 9_800)).toBe(false);
  // A word begun and done: well inside the beat, or maybe heard before it.
  expect(spoke(false, 9_000)).toBe(true);
  expect(spoke(false, 7_800)).toBe(false);
  expect(spoke(false, 1_000)).toBe(false);
  // Known only from before the link came back.
  expect(spoke(true, 1_000, 5_000)).toBe(false);
  expect(spokeSince({}, 7_000, 10_000)).toBe(false);
});
