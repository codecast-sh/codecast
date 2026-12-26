// A workbook read for looking at, not editing: each cell is the text Excel
// showed (the value it cached, run through the cell's number format), so a
// formula is never read, let alone run. The file is hostile input. Only the
// parts a sheet needs are inflated under the zip limits, every number a sheet
// can name (a column range, a frozen pane, a sheet count) is clamped before it
// is used, the workbook as a whole has a budget of cells and characters, and
// only links to http(s) and mailto addresses are kept.
import { formatDate, formatDateCopy, formatSystemShortDate, formatValue, formatWithCode, parseRectA1, readerLocale, type CellStyle, type ImpliedFormat } from "@codecast/shared/artifacts/sheets";
import { attr, cellsOf, LIMIT, openWorkbook, readFrozen, readWidths, textOf, unescape, unescapeUpTo, type CellKind, type Styles, type ZipLimits } from "./importFile";

/** What a preview keeps. Past a cap the rest is counted, not kept. */
export type PreviewLimits = {
  rows: number;
  cols: number;
  cellChars: number;
  /** Cells with text, and the characters in them, kept across the whole workbook. */
  cells: number;
  chars: number;
  sheets: number;
  /** Empty slots a grid pads out to reach a cell, and style rows, across the whole workbook. */
  slots: number;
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
  /** What a copy writes for a date cell whose drawn text a sheet would misread, by row and then column: the day as 2024-01-06, with the time when the cell shows one. */
  copies?: Map<number, Map<number, string>>;
  /** Formulas the file holds no result for, which draw as blank cells; absent when there are none. */
  uncalculated?: number;
};

export type PreviewWorkbook = { tables: PreviewTable[]; omittedSheets: number };

/** Whether a link a file carries is one a person may be sent to: a web page or a mail address. */
export function safeLink(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const t = href.trim();
  return /^(https?:\/\/|mailto:)/i.test(t) && !/[\u0000-\u001f\s]/.test(t) ? t : undefined;
}

const DAY_1904_OFFSET = 1462;
/** The day after 31 December 9999, the last one Excel has. */
const DAYS_END = 2_958_466;
const IMPLIED_BY_KIND: Record<CellKind, ImpliedFormat> = {
  date: { nf: "date" },
  datetime: { nf: "datetime" },
  time: { nf: "time" },
  percent: { nf: "percent" },
  currency: { nf: "currency" },
};

/**
 * A stored number as the serial of its calendar day. The 1904 system counts from another day. In the 1900 system Excel
 * counts a 29 February that year never had, so its serials 1 to 59 are a day later than the calendar says.
 */
const calendarSerial = (n: number, date1904: boolean): number => (date1904 ? n + DAY_1904_OFFSET : n >= 1 && n < 60 ? n + 1 : n);

/** The serial of a cell Excel shows as its built-in short date, whose text is the reader's locale's; undefined for any other cell. */
function shortDateOf(type: string | undefined, v: string | undefined, kinds: Styles, style: number, date1904: boolean): number | undefined {
  if ((type && type !== "n") || !v || !kinds.systemDates?.has(style)) return undefined;
  const serial = calendarSerial(Number(v), date1904);
  return serial >= 0 && serial < DAYS_END ? serial : undefined;
}

/** What a copy of a date cell writes in place of its drawn text, for a cell drawn as the reader's own short date or under a code whose text is no safe one to paste (see formatDateCopy); undefined for any other cell. */
function copyOf(type: string | undefined, v: string | undefined, kinds: Styles, style: number, date1904: boolean): string | undefined {
  const short = shortDateOf(type, v, kinds, style, date1904);
  if (short !== undefined) return formatDate(short);
  const code = kinds.dateCodes?.get(style);
  const kind = kinds.get(style);
  if ((type && type !== "n") || !v || !code || (kind !== "date" && kind !== "datetime")) return undefined;
  const serial = calendarSerial(Number(v), date1904);
  return serial >= 0 && serial < DAYS_END ? formatDateCopy(serial, code) : undefined;
}

