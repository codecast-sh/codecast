// Where the "you stopped here" line sits among the loaded rows, and what it
// calls the device.
import { describe, expect, test } from "bun:test";
import { deviceKind, firstDrawnIndex, newCountLabel, nextVisitState, showLocalNewRule, stoppedHereIndex, type VisitState } from "./stoppedHere";

describe("stoppedHereIndex", () => {
  const rows = [100, 200, 300, 400];
  test("sits above the first row after the stop", () => {
    expect(stoppedHereIndex(rows, 250, false)).toBe(2);
    expect(stoppedHereIndex(rows, 200, false)).toBe(2);
  });
  test("a stop before every loaded row sits above the first one, when nothing older exists", () => {
    expect(stoppedHereIndex(rows, 50, false)).toBe(0);
  });
  test("a stop above the loaded window has no row to sit on", () => {
    expect(stoppedHereIndex(rows, 50, true)).toBe(-1);
  });
  test("nothing after the stop means no line", () => {
    expect(stoppedHereIndex(rows, 400, false)).toBe(-1);
    expect(stoppedHereIndex([], 0, false)).toBe(-1);
  });
});

describe("newCountLabel", () => {
  const visit = { until: 1, surface: "web" };
  test("names the count, adds a plus when it is a floor, and names none when the scan found no text yet", () => {
    expect(newCountLabel({ ...visit, new_count: 34, more: false })).toBe("34");
    expect(newCountLabel({ ...visit, new_count: 99, more: true })).toBe("99+");
    expect(newCountLabel({ ...visit, new_count: 0, more: true })).toBeNull();
  });
});

describe("deviceKind", () => {
  test("names each surface the view log records", () => {
    expect(["ios", "android", "desktop", "web"].map(deviceKind)).toEqual(["iPhone", "Android", "desktop", "web"]);
  });
  test("a surface it does not know has no name", () => {
    expect(deviceKind("watch")).toBeNull();
    // The server's surface for a point that is the person's own prompt (a terminal): no device.
    expect(deviceKind("prompt")).toBeNull();
  });
});

describe("firstDrawnIndex", () => {
  test("is the first row from the point that draws, and -1 when none does", () => {
    expect(firstDrawnIndex(1, 4, (i) => i >= 2)).toBe(2);
    expect(firstDrawnIndex(1, 4, () => true)).toBe(1);
    expect(firstDrawnIndex(1, 4, () => false)).toBe(-1);
    expect(firstDrawnIndex(-1, 4, () => true)).toBe(-1);
  });
});

describe("showLocalNewRule", () => {
  test("keeps the device-local rule unless the stop is at or after it", () => {
    expect(showLocalNewRule(3, 3)).toBe(false);
    expect(showLocalNewRule(3, 5)).toBe(false);
    expect(showLocalNewRule(3, 1)).toBe(true);
    expect(showLocalNewRule(3, -1)).toBe(true);
    expect(showLocalNewRule(-1, 2)).toBe(false);
  });
});

describe("nextVisitState", () => {
  const run = (...seen: boolean[]) => seen.reduce<VisitState>(nextVisitState, { away: false, key: 0 });
  test("the key moves when the screen returns after being away, and only then", () => {
    expect(run(true, true).key).toBe(0);
    expect(run(false).key).toBe(0);
    expect(run(false, false, true).key).toBe(1);
    expect(run(false, true, true, false, true).key).toBe(2);
  });
});
