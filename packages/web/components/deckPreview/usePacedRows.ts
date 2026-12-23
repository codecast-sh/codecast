// The rows of a big table, drawn a piece at a time. Every cell is a few elements and the browser lays the whole table
// out once per frame, so a table of 19,200 cells drawn in one commit was a task of 600 ms. The pieces wait in the same
// line every long list in a preview shares (filePreview/pace.ts), so no frame is given more than a few pieces.
import { useMemo, useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { paced } from "../filePreview/pace";
import type { Row } from "./model";

/** What a cell costs to draw, in the pacer's units: a frame holds about 1,300 cells. */
export const CELL_UNITS = 1.5;
/** A piece is about this many units, and always whole rows. */
export const PIECE_UNITS = 1_000;

/** `rows` cut into pieces of whole rows, and what each costs. */
export function piecesOf(rows: Row[]): { pieces: Row[][]; weights: number[] } {
  const pieces: Row[][] = [];
  const weights: number[] = [];
  let piece: Row[] = [];
  let weight = 0;
  for (const row of rows) {
    piece.push(row);
    weight += Math.ceil(row.cells.length * CELL_UNITS);
    if (weight >= PIECE_UNITS) {
      pieces.push(piece);
      weights.push(weight);
      piece = [];
      weight = 0;
    }
  }
  if (piece.length) {
    pieces.push(piece);
    weights.push(weight);
  }
  return { pieces, weights };
}

/** The pieces of rows drawn so far: the first at once, the others as the pacer lets them through. */
export function usePacedRows(rows: Row[]): Row[][] {
  const plan = useMemo(() => piecesOf(rows), [rows]);
  const [drawn, setDrawn] = useState(1);
  // A table that is replaced starts again from its first piece.
  const [seen, setSeen] = useState(rows);
  if (seen !== rows) {
    setSeen(rows);
    setDrawn(1);
  }
  useWatchEffect(() => {
    if (drawn >= plan.pieces.length) return;
    // Registered from an effect: a render that is dropped leaves nothing in line, and an unmount takes it out.
    return paced(plan.weights[drawn], () => setDrawn((n) => n + 1));
  }, [drawn, plan]);
  return plan.pieces.slice(0, drawn);
}
