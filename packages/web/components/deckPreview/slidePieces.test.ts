// How a slide is cut into the pieces the page draws one after another, and which of the slides near the view are drawn at all.
// Run: bun test components/deckPreview/slidePieces.test.ts
import { describe, expect, test } from "bun:test";
import type { Row, Shape, Slide } from "./model";
import { chooseDrawn, planOf, progressOf } from "./slidePieces";
import { PIECE, rowWeight, shapeWeight } from "./weight";

const para = (n: number, text = "x") => ({ runs: Array.from({ length: n }, (_, i) => ({ t: text, ...(i & 1 ? { b: true as const } : {}) })), sz: 18, c: "#000000", f: "sans" as const });
/** A shape that weighs 2 + 3 + `runs` + one unit of text. */
const sp = (runs = 1, at = 0): Shape => ({ k: "sp", x: at, y: 0, w: 10, h: 10, geom: "rect", text: { paras: [para(runs)], anchor: "t", ins: [0, 0, 0, 0] } });
const row = (cells: number, runs = 1): Row => ({ h: 10, cells: Array.from({ length: cells }, () => ({ paras: [para(runs)] })) });
const tbl = (rows: Row[]): Shape => ({ k: "tbl", x: 0, y: 0, w: 10, h: 10, cols: [10], rows });
const slideOf = (shapes: Shape[], layers: number[] = []): Slide => ({ title: "", layers, shapes });

describe("the pieces of a slide", () => {
  test("the shapes of the layers come first, then the slide's own, each in its order and each in one piece", () => {
    const layers = [[sp(1, 1), sp(1, 2)], [sp(1, 3)]];
    const own = [sp(1, 4), sp(1, 5)];
    const plan = planOf(slideOf(own, [0, 1]), layers);
    expect(plan.entries.map((e) => e.shape)).toEqual([...layers[0], ...layers[1], ...own]);
    expect(new Set(plan.entries.map((e) => e.key)).size).toBe(5);
    expect(plan.pieces.at(-1)!.upTo).toBe(5);
    expect(plan.pieces.map((p) => p.upTo)).toEqual([...plan.pieces.map((p) => p.upTo)].sort((a, b) => a - b));
    // Five light shapes are one piece.
    expect(plan.pieces).toHaveLength(1);
    expect(plan.pieces[0].weight).toBe(5 * shapeWeight(own[0]));
  });

  test("a piece holds whole shapes up to the piece size, and a shape heavier than that is a piece of its own", () => {
    const light = sp(1);
    const heavy = sp(PIECE * 2);
    const per = Math.floor(PIECE / shapeWeight(light));
    const shapes = [...Array.from({ length: per * 2 + 1 }, () => sp(1)), heavy, sp(1)];
    const plan = planOf(slideOf(shapes), []);
    const weights = plan.pieces.map((p) => p.weight);
    expect(weights.reduce((a, b) => a + b, 0)).toBe(shapes.reduce((n, s) => n + shapeWeight(s), 0));
    for (const p of plan.pieces) if (p.weight > PIECE) expect(p.weight).toBe(shapeWeight(heavy));
    expect(plan.pieces.filter((p) => p.weight > PIECE)).toHaveLength(1);
    expect(plan.pieces.length).toBeGreaterThanOrEqual(4);
  });

  test("a table is its frame in the pieces of the shapes, and its rows are pieces of their own after all the shapes, in order", () => {
    const rows = Array.from({ length: 100 }, () => row(5));
    const table = tbl(rows);
    const plan = planOf(slideOf([sp(1), table, sp(1)]), []);
    const shapePieces = plan.pieces.filter((p) => !p.rows);
    expect(shapePieces.map((p) => p.weight).reduce((a, b) => a + b, 0)).toBe(2 * shapeWeight(sp(1)) + shapeWeight(table));
    expect(shapeWeight(table)).toBe(2 + (table as Extract<Shape, { k: "tbl" }>).cols.length);
    const rowPieces = plan.pieces.filter((p) => p.rows);
    expect(plan.pieces.slice(0, shapePieces.length).every((p) => !p.rows)).toBe(true);
    expect(rowPieces.length).toBeGreaterThan(3);
    expect(rowPieces.every((p) => p.rows!.at === 1 && p.upTo === 3)).toBe(true);
    expect(rowPieces.map((p) => p.rows!.n)).toEqual(rowPieces.map((_, i) => i + 1));
    expect(rowPieces.every((p) => p.weight <= PIECE)).toBe(true);
    expect(rowPieces.reduce((n, p) => n + p.weight, 0)).toBe(rows.reduce((n, r) => n + rowWeight(r), 0));
    expect(plan.entries[1].chunks!.flat()).toEqual(rows);
    expect(plan.entries[1].chunks!.map((c) => c.reduce((n, r) => n + rowWeight(r), 0))).toEqual(rowPieces.map((p) => p.weight));
  });

  test("a row heavier than a piece is a piece of its own; several tables go one after the other", () => {
    const big = row(40, 10);
    expect(rowWeight(big)).toBeGreaterThan(PIECE);
    const plan = planOf(slideOf([tbl([row(1), big, row(1)]), tbl([row(1)])]), []);
    const rowPieces = plan.pieces.filter((p) => p.rows);
    expect(rowPieces.map((p) => [p.rows!.at, p.rows!.n])).toEqual([[0, 1], [0, 2], [0, 3], [1, 1]]);
    expect(rowPieces[1].weight).toBe(rowWeight(big));
  });

  test("a slide of nothing has no pieces, and the plan is made once for a slide", () => {
    const slide = slideOf([]);
    expect(planOf(slide, []).pieces).toEqual([]);
    expect(planOf(slide, [])).toBe(planOf(slide, []));
  });

  test("how much is drawn after some pieces: the shapes that are in and the chunks of each table", () => {
    const plan = planOf(slideOf([sp(1), tbl(Array.from({ length: 60 }, () => row(5))), sp(1)]), []);
    const shapes = plan.pieces.filter((p) => !p.rows).length;
    expect(progressOf(plan, 0)).toEqual({ shapes: 0, chunks: new Map() });
    expect(progressOf(plan, shapes)).toEqual({ shapes: 3, chunks: new Map() });
    expect(progressOf(plan, shapes + 2)).toEqual({ shapes: 3, chunks: new Map([[1, 2]]) });
    expect(progressOf(plan, plan.pieces.length).chunks.get(1)).toBe(plan.entries[1].chunks!.length);
  });
});

describe("which of the slides near the view are drawn", () => {
  const ranked = (weights: number[]) => weights.map((weight, i) => ({ i, weight }));
  test("the nearest are drawn while they fit the budget, and the rest keep their outline", () => {
    expect([...chooseDrawn(ranked([100, 100, 100, 100, 100]), 350)]).toEqual([0, 1, 2]);
    expect([...chooseDrawn(ranked([100, 100]), 1000)]).toEqual([0, 1]);
  });

  test("the nearest is drawn however heavy it is, and nothing after a slide that does not fit is", () => {
    expect([...chooseDrawn(ranked([5000, 10]), 100)]).toEqual([0]);
    expect([...chooseDrawn(ranked([50, 500, 10]), 100)]).toEqual([0]);
    expect(chooseDrawn([], 100).size).toBe(0);
  });
});
