import { describe, expect, test } from "bun:test";
import { TRACKER_MARKS, trackerMarkShape } from "./trackerMarks";
import { svgPathPoints } from "./svgPathPoints";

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

  test("every mark sits inside its own viewBox, and is not cut at an edge", () => {
    // Control points of a curve may overshoot the drawing by a hair (Basecamp's do).
    const SLACK = 0.25;
    for (const [id, mark] of Object.entries(TRACKER_MARKS)) {
      const [x, y, w, h] = mark.viewBox.split(" ").map(Number);
      const points = mark.paths.flatMap(svgPathPoints);
      expect(points.length, id).toBeGreaterThan(0);
      for (const [px, py] of points) {
        expect(px, `${id} x`).toBeGreaterThanOrEqual(x - SLACK);
        expect(px, `${id} x`).toBeLessThanOrEqual(x + w + SLACK);
        expect(py, `${id} y`).toBeGreaterThanOrEqual(y - SLACK);
        expect(py, `${id} y`).toBeLessThanOrEqual(y + h + SLACK);
      }
    }
  });

  test("Kaneo's mark is drawn in a square, centred", () => {
    const [x, y, w, h] = TRACKER_MARKS.kaneo.viewBox.split(" ").map(Number);
    expect(w).toBe(h);
    const points = TRACKER_MARKS.kaneo.paths.flatMap(svgPathPoints);
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    expect(Math.min(...xs) + Math.max(...xs) - 2 * x - w).toBeCloseTo(0, 0);
    expect(Math.min(...ys) + Math.max(...ys) - 2 * y - h).toBeCloseTo(0, 0);
  });

  test("the path reader follows relative commands, repeated pairs and compact numbers", () => {
    expect(svgPathPoints("M1 2l3 4 5-6h1v2z")).toEqual([[1, 2], [4, 6], [9, 0], [10, 0], [10, 2], [1, 2]]);
    expect(svgPathPoints("m1 1 2 2c1 0 2 1 3 3a1 1 0 011 1")).toEqual([[1, 1], [3, 3], [4, 3], [5, 4], [6, 6], [7, 7]]);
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
