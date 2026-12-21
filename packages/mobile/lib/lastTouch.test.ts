import { expect, test } from "bun:test";
import { msSinceTouch, noteTouch } from "./lastTouch";

test("a touch resets the time since the last touch", () => {
  noteTouch();
  const t = Date.now();
  expect(msSinceTouch(t + 90_000)).toBeGreaterThanOrEqual(90_000);
  expect(msSinceTouch(t + 90_000)).toBeLessThan(91_000);
  // A clock that reads earlier than the touch never yields a negative idle.
  expect(msSinceTouch(t - 10_000)).toBe(0);
});
