// How the page draws slides: the pieces one slide is cut into, and which of the slides near the view are drawn at all.
// Nothing a slide holds is drawn in the render that makes the slide near. The shapes come onto the page in pieces of whole
// shapes (the layers' first, then the slide's own, in their order), a table counts in them as its frame, and its rows come
// after all the shapes in pieces of their own. Every piece is the same measure (weight.ts) and waits in the pacer's line.
import type { Row, Shape, Slide } from "./model";
import { PIECE, piecesOf, rowWeight, shapeWeight, splitEnds } from "./weight";

/** What the slides near the view may weigh together, in units: past it the nearest to the middle of the view are drawn and the rest keep their outline. */
export const NEAR_UNITS = 12_000;

export type Entry = { key: string; shape: Shape; /** The rows of a table, in pieces. */ chunks?: Row[][] };
/** What one turn of the pacer draws: `upTo` entries are on the page after it, and for a piece of rows, `n` pieces of the rows of entry `at`. */
export type Piece = { weight: number; upTo: number; rows?: { at: number; n: number } };
export type Plan = { entries: Entry[]; pieces: Piece[]; layers: number };

const known = new WeakMap<Slide, Plan>();

/** The pieces of a slide, made once: they are the same for every render of it. */
export function planOf(slide: Slide, layers: Shape[][]): Plan {
  let plan = known.get(slide);
  if (plan) return plan;
  const entries: Entry[] = [];
  let shown = 0;
  for (const l of slide.layers) {
    for (const [i, shape] of (layers[l] ?? []).entries()) entries.push({ key: `${l}.${i}`, shape });
    shown += layers[l]?.length ?? 0;
  }
  slide.shapes.forEach((shape, i) => entries.push({ key: String(i), shape }));
  const pieces: Piece[] = [];
  let from = 0;
  for (const end of splitEnds(entries, (e) => shapeWeight(e.shape), PIECE)) {
    pieces.push({ weight: entries.slice(from, end).reduce((n, e) => n + shapeWeight(e.shape), 0), upTo: end });
    from = end;
  }
  entries.forEach((e, at) => {
    if (e.shape.k !== "tbl") return;
    const rows = e.shape.rows;
    e.chunks = piecesOf(rows, splitEnds(rows, rowWeight, PIECE));
    e.chunks.forEach((chunk, n) => pieces.push({ weight: chunk.reduce((m, r) => m + rowWeight(r), 0), upTo: entries.length, rows: { at, n: n + 1 } }));
  });
  plan = { entries, pieces, layers: shown };
  known.set(slide, plan);
  return plan;
}

/** What is on the page once `drawn` pieces are in: how many entries, and for each table by its entry, how many pieces of its rows. */
export function progressOf(plan: Plan, drawn: number): { shapes: number; chunks: Map<number, number> } {
  const chunks = new Map<number, number>();
  for (let i = 0; i < drawn; i++) {
    const rows = plan.pieces[i].rows;
    if (rows) chunks.set(rows.at, rows.n);
  }
  return { shapes: drawn ? plan.pieces[drawn - 1].upTo : 0, chunks };
}

/** Of the slides near the view, nearest first, the ones that are drawn: from the nearest while they fit the budget, and the nearest always. */
export function chooseDrawn(ranked: ReadonlyArray<{ i: number; weight: number }>, budget: number): Set<number> {
  const out = new Set<number>();
  let spent = 0;
  for (const { i, weight } of ranked) {
    if (out.size && spent + weight > budget) break;
    out.add(i);
    spent += weight;
  }
  return out;
}
