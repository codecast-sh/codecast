// A workbook read for looking at, not editing: each cell is the text Excel
// showed (the value it cached, run through the cell's number format), so a
// formula is never read, let alone run. The file is hostile input. Only the
// parts a sheet needs are inflated under the zip limits, every number a sheet
// can name (a column range, a frozen pane, a sheet count) is clamped before it
// is used, the workbook as a whole has a budget of cells and characters, and
// only links to http(s) and mailto addresses are kept.
import { formatValue, parseRectA1, type CellStyle, type ImpliedFormat } from "@codecast/shared/artifacts/sheets";
import { attr, cellsOf, openWorkbook, readFrozen, readWidths, textOf, unescape, type CellKind, type Styles, type ZipLimits } from "./importFile";

/** What a preview keeps. Past a cap the rest is counted, not kept. */
export type PreviewLimits = {
  rows: number;
  cols: number;
  cellChars: number;
  /** Cells with text, and the characters in them, kept across the whole workbook. */
  cells: number;
  chars: number;
  sheets: number;
  links: number;
  zip: ZipLimits;
};

/**
 * A sheet as a preview shows it. `rows` and `cols` are the true extent (cells
 * with text); `grid` is what was kept. Styles are a short table of looks and,
 * per kept row, one small index per column into it (0 is none), so a big sheet
 * does not carry an object per cell.
 */
export type PreviewTable = {
  name: string;
  grid: string[][];
  rows: number;
  cols: number;
  frozen?: { rows: number; cols: number };
  widths?: Array<{ col: number; w: number }>;
  looks?: CellStyle[];
  lookRows?: Array<Uint16Array | null>;
  links?: Array<{ col: number; row: number; href: string }>;
};

export type PreviewWorkbook = { tables: PreviewTable[]; omittedSheets: number };

/** Whether a link a file carries is one a person may be sent to: a web page or a mail address. */
export function safeLink(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const t = href.trim();
  return /^(https?:\/\/|mailto:)/i.test(t) && !/[\u0000-\u001f\s]/.test(t) ? t : undefined;
}

const DAY_1904_OFFSET = 1462;
const IMPLIED_BY_KIND: Record<CellKind, ImpliedFormat> = {
  date: { nf: "date" },
  datetime: { nf: "datetime" },
  time: { nf: "time" },
  percent: { nf: "percent" },
  currency: { nf: "currency" },
};

