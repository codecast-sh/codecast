// A table of a slide (`a:tbl`): a grid of columns, rows and cells with their spans and text. A table style is
// named by an id and defined by PowerPoint itself, so the three a deck most often names are approximated: the
// default (a colored header row and tinted bands), "no style, table grid" and "no style, no grid". Cells,
// columns, rows and spans are all capped, and a table that runs past a cap keeps the rows it finished.
import { intAttr, eachChild, Walk } from "../filePreview/walk";
import type { Scanner } from "../filePreview/xml";
import { cssColor, readColor, type ColorSpec } from "./color";
import { isFillName, readFill, readLine } from "./fill";
import { DECK_MAX_COLS, DECK_MAX_ROWS, DECK_MAX_ROW_UNITS } from "./limits";
import type { Box, Cell, Row, Shape } from "./model";
import { readText, type TextEnv } from "./text";
import type { Lvl, Style } from "./textStyle";
import { Units } from "./weight";

const NO_GRID = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}";
const GRID = "{5940675A-B579-460E-94D1-54222C63F5DA}";
const ROW_EMU = 370_840;

const spec = (base: string, ...ops: Array<[string, number]>): ColorSpec => ({ base, ops });
const levels = (lvl: Lvl): Style => Array.from({ length: 9 }, () => ({ ...lvl }));

/** Reads the `a:tbl` the scanner has just opened, drawn in `box`. */
export function readTable(sc: Scanner, env: Omit<TextEnv, "units">, box: Box): Shape | undefined {
  const { spend } = env;
  let first = false;
  let band = false;
  let styleId = "";
  const cols: number[] = [];
  const rows: Row[] = [];
  /** The cell that starts a vertical merge, by the column it sits in, so the rows under it can lengthen it. */
  const open: Array<Cell | undefined> = [];

  eachChild(sc, (name) => {
    if (name === "a:tblPr") {
      first = sc.attr("firstRow") === "1" || sc.attr("firstRow") === "true";
      band = sc.attr("bandRow") === "1" || sc.attr("bandRow") === "true";
      eachChild(sc, (n) => {
        if (n === "a:tableStyleId") styleId = sc.text().trim().slice(0, 64);
      });
      return Walk.Done;
    }
    if (name === "a:tblGrid") {
      eachChild(sc, (n) => {
        if (n !== "a:gridCol") return;
        if (cols.length < DECK_MAX_COLS) cols.push(intAttr(sc.attr("w"), 1, 100_000_000, 914_400)!);
        else spend.cut = true;
      });
      return Walk.Done;
    }
    if (name === "a:tr") {
      if (rows.length >= DECK_MAX_ROWS) {
        spend.cut = true;
        return;
      }
      rows.push(readRow(sc, env, rows.length, cols.length, open, { first, band, styleId }));
      return Walk.Done;
    }
    spend.unknown(name);
  });
  if (!rows.length || !cols.length) return undefined;
  return { k: "tbl", ...box, cols, rows };
}

type Look = { first: boolean; band: boolean; styleId: string };

function readRow(sc: Scanner, env: Omit<TextEnv, "units">, index: number, ncols: number, open: Array<Cell | undefined>, look: Look): Row {
  const { spend, pal } = env;
  const row: Row = { h: intAttr(sc.attr("h"), 0, 100_000_000, ROW_EMU)!, cells: [] };
  const plain = look.styleId === NO_GRID || look.styleId === GRID;
  const header = look.first && index === 0;
  // The default style: a colored header with light text, and rows tinted in turn.
  const rowFill = plain ? undefined : header ? cssColor(spec("accent1"), pal) : look.band ? cssColor(spec("accent1", ["tint", index % 2 ? 40_000 : 20_000]), pal) : cssColor(spec("accent1", ["tint", 20_000]), pal);
  const rowStyle: Style = levels(header && !plain ? { b: true, c: spec("lt1") } : { c: spec("dk1") });
  const border = look.styleId === NO_GRID ? undefined : look.styleId === GRID ? cssColor(spec("dk1"), pal) : cssColor(spec("lt1"), pal);
  let col = 0;
  // The text of all the cells of a row shares one cap.
  const units = new Units(DECK_MAX_ROW_UNITS);
  eachChild(sc, (name) => {
    if (name !== "a:tc") {
      spend.unknown(name);
      return;
    }
    const hMerge = sc.attr("hMerge") === "1" || sc.attr("hMerge") === "true";
    const span = intAttr(sc.attr("gridSpan"), 1, DECK_MAX_COLS, 1)!;
    const rowSpan = intAttr(sc.attr("rowSpan"), 1, DECK_MAX_ROWS, 1)!;
    const vMerge = sc.attr("vMerge") === "1" || sc.attr("vMerge") === "true";
    const at = col;
    col += 1;
    let text: ReturnType<typeof readText>;
    let fill: string | undefined;
    let painted: "grad" | "pic" | undefined;
    let anchor: Cell["anchor"];
    let line: string | undefined;
    eachChild(sc, (n) => {
      if (n === "a:txBody") {
        text = readText(sc, { ...env, chain: [...env.chain, rowStyle], units });
        return Walk.Done;
      }
      if (n === "a:tcPr") {
        const a = sc.attr("anchor");
        if (a !== undefined) anchor = a === "ctr" ? "c" : a === "b" ? "b" : "t";
        eachChild(sc, (m) => {
          if (isFillName(m)) {
            const f = readFill(sc);
            if (f === null) fill = "transparent";
            else if (f?.k === "solid") fill = cssColor(f.c, pal) ?? fill;
            else if (f?.k === "grad") {
              fill = cssColor(f.stops[0][1], pal) ?? fill;
              painted = "grad";
            } else if (f?.k === "pic") painted = "pic";
            return Walk.Done;
          }
          if (/^a:ln[LRTB]$/.test(m)) {
            const l = readLine(sc);
            if (l.fill === null) line = "transparent";
            else if (l.fill?.k === "solid") line = line ?? cssColor(l.fill.c, pal);
            return Walk.Done;
          }
          return undefined;
        });
        return Walk.Done;
      }
      spend.unknown(n);
    });
    if (at >= ncols) {
      spend.cut = true;
      return Walk.Done;
    }
    if (vMerge) {
      // A cell under another one's vertical span: it lengthens the one above rather than being a cell. One that is taken sideways too is
      // a part of the cell to its left, which its own row lengthens.
      const above = open[at];
      if (above && !hMerge) above.rowSpan = (above.rowSpan ?? 1) + 1;
      return Walk.Done;
    }
    if (hMerge) {
      // A cell taken by the one to its left ends what came down its column.
      open[at] = undefined;
      return Walk.Done;
    }
    spend.cell();
    // A cell is drawn in one color: a gradient by its first, and a picture not at all.
    if (painted === "grad") spend.said.simpler = true;
    else if (painted === "pic") spend.omit("images");
    const cell: Cell = { paras: text?.paras ?? [] };
    if (span > 1) cell.span = Math.min(span, ncols - at);
    if (rowSpan > 1) {
      cell.rowSpan = 1;
      open[at] = cell;
    } else open[at] = undefined;
    const f = fill ?? rowFill;
    if (f) cell.fill = f;
    if (header && !plain) cell.head = true;
    if (anchor && anchor !== "t") cell.anchor = anchor;
    const b = line ?? border;
    if (b) cell.line = b;
    row.cells.push(cell);
    return Walk.Done;
  });
  return row;
}