/** One cell's display text from what the file stored: its cached value, formatted by its cell style. */
export function previewText(type: string | undefined, v: string | undefined, body: string, shared: string[], kinds: Styles, style: number, date1904: boolean, locale: string): string {
  if (type === "s") return shared[Number(v)] ?? "";
  if (type === "inlineStr") return textOf(body);
  if (type === "b") return v === "1" ? "TRUE" : "FALSE";
  if (type === "str" || type === "e" || type === "d") return unescapeUpTo(v ?? "", LIMIT.cellText);
  if (v === undefined || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return unescapeUpTo(v, LIMIT.cellText);
  const kind = kinds.get(style);
  const look = kinds.looks?.get(style);
  const serial = kind === "date" || kind === "datetime" ? calendarSerial(n, date1904) : n;
  // A date reads as the file shows it, whose column was sized for that. One Excel has no day for falls through to the plain form.
  const shortDate = shortDateOf(type, v, kinds, style, date1904);
  if (shortDate !== undefined) return formatSystemShortDate(shortDate, locale);
  const dateCode = kinds.dateCodes?.get(style);
  if (dateCode && serial >= 0 && serial < DAYS_END) return formatWithCode(serial, dateCode);
  const sym = kinds.symbols?.get(style);
  return formatValue(serial, look, kind ? { ...IMPLIED_BY_KIND[kind], ...(sym ? { cur: sym } : {}) } : undefined);
}

/** Whether a cell holds text, without building it: what a cell outside the caps must answer to count toward the sheet's extent. */
function holdsText(type: string | undefined, v: string | undefined, body: string, shared: string[]): boolean {
  if (type === "s") return !!shared[Number(v)];
  if (type === "inlineStr") return body.includes("<is") && textOf(body) !== "";
  return v !== undefined && v !== "";
}

/**
 * Whether a cell is a formula nobody has worked out yet: a file written by code stores it with no value until a
 * spreadsheet app opens it. A text formula (t="str") whose stored value is empty was worked out, and is really blank.
 */
const isUncalculated = (type: string | undefined, v: string | undefined, body: string): boolean => !v && /<f[\s>/]/.test(body) && !(type === "str" && /<v[\s>/]/.test(body));

/** The longest address a link may have (what browsers and servers commonly take); a longer one is not a link. */
const MAX_HREF = 2083;

/**
 * The hyperlinks of a sheet that point outside the file, kept only when they are safe addresses. One
 * link over a range makes one entry per cell, so each entry spends its address from the character budget.
 */
function linksOf(xml: string, relsXml: string | undefined, limits: PreviewLimits, used: Budget): NonNullable<PreviewTable["links"]> {
  // The hyperlinks the sheet makes, up to what the budget could keep, and only the relationships they name.
  const tags: Array<{ id: string; ref: string }> = [];
  for (const h of xml.matchAll(/<hyperlink\s[^>]*>/g)) {
    if (tags.length >= limits.links) break;
    const id = attr(h[0], "r:id");
    if (id) tags.push({ id, ref: attr(h[0], "ref") ?? "" });
  }
  const wanted = new Set(tags.map((t) => t.id));
  const targets = new Map<string, string>();
  for (const m of (relsXml ?? "").matchAll(/<Relationship\s[^>]*>/g)) {
    if (!/TargetMode="External"/i.test(m[0])) continue;
    // A relationship tag longer than an address can be, or one no hyperlink names, is skipped before it is read.
    if (m[0].length > MAX_HREF * 6 + 256 || !wanted.has(attr(m[0], "Id") ?? "")) continue;
    const href = safeLink(unescape(attr(m[0], "Target") ?? ""));
    if (href && href.length <= MAX_HREF) targets.set(attr(m[0], "Id") ?? "", href);
  }
  const out: NonNullable<PreviewTable["links"]> = [];
  if (!targets.size) return out;
  for (const h of tags) {
    const href = targets.get(h.id);
    const rect = parseRectA1(h.ref);
    if (!href || !rect) continue;
    for (let row = rect.r0; row <= Math.min(rect.r1, limits.rows); row++) {
      for (let col = rect.c0; col <= Math.min(rect.c1, limits.cols); col++) {
        if (used.links + out.length >= limits.links || used.chars + href.length > limits.chars) return out;
        used.chars += href.length;
        out.push({ col, row, href });
      }
    }
  }
  return out;
}

/** The fields of a cell look the preview grid draws; anything else (a number format code, a size) is left behind. */
function drawnLook(look: CellStyle | undefined): CellStyle | undefined {
  if (!look) return undefined;
  const out: CellStyle = {};
  if (look.b) out.b = true;
  if (look.i) out.i = true;
  if (look.u) out.u = true;
  if (look.color) out.color = look.color;
  if (look.fill) out.fill = look.fill;
  if (look.al) out.al = look.al;
  return Object.keys(out).length ? out : undefined;
}

/** What one padded row of a styled grid takes: its slots, a row of look numbers, and a few words for the row itself. */
const rowSlots = (limits: PreviewLimits) => limits.cols + Math.ceil(limits.cols / 4) + 10;

/**
 * The looks a sheet's cells carry, as a short table and one number per style. Only what the grid draws is kept,
 * so a file with thousands of styles keeps a handful of looks. A style number the styles part gives no look
 * is answered with 0 and never remembered, because a sheet can name millions of them.
 */
export function lookTable(known: Map<number, CellStyle> | undefined) {
  const looks: CellStyle[] = [];
  const byStyle = new Map<number, number>();
  const byLook = new Map<string, number>();
  return {
    looks,
    /** How many style numbers the table holds an answer for. */
    remembered: () => byStyle.size,
    /** The look's number in `looks` (1 and up), or 0 for none. */
    indexOf(style: number): number {
      if (!known?.has(style)) return 0;
      let k = byStyle.get(style);
      if (k === undefined) {
        const drawn = drawnLook(known.get(style));
        const key = drawn ? JSON.stringify(drawn) : "";
        k = drawn ? byLook.get(key) ?? (looks.length < 65_535 ? looks.push(drawn) : 0) : 0;
        if (k) byLook.set(key, k);
        byStyle.set(style, k);
      }
      return k;
    },
  };
}

type Budget = { cells: number; chars: number; slots: number; links: number };

function readSheet(name: string, xml: string, relsXml: string | undefined, wb: { shared: string[]; kinds: Styles; date1904: boolean }, limits: PreviewLimits, used: Budget, locale: string): PreviewTable {
  const grid: string[][] = [];
  const lookRows: Array<Uint16Array | null> = [];
  const copies: NonNullable<PreviewTable["copies"]> = new Map();
  const table = lookTable(wb.kinds.looks);
  const looks = table.looks;
  let rows = 0;
  let cols = 0;
  /** The first row the workbook's budget had no room for; it and everything below are counted, not kept. */
  let cutRow = 0;
  let uncalculated = 0;
  for (const { row, col, tag, body } of cellsOf(xml)) {
    const type = attr(tag, "t");
    const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
    const style = Number(attr(tag, "s") ?? 0);
    if (isUncalculated(type, v, body)) uncalculated++;
    if (row > limits.rows || col > limits.cols || (cutRow && row >= cutRow)) {
      if (holdsText(type, v, body, wb.shared)) {
        rows = Math.max(rows, row);
        cols = Math.max(cols, col);
      }
      continue;
    }
    const text = previewText(type, v, body, wb.shared, wb.kinds, style, wb.date1904, locale).slice(0, limits.cellChars);
    if (text !== "") {
      rows = Math.max(rows, row);
      cols = Math.max(cols, col);
      // The empty slots this cell pads its row with, and the rows between the last one and its own.
      const pad = Math.max(0, row - grid.length) + Math.max(0, col - 1 - (grid[row - 1]?.length ?? 0));
      if (used.cells >= limits.cells || used.chars + text.length > limits.chars || used.slots + pad > limits.slots) {
        cutRow = cutRow ? Math.min(cutRow, row) : row;
        continue;
      }
      used.cells++;
      used.chars += text.length;
      used.slots += pad;
      while (grid.length < row) grid.push([]);
      const line = grid[row - 1];
      while (line.length < col) line.push("");
      line[col - 1] = text;
      const copy = copyOf(type, v, wb.kinds, style, wb.date1904);
      if (copy !== undefined) copies.set(row, (copies.get(row) ?? new Map<number, string>()).set(col, copy));
    }
    const k = table.indexOf(style);
    if (k) {
      // A row of look numbers is as wide as the grid, whatever else the row holds, and a cell without text spends nothing else.
      const need = Math.max(0, row - lookRows.length) + (lookRows[row - 1] ? 0 : Math.ceil(limits.cols / 4) + 8);
      if (used.slots + need > limits.slots) {
        cutRow = cutRow ? Math.min(cutRow, row) : row;
        continue;
      }
      used.slots += need;
      while (lookRows.length < row) lookRows.push(null);
      (lookRows[row - 1] ??= new Uint16Array(limits.cols))[col - 1] = k;
    }
  }
  if (cutRow) {
    grid.length = Math.min(grid.length, cutRow - 1);
    lookRows.length = Math.min(lookRows.length, cutRow - 1);
  }
  const frozen = readFrozen(xml, limits.rows, limits.cols);
  const widths = readWidths(xml, limits.cols);
  const links = linksOf(xml, relsXml, limits, used);
  used.links += links.length;
  return { name, grid, rows, cols, ...(frozen ? { frozen } : {}), ...(widths.length ? { widths } : {}), ...(looks.length ? { looks, lookRows } : {}), ...(links.length ? { links } : {}), ...(copies.size ? { copies } : {}), ...(uncalculated ? { uncalculated } : {}) };
}

/**
 * Reads a workbook for preview. A part several sheets point at is read once;
 * sheets past the sheet cap, or after the budget is spent, are counted in
 * `omittedSheets`, not read. Hidden sheets are left out, as Excel leaves them
 * out of the tabs. `locale` is the reader's, for what a file leaves to their system (the built-in short date);
 * it is read from the browser when none is given.
 */
export async function readXlsxPreview(bytes: Uint8Array, limits: PreviewLimits, locale: string = readerLocale()): Promise<PreviewWorkbook> {
  const wb = await openWorkbook(bytes, limits.zip, (name) => /^xl\/(workbook\.xml|styles\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/.+)$/.test(name));
  const used: Budget = { cells: 0, chars: 0, slots: 0, links: 0 };
  const read = new Map<string, PreviewTable>();
  const tables: PreviewTable[] = [];
  // The footer counts the sheets listed past what is stored too, a hidden one among them included.
  let omittedSheets = wb.moreSheets;
  for (const sheet of wb.sheets) {
    if (sheet.hidden) continue;
    const name = sheet.name.slice(0, 64);
    const again = read.get(sheet.part);
    if (again && tables.length < limits.sheets) {
      tables.push({ ...again, name });
      continue;
    }
    if (tables.length >= limits.sheets || (!again && (used.cells >= limits.cells || used.chars >= limits.chars || limits.slots - used.slots < 2 * rowSlots(limits)))) {
      omittedSheets++;
      continue;
    }
    const xml = wb.text(sheet.part);
    if (!xml) continue;
    const table = readSheet(name, xml, wb.text(sheet.part.replace(/([^/]+)$/, "_rels/$1.rels")), wb, limits, used, locale);
    read.set(sheet.part, table);
    tables.push(table);
  }
  return { tables, omittedSheets };
}
