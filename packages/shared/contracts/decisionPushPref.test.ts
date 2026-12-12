import { describe, expect, test } from "bun:test";
import { decisionPushOn } from "./decisionPushPref";

describe("decisionPushOn", () => {
  test("no preferences at all reads as on", () => {
    expect(decisionPushOn(undefined)).toBe(true);
    expect(decisionPushOn(null)).toBe(true);
    expect(decisionPushOn({})).toBe(true);
  });

  test("an unset decision switch follows the mentions switch, so nothing changes silently", () => {
    expect(decisionPushOn({ mention: false })).toBe(false);
    expect(decisionPushOn({ mention: true })).toBe(true);
  });

  test("the decision switch, once set, wins over mentions either way", () => {
    expect(decisionPushOn({ mention: false, decision: true })).toBe(true);
    expect(decisionPushOn({ mention: true, decision: false })).toBe(false);
  });
});
