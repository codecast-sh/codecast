// A spreadsheet file as the preview shows it: tabs of display text, capped.
// Pure bytes in, plain data out, so it runs the same in the worker and on the
// main thread (where a browser has no workers). A workbook goes through the
// editor's own reader in its read-only mode, which keeps what Excel cached and
// never reads a formula; delimited text is decoded by what the bytes are.
import { parseDelimited, parseTable, type CellStyle } from "@codecast/shared/artifacts/sheets";
import { readXlsxPreview, SheetFileError } from "../sheets/importFile";
import { isWorkbookName } from "./kind";
import { SHEET_PREVIEW_MAX_CELL_CHARS, SHEET_PREVIEW_MAX_COLS, SHEET_PREVIEW_MAX_ROWS, SHEET_PREVIEW_ZIP } from "./limits";

export type SheetPreviewTab = {
  name: string;
  /** The cells that fit, as the text a person reads. Rows may be ragged. */
  rows: string[][];
  /** How many rows and columns the file has, so a footer can say what is not drawn. */
  totalRows: number;
  totalCols: number;
  frozen?: { rows: number; cols: number };
  widths?: Array<{ col: number; w: number }>;
  styles?: Array<{ col: number; row: number; style: CellStyle }>;
  /** Cells that link out, only to http(s) and mailto addresses. */
  links?: Array<{ col: number; row: number; href: string }>;
};

export type SheetPreviewData = { tabs: SheetPreviewTab[] };

/** Why a preview failed, in words a person can act on. `code` tells a file we refused from one we could not read. */
export type SheetPreviewFailure = { message: string; code: "encrypted" | "too-large" | "invalid" };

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

function delimitedTab(name: string, bytes: Uint8Array): SheetPreviewTab {
  const text = decodeDelimited(bytes);
  const grid = /\.tsv$/i.test(name) ? parseDelimited(text, "\t") : parseTable(text);
  // A file that ends in blank lines does not have those rows.
  while (grid.length && grid[grid.length - 1].every((c) => c === "")) grid.pop();
  const totalCols = grid.reduce((n, r) => Math.max(n, r.length), 0);
  const rows = grid.slice(0, SHEET_PREVIEW_MAX_ROWS).map((r) => r.slice(0, SHEET_PREVIEW_MAX_COLS).map(clip));
  // The first line of a data file is its header: it stays put while the rest scrolls.
  return { name: name.replace(/\.[^.]+$/, "") || "Sheet", rows, totalRows: grid.length, totalCols, ...(rows.length > 1 ? { frozen: { rows: 1, cols: 0 } } : {}) };
}

/** Reads a spreadsheet file into preview tabs. Rejects with a SheetFileError for a file it declines. */
export async function parseSheetPreview(bytes: Uint8Array, name: string): Promise<SheetPreviewData> {
  if (/\.xls$/i.test(name)) throw new SheetFileError("Old .xls files can't be previewed", "invalid");
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isWorkbookName(name) || (isZip && !isDelimitedName(name))) {
    const limits = { rows: SHEET_PREVIEW_MAX_ROWS, cols: SHEET_PREVIEW_MAX_COLS, zip: SHEET_PREVIEW_ZIP };
    const tables = await readXlsxPreview(bytes, limits);
    if (!tables.length) throw new SheetFileError("This workbook has no visible sheets", "invalid");
    return {
      tabs: tables.map((t) => ({
        name: t.name,
        rows: t.grid.slice(0, limits.rows).map((r) => r.slice(0, limits.cols)),
        totalRows: t.rows,
        totalCols: t.cols,
        ...(t.frozen ? { frozen: t.frozen } : {}),
        ...(t.widths ? { widths: t.widths } : {}),
        ...(t.styles ? { styles: t.styles } : {}),
        ...(t.links ? { links: t.links } : {}),
      })),
    };
  }
  return { tabs: [delimitedTab(name, bytes)] };
}

/** A failure as the data a worker can send back and a card can show. */
export function failureOf(e: unknown): SheetPreviewFailure {
  if (e instanceof SheetFileError) return { message: e.message, code: e.code };
  return { message: "This file couldn't be read", code: "invalid" };
}
