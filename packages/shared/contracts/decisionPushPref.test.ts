import { describe, expect, test } from "bun:test";
import { decisionAreasPushOn, decisionPrefPins, decisionPushOn } from "./decisionPushPref";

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

describe("decisionAreasPushOn", () => {
  test("unset, it follows the decision switch, which follows mentions", () => {
    expect(decisionAreasPushOn({})).toBe(true);
    expect(decisionAreasPushOn({ decision: false })).toBe(false);
    expect(decisionAreasPushOn({ mention: false })).toBe(false);
  });

  test("set, it stands alone: area decisions off leaves a person's own cards on", () => {
    const prefs = { decision: true, decision_areas: false };
    expect(decisionAreasPushOn(prefs)).toBe(false);
    expect(decisionPushOn(prefs)).toBe(true);
    expect(decisionAreasPushOn({ decision: false, decision_areas: true })).toBe(true);
  });
});

describe("decisionPrefPins", () => {
  test("flipping mentions pins both unset decision switches where they read now", () => {
    expect(decisionPrefPins({}, "mention")).toEqual({ decision: true, decision_areas: true });
    expect(decisionPrefPins({ decision: false }, "mention")).toEqual({ decision_areas: false });
  });

  test("flipping decisions pins only the area switch, and only while unset", () => {
    expect(decisionPrefPins({}, "decision")).toEqual({ decision_areas: true });
    expect(decisionPrefPins({ decision_areas: false }, "decision")).toEqual({});
  });

  test("any other switch pins nothing", () => {
    expect(decisionPrefPins({}, "decision_areas")).toEqual({});
    expect(decisionPrefPins({}, "doc_activity")).toEqual({});
  });
});
