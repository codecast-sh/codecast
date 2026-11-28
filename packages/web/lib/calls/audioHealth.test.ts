import { describe, expect, test } from "bun:test";
import { arriving, unheardAfter, voiceFault } from "./audioHealth";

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
