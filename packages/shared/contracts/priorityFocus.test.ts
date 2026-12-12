import { describe, expect, test } from "bun:test";
import { clampFocusTop, focusVerdict, pinPriority, setPriorityRings, type PriorityFocus } from "./priorityFocus";

const focus = (extra: Partial<PriorityFocus> = {}): PriorityFocus => ({ on: true, top: 3, always: [], never: [], unfiled: false, ...extra });

describe("focusVerdict", () => {
  test("rank decides, overrides win, never beats always", () => {
    expect(focusVerdict(focus(), { ids: ["a"], rank: 3 })).toBe("ring");
    expect(focusVerdict(focus(), { ids: ["a"], rank: 4 })).toBe("hold");
    expect(focusVerdict(focus({ always: ["a"] }), { ids: ["a"], rank: 9 })).toBe("ring");
    expect(focusVerdict(focus({ never: ["a"] }), { ids: ["a"], rank: 1 })).toBe("hold");
    expect(focusVerdict(focus({ always: ["a"], never: ["a"] }), { ids: ["a"], rank: 1 })).toBe("hold");
  });

  test("a priority that is not active rings only when the person said always", () => {
    expect(focusVerdict(focus(), { ids: ["a"], rank: null })).toBe("hold");
    expect(focusVerdict(focus({ always: ["a"] }), { ids: ["a"], rank: null })).toBe("ring");
  });

  test("an override on an id the priority was merged from holds", () => {
    expect(focusVerdict(focus({ always: ["old"] }), { ids: ["new", "old"], rank: 7 })).toBe("ring");
  });

  test("a session with no priority of yours follows the unfiled switch", () => {
    expect(focusVerdict(focus(), null)).toBe("hold");
    expect(focusVerdict(focus({ unfiled: true }), null)).toBe("ring");
  });
});

describe("setPriorityRings keeps only deviations from rank", () => {
  test("switching a ranked-in priority off, then on, leaves nothing", () => {
    const off = setPriorityRings(focus(), "a", 2, false);
    expect(off).toMatchObject({ always: [], never: ["a"] });
    expect(setPriorityRings(off, "a", 2, true)).toMatchObject({ always: [], never: [] });
  });

  test("switching a ranked-out priority on, then off, leaves nothing", () => {
    const on = setPriorityRings(focus(), "b", 8, true);
    expect(on).toMatchObject({ always: ["b"], never: [] });
    expect(setPriorityRings(on, "b", 8, false)).toMatchObject({ always: [], never: [] });
  });
});

test("clampFocusTop", () => {
  expect([clampFocusTop(0), clampFocusTop(4.4), clampFocusTop(50), clampFocusTop(NaN)]).toEqual([1, 4, 10, 3]);
});

test("pinPriority keeps a pin whatever the rank, and null drops it", () => {
  const ring = pinPriority(focus(), "a", true);
  expect(ring).toMatchObject({ always: ["a"], never: [] });
  expect(pinPriority(ring, "a", false)).toMatchObject({ always: [], never: ["a"] });
  expect(pinPriority(ring, "a", null)).toMatchObject({ always: [], never: [] });
});