/** One cell's display text from what the file stored: its cached value, formatted by its cell style. */
export function previewText(type: string | undefined, v: string | undefined, body: string, shared: string[], kinds: Styles, style: number, date1904: boolean): string {
  if (type === "s") return shared[Number(v)] ?? "";
  if (type === "inlineStr") return textOf(body);
  if (type === "b") return v === "1" ? "TRUE" : "FALSE";
  if (type === "str" || type === "e" || type === "d") return unescape(v ?? "");
  if (v === undefined || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return unescape(v);
  const kind = kinds.get(style);
  const look = kinds.looks?.get(style);
  let serial = n;
  if (kind === "date" || kind === "datetime") {
    // The 1904 system counts from another day. In the 1900 system Excel counts a 29 February that year never had, so its serials 1 to 59 are a day later than the calendar says.
    if (date1904) serial = n + DAY_1904_OFFSET;
    else if (n >= 1 && n < 60) serial = n + 1;
  }
  const sym = kinds.symbols?.get(style);
  return formatValue(serial, look, kind ? { ...IMPLIED_BY_KIND[kind], ...(sym ? { cur: sym } : {}) } : undefined);
}

/** Whether a cell holds text, without building it: what a cell outside the caps must answer to count toward the sheet's extent. */
function holdsText(type: string | undefined, v: string | undefined, body: string, shared: string[]): boolean {
  if (type === "s") return !!shared[Number(v)];
  if (type === "inlineStr") return body.includes("<is") && textOf(body) !== "";
  return v !== undefined && v !== "";
}

/** The hyperlinks of a sheet that point outside the file, kept only when they are safe addresses. */
function linksOf(xml: string, relsXml: string | undefined, limits: PreviewLimits, room: number): NonNullable<PreviewTable["links"]> {
  const targets = new Map<string, string>();
  for (const m of (relsXml ?? "").matchAll(/<Relationship\s[^>]*>/g)) {
    if (!/TargetMode="External"/i.test(m[0])) continue;
    const href = safeLink(unescape(attr(m[0], "Target") ?? ""));
    if (href) targets.set(attr(m[0], "Id") ?? "", href);
  }
  const out: NonNullable<PreviewTable["links"]> = [];
  if (!targets.size) return out;
  for (const h of xml.matchAll(/<hyperlink\s[^>]*>/g)) {
    const href = targets.get(attr(h[0], "r:id") ?? "");
    const rect = parseRectA1(attr(h[0], "ref") ?? "");
    if (!href || !rect) continue;
    for (let row = rect.r0; row <= Math.min(rect.r1, limits.rows); row++) {
      for (let col = rect.c0; col <= Math.min(rect.c1, limits.cols); col++) {
        if (out.length >= room) return out;
        out.push({ col, row, href });
      }
    }
  }
  return out;
}

type Budget = { cells: number; chars: number; links: number };

function readSheet(name: string, xml: string, relsXml: string | undefined, wb: { shared: string[]; kinds: Styles; date1904: boolean }, limits: PreviewLimits, used: Budget): PreviewTable {
  const grid: string[][] = [];
  const lookRows: Array<Uint16Array | null> = [];
  const looks: CellStyle[] = [];
  const lookAt = new Map<number, number>();
  let rows = 0;
  let cols = 0;
  /** The first row the workbook's budget had no room for; it and everything below are counted, not kept. */
  let cutRow = 0;
  for (const { row, col, tag, body } of cellsOf(xml)) {
    const type = attr(tag, "t");
    const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
    const style = Number(attr(tag, "s") ?? 0);
    if (row > limits.rows || col > limits.cols || (cutRow && row >= cutRow)) {
      if (holdsText(type, v, body, wb.shared)) {
        rows = Math.max(rows, row);
        cols = Math.max(cols, col);
      }
      continue;
    }
    const text = previewText(type, v, body, wb.shared, wb.kinds, style, wb.date1904).slice(0, limits.cellChars);
    if (text !== "") {
      rows = Math.max(rows, row);
      cols = Math.max(cols, col);
      if (used.cells >= limits.cells || used.chars + text.length > limits.chars) {
        cutRow = cutRow ? Math.min(cutRow, row) : row;
        continue;
      }
      used.cells++;
      used.chars += text.length;
      while (grid.length < row) grid.push([]);
      const line = grid[row - 1];
      while (line.length < col) line.push("");
      line[col - 1] = text;
    }
    const look = wb.kinds.looks?.get(style);
    if (look) {
      let k = lookAt.get(style);
      if (k === undefined && looks.length < 65_535) {
        looks.push(look);
        lookAt.set(style, (k = looks.length));
      }
      if (k !== undefined) {
        while (lookRows.length < row) lookRows.push(null);
        (lookRows[row - 1] ??= new Uint16Array(limits.cols))[col - 1] = k;
      }
    }
  }
  if (cutRow) {
    grid.length = Math.min(grid.length, cutRow - 1);
    lookRows.length = Math.min(lookRows.length, cutRow - 1);
  }
  const frozen = readFrozen(xml, limits.rows, limits.cols);
  const widths = readWidths(xml, limits.cols);
  const links = linksOf(xml, relsXml, limits, Math.max(0, limits.links - used.links));
  used.links += links.length;
  return { name, grid, rows, cols, ...(frozen ? { frozen } : {}), ...(widths.length ? { widths } : {}), ...(looks.length ? { looks, lookRows } : {}), ...(links.length ? { links } : {}) };
}

/**
 * Reads a workbook for preview. A part several sheets point at is read once;
 * sheets past the sheet cap, or after the budget is spent, are counted in
 * `omittedSheets`, not read. Hidden sheets are left out, as Excel leaves them
 * out of the tabs.
 */
export async function readXlsxPreview(bytes: Uint8Array, limits: PreviewLimits): Promise<PreviewWorkbook> {
  const wb = await openWorkbook(bytes, limits.zip, (name) => /^xl\/(workbook\.xml|styles\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/.+)$/.test(name));
  const used: Budget = { cells: 0, chars: 0, links: 0 };
  const read = new Map<string, PreviewTable>();
  const tables: PreviewTable[] = [];
  let omittedSheets = 0;
  for (const sheet of wb.sheets) {
    if (sheet.hidden) continue;
    const name = sheet.name.slice(0, 64);
    const again = read.get(sheet.part);
    if (again && tables.length < limits.sheets) {
      tables.push({ ...again, name });
      continue;
    }
    if (tables.length >= limits.sheets || (!again && (used.cells >= limits.cells || used.chars >= limits.chars))) {
      omittedSheets++;
      continue;
    }
    const xml = wb.text(sheet.part);
    if (!xml) continue;
    const table = readSheet(name, xml, wb.text(sheet.part.replace(/([^/]+)$/, "_rels/$1.rels")), wb, limits, used);
    read.set(sheet.part, table);
    tables.push(table);
  }
  return { tables, omittedSheets };
}
