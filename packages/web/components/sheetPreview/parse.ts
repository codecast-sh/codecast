// A spreadsheet file as the preview shows it: tabs of display text, capped.
// Pure bytes in, plain data out, so it runs the same in the worker and on the
// main thread (where a browser has no workers). A workbook goes through the
// editor's own reader in its read-only mode, which keeps what Excel cached and
// never reads a formula; delimited text is decoded by what the bytes are.
import { detectSeparator, parseDelimited, type CellStyle, type DelimitedCap } from "@codecast/shared/artifacts/sheets";
import { SheetFileError } from "../sheets/importFile";
import { readXlsxPreview } from "../sheets/xlsxPreview";
import { isWorkbookName } from "./kind";
import { isNumberText } from "./numberText";
import {
  SHEET_PREVIEW_MAX_CELL_CHARS,
  SHEET_PREVIEW_MAX_CELLS,
  SHEET_PREVIEW_MAX_CHARS,
  SHEET_PREVIEW_MAX_COLS,
  SHEET_PREVIEW_MAX_LINKS,
  SHEET_PREVIEW_MAX_ROWS,
  SHEET_PREVIEW_MAX_SHEETS,
  SHEET_PREVIEW_MAX_SLOTS,
  SHEET_PREVIEW_ZIP,
} from "./limits";

export type SheetPreviewTab = {
  name: string;
  /** The cells that fit, as the text a person reads. Rows may be ragged. */
  rows: string[][];
  /** How many rows and columns the file has, so a footer can say what is not drawn. */
  totalRows: number;
  totalCols: number;
  frozen?: { rows: number; cols: number };
  widths?: Array<{ col: number; w: number }>;
  /** The looks the tab uses, and per row of `rows` one index into them for each column (0 is none). */
  looks?: CellStyle[];
  lookRows?: Array<Uint16Array | null>;
  /** Cells that link out, only to http(s) and mailto addresses. */
  links?: Array<{ col: number; row: number; href: string }>;
  /** The day (a serial) of each cell drawn as the reader's own short date, by row and then column, which is what a copy writes. */
  days?: Map<number, Map<number, number>>;
  /** Formulas the file holds no result for: they draw as blank cells, so the footer counts them. */
  uncalculated?: number;
};

/** `omittedSheets` counts the sheets left out because the workbook has more than a preview keeps. */
export type SheetPreviewData = { tabs: SheetPreviewTab[]; omittedSheets: number };

/**
 * Why a preview failed, in words a person can act on. `code` tells a file we refused from one we could not read.
 * `limitBytes` is the file size it went past; a file can also be too large in what it unpacks to, which names none.
 */
export type SheetPreviewFailure = { message: string; code: "encrypted" | "too-large" | "timeout" | "download" | "invalid"; limitBytes?: number };

export function isDelimitedName(name: string): boolean {
  return /\.(csv|tsv|txt)$/i.test(name);
}

/**
 * Text from the bytes of a delimited file: a byte-order mark names its
 * encoding, valid UTF-8 is UTF-8, and anything else is the Windows Western
 * code page, which is what a spreadsheet exports when it is not asked for
 * UTF-8. Decoding never throws and never reads past the end.
 */
export function decodeDelimited(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

const clip = (v: string) => (v.length > SHEET_PREVIEW_MAX_CELL_CHARS ? v.slice(0, SHEET_PREVIEW_MAX_CELL_CHARS) : v);

/** How many rows are read to tell what a column holds. */
const HEADER_SAMPLE = 200;

/** The header line of a data file as a sheet would show one: bold, and over a column of numbers against the right edge as they are. A first line that holds a number is data. */
function headerLooks(rows: string[][]): Pick<SheetPreviewTab, "looks" | "lookRows"> {
  const head = rows[0];
  if (!head.some(Boolean) || head.some(isNumberText)) return {};
  const sample = rows.slice(1, 1 + HEADER_SAMPLE);
  const overNumbers = head.map((_, c) => {
    const filled = sample.map((r) => r[c]).filter(Boolean);
    return filled.length > 0 && filled.filter(isNumberText).length * 2 > filled.length;
  });
  return { looks: [{ b: true }, { b: true, al: "right" }], lookRows: [Uint16Array.from(overNumbers, (n) => (n ? 2 : 1))] };
}

function delimitedTab(name: string, bytes: Uint8Array): SheetPreviewTab {
  const text = decodeDelimited(bytes);
  const { sep, start } = detectSeparator(text);
  // Only the rows and columns that fit are kept; the rest of the text is read and counted.
  const cap: DelimitedCap = { rows: SHEET_PREVIEW_MAX_ROWS, cols: SHEET_PREVIEW_MAX_COLS };
  const grid = parseDelimited(start ? text.slice(start) : text, /\.tsv$/i.test(name) ? "\t" : sep, cap);
  const stats = cap.stats ?? { rows: grid.length, cols: 0 };
  // A file that ends in blank lines does not have those rows.
  while (grid.length && grid[grid.length - 1].every((c) => c === "")) grid.pop();
  const rows = grid.map((r) => r.map(clip));
  // The first line of a data file is its header: it stays put while the rest scrolls.
  return { name: name.replace(/\.[^.]+$/, "") || "Sheet", rows, totalRows: Math.max(stats.rows, rows.length), totalCols: stats.cols, ...(rows.length > 1 ? { frozen: { rows: 1, cols: 0 }, ...headerLooks(rows) } : {}) };
}

/** Reads a spreadsheet file into preview tabs. Rejects with a SheetFileError for a file it declines. */
export async function parseSheetPreview(bytes: Uint8Array, name: string, locale?: string): Promise<SheetPreviewData> {
  if (/\.xls$/i.test(name)) throw new SheetFileError("Old .xls files can't be previewed", "invalid");
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isWorkbookName(name) || (isZip && !isDelimitedName(name))) {
    const { tables, omittedSheets } = await readXlsxPreview(bytes, {
      rows: SHEET_PREVIEW_MAX_ROWS,
      cols: SHEET_PREVIEW_MAX_COLS,
      cellChars: SHEET_PREVIEW_MAX_CELL_CHARS,
      cells: SHEET_PREVIEW_MAX_CELLS,
      chars: SHEET_PREVIEW_MAX_CHARS,
      sheets: SHEET_PREVIEW_MAX_SHEETS,
      slots: SHEET_PREVIEW_MAX_SLOTS,
      links: SHEET_PREVIEW_MAX_LINKS,
      zip: SHEET_PREVIEW_ZIP,
    }, locale);
    if (!tables.length) throw new SheetFileError("This workbook has no visible sheets", "invalid");
    return {
      omittedSheets,
      tabs: tables.map((t) => ({
        name: t.name,
        rows: t.grid,
        totalRows: t.rows,
        totalCols: t.cols,
        ...(t.frozen ? { frozen: t.frozen } : {}),
        ...(t.widths ? { widths: t.widths } : {}),
        ...(t.looks ? { looks: t.looks, lookRows: t.lookRows } : {}),
        ...(t.links ? { links: t.links } : {}),
        ...(t.days ? { days: t.days } : {}),
        ...(t.uncalculated ? { uncalculated: t.uncalculated } : {}),
      })),
    };
  }
  return { tabs: [delimitedTab(name, bytes)], omittedSheets: 0 };
}

/** A failure as the data a worker can send back and a card can show. */
export function failureOf(e: unknown): SheetPreviewFailure {
  if (e instanceof SheetFileError) return { message: e.message, code: e.code };
  return { message: "This file couldn't be read", code: "invalid" };
}
