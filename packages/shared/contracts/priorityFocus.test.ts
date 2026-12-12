import { expect, test } from "bun:test";
import { clampFocusTop, focusRings, focusTopFor, focusTopLabel, setFocusTop } from "./priorityFocus";

test("a workspace with no line is All, and every session there rings", () => {
  expect(focusTopFor([], "team:a")).toBeNull();
  expect(focusTopFor(undefined, "team:a")).toBeNull();
  expect(focusRings(null, null)).toBe(true);
  expect(focusRings(null, 40)).toBe(true);
});

test("under a top N only priorities ranked N or higher ring; no priority holds", () => {
  expect(focusRings(3, 3)).toBe(true);
  expect(focusRings(3, 4)).toBe(false);
  expect(focusRings(3, null)).toBe(false);
});

test("each workspace keeps its own line, and All removes it", () => {
  const one = setFocusTop([], "team:a", 10);
  const two = setFocusTop(one, "user:me", 3);
  expect(focusTopFor(two, "team:a")).toBe(10);
  expect(focusTopFor(two, "user:me")).toBe(3);
  expect(setFocusTop(two, "team:a", 2)).toEqual([{ workspace: "user:me", top: 3 }, { workspace: "team:a", top: 2 }]);
  expect(setFocusTop(two, "team:a", null)).toEqual([{ workspace: "user:me", top: 3 }]);
});

test("clampFocusTop and labels", () => {
  expect([clampFocusTop(0), clampFocusTop(4.4), clampFocusTop(50), clampFocusTop(NaN)]).toEqual([1, 4, 10, 1]);
  expect([focusTopLabel(null), focusTopLabel(3)]).toEqual(["All", "Top 3"]);
});

test("a stored value from before lines were per workspace reads as All everywhere", () => {
  const old = { on: true, top: 5, always: [], never: [], unfiled: false };
  expect(focusTopFor(old, "team:a")).toBeNull();
  expect(setFocusTop(old, "team:a", 10)).toEqual([{ workspace: "team:a", top: 10 }]);
});
