// A selection in the preview grid: two corners (1-based row and column), and
// what copying it puts on the clipboard.
import { toTsv } from "@codecast/shared/artifacts/sheets";

export type Pos = { r: number; c: number };
export type Sel = { a: Pos; b: Pos };
export type Range = { r0: number; r1: number; c0: number; c1: number };

/** The rectangle between the two corners, whichever way it was dragged. */
export function rangeOf(sel: Sel): Range {
  return { r0: Math.min(sel.a.r, sel.b.r), r1: Math.max(sel.a.r, sel.b.r), c0: Math.min(sel.a.c, sel.b.c), c1: Math.max(sel.a.c, sel.b.c) };
}

/**
 * The selected cells as tab-separated text, the way Excel and Sheets paste. A short row reads as empty cells.
 * A cell in `copies` is drawn in a form a sheet would misread (06/01/2024 reads as June), so it goes out as the text there (2024-01-06).
 */
export function rangeText(rows: string[][], r: Range, copies?: Map<number, Map<number, string>>): string {
  return toTsv(rows.slice(r.r0 - 1, r.r1).map((row, i) => {
    const own = copies?.get(r.r0 + i);
    return Array.from({ length: r.c1 - r.c0 + 1 }, (_, j) => own?.get(r.c0 + j) ?? row[r.c0 - 1 + j] ?? "");
  }));
}
