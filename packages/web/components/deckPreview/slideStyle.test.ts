// What a slide that is not drawn (or not drawn yet) still says: its words, in reading order, cut at a fixed length.
// Run: bun test components/deckPreview/slideStyle.test.ts
import { describe, expect, test } from "bun:test";
import { DECK_MAX_OUTLINE_CHARS } from "./limits";
import type { Row, Shape, Slide } from "./model";
import { diagonalStyle, outlineOf } from "./slideStyle";

const para = (t: string) => ({ runs: [{ t }], sz: 18, c: "#000000", f: "sans" as const });
const sp = (...lines: string[]): Shape => ({ k: "sp", x: 0, y: 0, w: 1, h: 1, geom: "rect", text: { paras: lines.map(para), anchor: "t", ins: [0, 0, 0, 0] } });
const head = (t: string): Shape => ({ ...(sp(t) as Extract<Shape, { k: "sp" }>), text: { paras: [para(t)], anchor: "t", ins: [0, 0, 0, 0], head: true } });
const row = (t: string): Row => ({ h: 1, cells: [{ paras: [para(t)] }] });
const tbl = (...rows: string[]): Shape => ({ k: "tbl", x: 0, y: 0, w: 1, h: 1, cols: [1], rows: rows.map(row) });
const pic = (alt: string): Shape => ({ k: "pic", x: 0, y: 0, w: 1, h: 1, at: 0, alt });
const slide = (...shapes: Shape[]): Slide => ({ title: "", layers: [], shapes });

describe("a line", () => {
  const at = (rot: number | undefined, extra = {}) => diagonalStyle({ x: 0, y: 40, w: 100, h: 20, ...(rot ? { rot } : {}), ...extra }, undefined, 100);

  test("goes from corner to corner of its box, down or up", () => {
    expect(at(undefined)).toMatchObject({ left: "0cqw", top: "40cqw", width: "101.9804cqw", transform: "rotate(11.3099deg)" });
    expect(at(undefined, { fv: true })).toMatchObject({ left: "0cqw", top: "60cqw", transform: "rotate(-11.3099deg)" });
  });

  test("is turned about the middle of its box when the shape is", () => {
    // The top left corner of a box of 100 by 20, turned a quarter about its middle (50, 50), is at (60, 0).
    expect(at(90)).toMatchObject({ left: "60cqw", top: "0cqw", transform: "rotate(101.3099deg)" });
    expect(at(180)).toMatchObject({ left: "100cqw", top: "60cqw", transform: "rotate(191.3099deg)" });
  });
});

describe("the outline of a slide", () => {
  test("says the number of the slide where a number field is", () => {
    const numbered = sp("x") as Extract<Shape, { k: "sp" }>;
    numbered.text!.paras[0].runs = [{ t: "Page " }, { t: "", n: true }];
    expect(outlineOf(slide(numbered), undefined, 12)).toBe("Page 12");
  });

  test("the words of its shapes, its tables and its pictures in reading order, and not the title, which is a heading", () => {
    expect(outlineOf(slide(head("Title"), sp("one", "two"), tbl("a", "b"), pic("a chart"), sp("three")))).toBe("one\ntwo\na\nb\na chart\nthree");
  });

  test("it is cut at a fixed length however much text there is", () => {
    const long = outlineOf(slide(sp("x".repeat(DECK_MAX_OUTLINE_CHARS * 3))));
    expect(long).toHaveLength(DECK_MAX_OUTLINE_CHARS);
    const many = outlineOf(slide(...Array.from({ length: 300 }, (_, i) => sp(`line number ${i} of the slide`))));
    expect(many.length).toBeLessThanOrEqual(DECK_MAX_OUTLINE_CHARS);
    expect(many.length).toBeGreaterThan(DECK_MAX_OUTLINE_CHARS - 40);
  });

  test("it stops looking at shapes once it has enough: what comes after the cap is never read", () => {
    let read = 0;
    const late = new Proxy(sp("never"), { get: (t, k, r) => (read++, Reflect.get(t, k, r)) });
    outlineOf(slide(sp("y".repeat(DECK_MAX_OUTLINE_CHARS + 10)), late, late));
    expect(read).toBe(0);
  });

  test("what is already on the page is left out: shapes that are in, and the rows of a table that are in", () => {
    const s = slide(sp("one"), tbl("r1", "r2", "r3"), sp("two"), pic("alt"));
    expect(outlineOf(s, { shapes: 0, rows: () => 0 })).toBe("one\nr1\nr2\nr3\ntwo\nalt");
    expect(outlineOf(s, { shapes: 1, rows: () => 0 })).toBe("r1\nr2\nr3\ntwo\nalt");
    expect(outlineOf(s, { shapes: 2, rows: (at) => (at === 1 ? 2 : 0) })).toBe("r3\ntwo\nalt");
    expect(outlineOf(s, { shapes: 4, rows: () => 3 })).toBe("");
  });
});
