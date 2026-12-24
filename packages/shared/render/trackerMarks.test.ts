import { describe, expect, test } from "bun:test";
import { TRACKER_MARKS, trackerMarkShape } from "./trackerMarks";

describe("the trackers' logos", () => {
  test("every tracker an issue link can name has a mark of its own", () => {
    for (const id of ["github", "linear", "jira", "kaneo", "basecamp"]) {
      const shape = trackerMarkShape(id);
      expect(shape, id).not.toBeNull();
      expect(shape!.paths.length, id).toBeGreaterThan(0);
      expect(shape!.viewBox, id).toMatch(/^-?\d+(\.\d+)? -?\d+(\.\d+)? \d+(\.\d+)? \d+(\.\d+)?$/);
      for (const d of shape!.paths) expect(d, id).toMatch(/^M[-\dA-Za-z .,]+$/);
    }
  });

  test("the marks are distinct drawings", () => {
    const drawn = Object.values(TRACKER_MARKS).map((m) => m.paths.join("|"));
    expect(new Set(drawn).size).toBe(drawn.length);
  });

  test("an unknown tracker, and a name that only looks like a key, has no mark", () => {
    expect(trackerMarkShape("codecast")).toBeNull();
    expect(trackerMarkShape("notion")).toBeNull();
    expect(trackerMarkShape("toString")).toBeNull();
    expect(trackerMarkShape("")).toBeNull();
  });
});
