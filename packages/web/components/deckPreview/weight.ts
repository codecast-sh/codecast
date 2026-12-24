// What a thing costs to draw, in one measure for everything a slide holds: a run, a paragraph, a shape, a cell, a row, a
// table, a slide. It is the document's measure (docPreview/layout.ts: a unit is about a run, 100 plain characters or a
// line). Ordinary text in any script costs a plain character, whatever its letters. A tab, a line break, a word longer
// than `WORD_CHARS` and a script the browser shapes word by word (Arabic, Thai, Indic) cost by their ticks, so a piece
// of the same number of units takes about as long to draw wherever it comes from. The reader keeps no
// shape or row heavier than its cap in these units, the page cuts a slide into pieces of about `PIECE` of them and lets
// the pacer give a frame no more than `FRAME_UNITS`, and the deck sizes its drawn slides by them.
import { PIECE, TICKS_PER_UNIT, once, piecesOf, splitEnds, ticksOf, wordAfter } from "../docPreview/layout";
import type { Cell, Para, Row, Shape, Slide } from "./model";

export { PIECE, piecesOf, splitEnds };

/** A paragraph's own cost, before its runs and its text. */
export const PARA_UNITS = 3;

/** What text of `ticks` ticks of layout costs (`ticksOf`: a plain character or a letter of ordinary text is a tick or two, a tab or a line break a hundred). */
export const textUnits = (ticks: number): number => Math.ceil(ticks / TICKS_PER_UNIT);

export function paraWeight(p: Para): number {
  return once(p, (q) => {
    let ticks = 0;
    let word = 0; // a word goes on across runs, as the reader counted it and as the browser lays it out
    for (const run of q.runs) {
      ticks += ticksOf(run.t, word);
      word = wordAfter(run.t, word);
    }
    return PARA_UNITS + q.runs.length + textUnits(ticks);
  });
}

export const parasWeight = (paras: readonly Para[]): number => paras.reduce((n, p) => n + paraWeight(p), 0);

export const cellWeight = (c: Cell): number => once(c, (x) => 2 + parasWeight(x.paras));
export const rowWeight = (r: Row): number => once(r, (x) => 1 + x.cells.reduce((n, c) => n + cellWeight(c), 0));
export const rowsWeight = (rows: readonly Row[]): number => rows.reduce((n, r) => n + rowWeight(r), 0);

/** What a shape costs to put on the page by itself: a table counts as its frame and one for each column (a `col` is an element), because its rows are drawn a piece at a time after it. */
export function shapeWeight(s: Shape): number {
  // A shape that is not an object cannot be drawn and weighs a frame: the slide that holds it shows itself broken.
  if (typeof s !== "object" || s === null) return 2;
  return once(s, (x) => (x.k === "sp" && x.text ? 2 + parasWeight(x.text.paras) : x.k === "tbl" ? 2 + x.cols.length : 2));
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

  /** Whether a paragraph of `runs` runs and `ticks` ticks of text fits with those already taken. */
  fits(runs: number, ticks: number): boolean {
    return this.used + PARA_UNITS + runs + textUnits(ticks) <= this.cap;
  }
  /** How many more ticks of text a paragraph holding `runs` runs and `ticks` ticks may take, or -1 when not even its next run fits. */
  roomFor(runs: number, ticks: number): number {
    const free = this.cap - this.used - PARA_UNITS - runs;
    return free < 0 ? -1 : Math.max(0, free * TICKS_PER_UNIT - ticks);
  }
  take(p: Para): void {
    this.used += paraWeight(p);
  }
}
