// What a thing costs to draw, in one measure for everything a slide holds: a run, a paragraph, a shape, a cell, a row, a
// table, a slide. It is the document's measure (docPreview/layout.ts: a unit is about a run, 100 characters or a line
// break), so a piece of the same number of units takes about as long to draw wherever it comes from. The reader keeps no
// shape or row heavier than its cap in these units, the page cuts a slide into pieces of about `PIECE` of them and lets
// the pacer give a frame no more than `FRAME_UNITS`, and the deck sizes its drawn slides by them.
import { CHARS_PER_UNIT, LINES_PER_UNIT, PIECE, once, piecesOf, splitEnds } from "../docPreview/layout";
import type { Cell, Para, Row, Shape, Slide } from "./model";

export { PIECE, piecesOf, splitEnds };

/** A paragraph's own cost, before its runs and its text. */
export const PARA_UNITS = 3;

/** What `chars` characters and `lines` line breaks cost. */
export const textUnits = (chars: number, lines: number): number => Math.ceil(chars / CHARS_PER_UNIT) + Math.ceil(lines / LINES_PER_UNIT);

export function paraWeight(p: Para): number {
  return once(p, (q) => {
    let chars = 0;
    let lines = 0;
    for (const run of q.runs) {
      chars += run.t.length;
      // A plain loop: a run of millions of line breaks is counted in a few milliseconds, where one `indexOf` call for each took a quarter of a second.
      for (let i = 0; i < run.t.length; i++) if (run.t.charCodeAt(i) === 10) lines++;
    }
    return PARA_UNITS + q.runs.length + textUnits(chars, lines);
  });
}

export const parasWeight = (paras: readonly Para[]): number => paras.reduce((n, p) => n + paraWeight(p), 0);

export const cellWeight = (c: Cell): number => once(c, (x) => 2 + parasWeight(x.paras));
export const rowWeight = (r: Row): number => once(r, (x) => 1 + x.cells.reduce((n, c) => n + cellWeight(c), 0));
export const rowsWeight = (rows: readonly Row[]): number => rows.reduce((n, r) => n + rowWeight(r), 0);

/** What a shape costs to put on the page by itself: a table counts as its frame, because its rows are drawn a piece at a time after it. */
export function shapeWeight(s: Shape): number {
  // A shape that is not an object cannot be drawn and weighs a frame: the slide that holds it shows itself broken.
  if (typeof s !== "object" || s === null) return 2;
  return once(s, (x) => (x.k === "sp" && x.text ? 2 + parasWeight(x.text.paras) : 2));
}

const wholeKnown = new WeakMap<Shape, number>();
/** What a shape costs when everything it holds is drawn, rows of a table included. */
export function drawnWeight(s: Shape): number {
  if (typeof s !== "object" || s === null || s.k !== "tbl") return shapeWeight(s);
  let w = wholeKnown.get(s);
  if (w === undefined) wholeKnown.set(s, (w = shapeWeight(s) + rowsWeight(s.rows)));
  return w;
}

const layerKnown = new WeakMap<Shape[], number>();
/** What a master's or layout's shapes cost, every slide that shows them drawing them again. */
export function layerWeight(shapes: Shape[]): number {
  let w = layerKnown.get(shapes);
  if (w === undefined) layerKnown.set(shapes, (w = shapes.reduce((n, s) => n + drawnWeight(s), 0)));
  return w;
}

const slideKnown = new WeakMap<Slide, number>();
/** What a slide costs when it is drawn whole: its own shapes and those of the layers it shows. */
export function slideWeight(slide: Slide, layers: Shape[][]): number {
  let w = slideKnown.get(slide);
  if (w === undefined) slideKnown.set(slide, (w = slide.shapes.reduce((n, s) => n + drawnWeight(s), 0) + slide.layers.reduce((n, l) => n + layerWeight(layers[l] ?? []), 0)));
  return w;
}

/** The units a text body may still take, spent as the reader goes so that text past the cap is never kept. */
export class Units {
  used = 0;
  constructor(readonly cap: number) {}

  /** Whether a paragraph of `runs` runs, `chars` characters and `lines` line breaks fits with those already taken. */
  fits(runs: number, chars: number, lines: number): boolean {
    return this.used + PARA_UNITS + runs + textUnits(chars, lines) <= this.cap;
  }
  /** How many more characters a paragraph holding `runs` runs, `chars` characters and `lines` line breaks may take, or -1 when not even its next run fits. */
  roomFor(runs: number, chars: number, lines: number): number {
    const free = this.cap - this.used - PARA_UNITS - runs - lines;
    return free < 0 ? -1 : Math.max(0, free * CHARS_PER_UNIT - chars);
  }
  /** Whether another paragraph, even an empty one with a run, still fits. */
  get full(): boolean {
    return !this.fits(1, 0, 0);
  }
  take(p: Para): void {
    this.used += paraWeight(p);
  }
}
