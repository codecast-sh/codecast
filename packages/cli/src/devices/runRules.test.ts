import { describe, expect, test } from "bun:test";
import { diskLimit, holdEnd, runHoldWords } from "./runRules";

describe("a machine's run rules as typed", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");
  test("a stop ends after a while, at a time with its zone, or by hand", () => {
    expect(holdEnd({ for: "2h" }, now)).toBe(now + 2 * 3600_000);
    expect(holdEnd({ until: "2026-12-28T13:00+01:00" }, now)).toBe(now + 2 * 3600_000);
    expect(holdEnd({}, now)).toBeUndefined();
    expect(() => holdEnd({ until: "2026-12-28T13:00" }, now)).toThrow("with its zone");
    expect(() => holdEnd({ until: "2026-12-28T09:00Z" }, now)).toThrow("passed already");
    expect(() => holdEnd({ for: "2h", until: "2026-12-28T13:00Z" }, now)).toThrow("not both");
  });
  test("a stop past its end is no stop", () => {
    expect(runHoldWords({ line_hold: { why: "disk work", until: now } }, now)).toBeNull();
    expect(runHoldWords({ line_hold: { why: "disk work", until: now + 1 } }, now)).toBe("closed for runs: disk work (until 2026-12-28 10:00 UTC)");
    expect(runHoldWords({ line_hold: { why: "disk work" } }, now)).toBe("closed for runs: disk work");
  });
  test("a disk limit is GB, or the usual one", () => {
    expect([diskLimit("35"), diskLimit("35GB"), diskLimit("default")]).toEqual([35, 35, null]);
    expect(() => diskLimit("lots")).toThrow("number of GB");
  });
});
