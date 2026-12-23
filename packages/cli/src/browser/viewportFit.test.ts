import { describe, expect, test } from "bun:test";
import { fitViewport, needsRefit, zoomedViewport, type ViewportEngine } from "./viewportFit.js";

/** A page as Chrome lays it out: the viewport divided by the site's zoom. */
function page(zoom: number) {
  let view = { width: 1000, height: 700, scale: 1 };
  const state = { zoom, sets: 0 };
  const engine: ViewportEngine = {
    set(width, height, scale = 1) {
      state.sets++;
      view = { width, height, scale };
      return null;
    },
    read: () => [Math.round(view.width / state.zoom), view.scale * state.zoom],
  };
  // Unrounded, as media queries see it; innerWidth is this rounded.
  const seen = () => [view.width / state.zoom, view.height / state.zoom, view.scale * state.zoom] as const;
  return { state, engine, seen };
}

describe("fitViewport", () => {
  for (const zoom of [0.25, 0.5, 0.67, 0.75, 0.8, 0.9, 1.1, 1.25, 1.5, 1.75, 2]) {
    test(`at ${Math.round(zoom * 100)}% zoom the page is never under the asked size, and under a pixel of the engine's over`, () => {
      for (const [width, height] of [[1440, 900], [1024, 768], [768, 1024], [390, 844], [320, 568]] as const) {
        const p = page(zoom);
        expect(fitViewport({ width, height }, p.engine)).toBeNull();
        const [w, h, ratio] = p.seen();
        // `min-width: <asked>` is on. Chrome lays out in 1/64 px.
        for (const [got, asked] of [[w, width], [h, height]] as const) {
          expect(got).toBeGreaterThan(asked - 1 / 64);
          expect(got).toBeLessThan(asked + 1 / zoom);
        }
        expect(ratio).toBeCloseTo(1, 6);
        expect(needsRefit({ width, height }, p.engine.read())).toBe(false);
      }
    });
  }

  test("floating point adds no pixel", () => {
    expect(zoomedViewport({ width: 390, height: 1440 }, 1.1)).toMatchObject({ width: 429, height: 1584 });
  });

  test("a site at 100% is sized once", () => {
    const p = page(1);
    fitViewport({ width: 1440, height: 900 }, p.engine);
    expect(p.seen()).toEqual([1440, 900, 1]);
    expect(p.state.sets).toBe(1);
  });

  test("a refusal from the engine comes back", () => {
    expect(fitViewport({ width: 1, height: 1 }, { set: () => "no page", read: () => null })).toBe("no page");
  });
});

describe("needsRefit", () => {
  const size = { width: 1440, height: 900 };

  test("moving to a site with another zoom, either way", () => {
    for (const [from, to] of [[1, 1.25], [1.25, 1], [1.1, 0.67], [0.25, 1]] as const) {
      const p = page(from);
      fitViewport(size, p.engine);
      expect(needsRefit(size, p.engine.read())).toBe(false);
      p.state.zoom = to;
      expect(needsRefit(size, p.engine.read())).toBe(true);
      fitViewport(size, p.engine);
      expect(needsRefit(size, p.engine.read())).toBe(false);
    }
  });

  test("a tab at its window's own size is left alone", () => {
    expect(needsRefit(size, [1728, 2])).toBe(false);
    expect(needsRefit(size, null)).toBe(false);
  });
});
