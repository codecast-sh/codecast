// A table: its rows and cells, the merges between them (a cell that starts a vertical merge and the cells under it that continue it),
// and the widths a row may have. The blocks of a cell are read by whoever asks (the body), so that neither imports the other.
import { snapColor } from "../sheets/paletteHex";
import type { Ctx } from "./context";
import type { Depth } from "./body";
import { fieldMarksOf } from "./fields";
import { DOC_PREVIEW_MAX_COLS, DOC_PREVIEW_MAX_ROWSPAN, DOC_PREVIEW_MAX_SPAN, DOC_PREVIEW_MAX_TABLE_DEPTH } from "./limits";
import type { Block, Cell, Row } from "./model";
import { eachChild, intAttr, isOn, Walk } from "../filePreview/walk";
import { Cut, type Scanner } from "../filePreview/xml";

type WalkResult = (typeof Walk)[keyof typeof Walk] | void;
/** Reads the child `name` of a cell as a block (a paragraph, a table, a container), and says whether it did. */
export type CellChild = (ctx: Ctx, sc: Scanner, name: string, out: Block[], d: Depth) => WalkResult;

const HEX6 = /^[0-9a-fA-F]{6}$/;

export function readTable(ctx: Ctx, sc: Scanner, out: Block[], d: Depth, child: CellChild): void {
  if (d.table >= DOC_PREVIEW_MAX_TABLE_DEPTH) {
    ctx.spendBlock();
    out.push({ k: "ph", what: "nested" });
    sc.skip();
    return;
  }
  const rows: Row[] = [];
  /** The cell that starts a vertical merge, by the column it sits in, so the rows under it can lengthen it. */
  const open: Array<Cell | undefined> = [];
  const inner: Depth = { table: d.table + 1, box: d.box };
  // The table is a block from its first row on: its place is taken now, so that a table which runs out of budget
  // can still be kept as far as it got.
  ctx.spendBlock();
  try {
    eachChild(sc, (name) => {
      if (name === "w:tr") {
        readRow(ctx, sc, rows, open, inner, child);
        return Walk.Done;
      }
      // Rows may sit inside a content control or a custom XML element, as they do in a form.
      if (name === "w:sdt" || name === "w:sdtContent" || name === "w:customXml") return Walk.Into;
      ctx.unknown(name);
    });
  } catch (e) {
    // A table that ran out of budget keeps the rows it finished.
    if (e instanceof Cut && rows.length) out.push({ k: "table", rows });
    throw e;
  }
  if (rows.length) out.push({ k: "table", rows });
}

/** The columns a cell at `col` may span: past the row's cap it is cut short, and the document says so. */
function fit(ctx: Ctx, col: number, span: number): number {
  const room = DOC_PREVIEW_MAX_COLS - col;
  if (span <= room) return span;
  ctx.cut = true;
  return room;
}

function readRow(ctx: Ctx, sc: Scanner, rows: Row[], open: Array<Cell | undefined>, d: Depth, child: CellChild): void {
  ctx.spendCell();
  const row: Row = { cells: [] };
  let col = 0;
  let deleted = false;
  eachChild(sc, (name) => {
    if (name === "w:trPr") {
      eachChild(sc, (n) => {
        if (n === "w:tblHeader" && isOn(sc.attr("w:val"))) row.head = true;
        else if (n === "w:del") deleted = true;
        else if (n === "w:gridBefore") {
          const before = intAttr(sc.attr("w:val"), 0, DOC_PREVIEW_MAX_SPAN, 0) ?? 0;
          const span = before > 0 ? fit(ctx, col, before) : 0;
          if (span > 0) {
            ctx.cell(row, { blocks: [], ...(span > 1 ? { span } : {}) });
            col += span;
          }
        }
      });
      return Walk.Done;
    }
    if (name === "w:tc" && deleted) {
      // A row a tracked change deleted is not read: what it holds is not shown, and only its field marks and the merges it
      // starts count (a merge begun in a row that is gone is not one the next row continues).
      col = readCell(ctx, sc, row, open, col, d, child, true);
      return Walk.Done;
    }
    if (name === "w:tc") {
      // A row past its columns is cut where it is: the cells that would come after it are not read.
      if (col >= DOC_PREVIEW_MAX_COLS) {
        ctx.cut = true;
        return;
      }
      col = readCell(ctx, sc, row, open, col, d, child);
      return Walk.Done;
    }
    if (name === "w:sdt" || name === "w:sdtContent" || name === "w:customXml") return Walk.Into;
    ctx.unknown(name);
  });
  if (!deleted) rows.push(row);
}

/**
 * Reads one cell into `row` and returns the column after it. A cell that continues a merge from above is not a cell: it lengthens the one
 * above, when it spans the same columns and the one above is not yet as long as a merge may be. Any other is a cell of its own.
 */
function readCell(ctx: Ctx, sc: Scanner, row: Row, open: Array<Cell | undefined>, col: number, d: Depth, child: CellChild, deadRow = false): number {
  let span = 1;
  let merge: "restart" | "continue" | undefined;
  let fill: Cell["fill"];
  // A cell a tracked change deleted (`w:cellDel`) is as gone as a cell in a deleted row. Its properties come first, before its content.
  let dead = deadRow;
  const blocks: Block[] = [];
  eachChild(sc, (name) => {
    if (name === "w:tcPr") {
      eachChild(sc, (n) => {
        if (n === "w:gridSpan") span = intAttr(sc.attr("w:val"), 1, DOC_PREVIEW_MAX_SPAN, 1) ?? 1;
        else if (n === "w:vMerge") merge = sc.attr("w:val") === "restart" ? "restart" : "continue";
        else if (n === "w:cellDel") dead = true;
        else if (n === "w:shd") {
          const v = sc.attr("w:fill") ?? "";
          if (HEX6.test(v)) fill = snapColor(v, "fill");
        }
      });
      return Walk.Done;
    }
    if (dead) {
      fieldMarksOf(ctx, sc);
      return Walk.Done;
    }
    return child(ctx, sc, name, blocks, d);
  });
  span = fit(ctx, col, span);
  if (dead) {
    ctx.spendCell();
    // A merge that a deleted cell began is gone with it; one it only continues goes on through it.
    if (merge !== "continue") for (let i = 0; i < span; i++) open[col + i] = undefined;
    return col + span;
  }
  const above = merge === "continue" ? open[col] : undefined;
  let capped = false;
  if (merge === "continue" && above && (above.span ?? 1) === span) {
    if ((above.rowSpan ?? 1) < DOC_PREVIEW_MAX_ROWSPAN) {
      ctx.spendCell();
      above.rowSpan = (above.rowSpan ?? 1) + 1;
      return col + span;
    }
    // A merge as long as one may be ends here, and the document says so; the rows after it go on under a cell of their own.
    ctx.cut = true;
    capped = true;
  }
  // A continuation with nothing above it (the row that began the merge is gone, or never was), one that does not span what the
  // cell above does (it would make the table wider than any row), and one past the longest merge, is a cell of its own.
  const cell: Cell = { blocks };
  if (span > 1) cell.span = span;
  if (fill) cell.fill = fill;
  // A cell that starts a merge, or takes one over where the last was cut, is the one the cells under it continue.
  open[col] = merge === "restart" || capped ? cell : undefined;
  for (let i = 1; i < span; i++) open[col + i] = undefined;
  ctx.cell(row, cell);
  return col + span;
}
