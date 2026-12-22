// Reading a dropped or picked file into tables of cell inputs: CSV / TSV
// text, or an Excel workbook (.xlsx, one table per worksheet, with formulas,
// shared strings and date formats). No dependency: an .xlsx is a zip of XML,
// read here with the browser's DecompressionStream.
import { detectSeparator, parseDelimited, parseRectA1, serialToDate, shiftFormula, type CellStyle, type CondRule, type ImportTable, type PaletteColor, type Rect } from "@codecast/shared/artifacts/sheets";
import { PALETTE_HEX } from "./paletteHex";

export type ImportedTable = ImportTable;

/** Files the importer reads, for an <input accept>. */
export const IMPORT_ACCEPT = ".csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const MAX_ROWS = 50_000;
/** The largest sheet Excel has: a reference past it is damage, and padding a row out to it would eat the tab. */
export const SHEET_MAX_ROWS = 1_048_576;
export const SHEET_MAX_COLS = 16_384;
/** <col> tags read per sheet, and the columns the editor keeps a width for: a sheet can repeat the tag, and a reader must not follow every copy. */
const MAX_COL_TAGS = 2_000;
const IMPORT_WIDTH_COLS = 1_000;

export async function readSheetFile(file: File): Promise<ImportedTable[]> {
  const base = file.name.replace(/\.[^.]+$/, "") || "Imported";
  if (/\.xlsx$/i.test(file.name) || file.type.includes("spreadsheetml")) {
    const tables = await readXlsx(new Uint8Array(await file.arrayBuffer()));
    // A one-sheet workbook with a default sheet name ("Sheet1") reads better named after its file.
    return tables.length === 1 && /^(sheet|feuil|tabelle|hoja)\s*\d+$/i.test(tables[0].name) ? [{ ...tables[0], name: base }] : tables;
  }
  if (/\.xls$/i.test(file.name)) throw new Error("Old .xls files can't be read. Save it as .xlsx or .csv");
  // Only the rows and columns a sheet has are kept; the rest of the text is read past, not stored.
  const text = await file.text();
  const { sep, start } = detectSeparator(text);
  const grid = parseDelimited(start ? text.slice(start) : text, sep, { rows: MAX_ROWS, cols: SHEET_MAX_COLS });
  return [{ name: base, grid: grid.map((row) => row.map(keepAsText)) }];
}

/**
 * A value from a file that should stay exactly as written: zip codes and ids
 * with leading zeros (02134), digit strings too long for a number (card or
 * order ids), and anything starting with "=" (a CSV is data; running its
 * formulas would let a file compute against the sheet). Marked as text the
 * way a person types it: a leading apostrophe.
 */
export function keepAsText(v: string): string {
  const t = v.trim();
  if (/^0\d+$/.test(t) || /^\d{16,}$/.test(t) || /^[=+@]/.test(t) || (t.startsWith("-") && /^-[^\d.]/.test(t))) return `'${v}`;
  return v;
}

// ── Zip ─────────────────────────────────────────────────────────────────────

/** What a zip may cost to open: a file is untrusted, and a few KB can inflate to gigabytes. */
export type ZipLimits = {
  /** Entries in the central directory. */
  entries: number;
  /** Bytes one entry may inflate to. */
  entryBytes: number;
  /** Bytes all read entries may inflate to together. */
  totalBytes: number;
};

/** The editor's import: a person chose the file, but nothing is allowed to run away. */
const IMPORT_ZIP_LIMITS: ZipLimits = { entries: 10_000, entryBytes: 256 * 1024 * 1024, totalBytes: 512 * 1024 * 1024 };

/** A file refused for what it is (password protected, past a size cap), not for being damaged. */
export class SheetFileError extends Error {
  constructor(message: string, readonly code: "encrypted" | "too-large" | "invalid") {
    super(message);
  }
}

/** An Excel password protects a workbook by wrapping it in an OLE2 container, not a zip. */
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** Whether the bytes hold `word` written as UTF-16LE, the way an OLE directory names a stream. */
function hasUtf16(bytes: Uint8Array, word: string): boolean {
  const first = word.charCodeAt(0);
  for (let i = bytes.indexOf(first); i >= 0 && i + word.length * 2 <= bytes.length; i = bytes.indexOf(first, i + 1)) {
    let k = 1;
    while (k < word.length && bytes[i + k * 2] === word.charCodeAt(k) && bytes[i + k * 2 + 1] === 0) k++;
    if (k === word.length && bytes[i + 1] === 0) return true;
  }
  return false;
}

async function unzip(bytes: Uint8Array, limits: ZipLimits, want?: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: scan back for its signature.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    if (OLE_MAGIC.every((b, i) => bytes[i] === b)) {
      // Only a protected .xlsx is an OLE container with this stream; an old .xls renamed to .xlsx is not protected, just unreadable.
      if (hasUtf16(bytes, "EncryptedPackage")) throw new SheetFileError("This workbook is password protected", "encrypted");
      throw new SheetFileError("This file isn't a valid .xlsx", "invalid");
    }
    throw new SheetFileError("This file isn't a valid .xlsx", "invalid");
  }
  const count = view.getUint16(eocd + 10, true);
  if (count > limits.entries) throw new SheetFileError("This workbook holds too many parts to open", "too-large");
  let p = view.getUint32(eocd + 16, true);
  const out = new Map<string, Uint8Array>();
  const decoder = new TextDecoder();
  // What the directory claims first, so a bomb that admits its size is refused before a byte inflates;
  // the inflate below counts what actually comes out, for one that lies.
  let claimed = 0;
  let used = 0;
  const parts: Array<{ name: string; method: number; flags: number; size: number; full: number; local: number }> = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) break;
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const full = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (want && !want(name)) continue;
    if (flags & 1) throw new SheetFileError("This workbook is password protected", "encrypted");
    if (full > limits.entryBytes) throw new SheetFileError("This workbook is too large to open", "too-large");
    claimed += full;
    if (claimed > limits.totalBytes) throw new SheetFileError("This workbook is too large to open", "too-large");
    parts.push({ name, method, flags, size, full, local });
  }
  for (const part of parts) {
    const start = part.local + 30 + view.getUint16(part.local + 26, true) + view.getUint16(part.local + 28, true);
    const raw = bytes.subarray(start, start + part.size);
    if (part.method === 0) {
      used += raw.length;
      if (used > limits.totalBytes) throw new SheetFileError("This workbook is too large to open", "too-large");
      out.set(part.name, raw);
    } else if (part.method === 8) {
      const data = await inflate(raw, Math.min(limits.entryBytes, limits.totalBytes - used));
      used += data.length;
      out.set(part.name, data);
    }
  }
  return out;
}

/** Inflates a raw deflate stream, giving up the moment it passes `max` bytes instead of buffering a bomb. */
async function inflate(raw: Uint8Array, max: number): Promise<Uint8Array> {
  const reader = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      void reader.cancel().catch(() => {});
      throw new SheetFileError("This workbook is too large to open", "too-large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ── Workbook XML ────────────────────────────────────────────────────────────

export const unescape = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    // A number past the last code point is not a character, and String.fromCodePoint would throw on it.
    return Number.isInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
  });
/**
 * The first `max` characters of a text a file wrote, unescaped. A file can spend 240 KB on 47 MB of `&lt;`, so the
 * raw text is cut before it is unescaped: ten raw characters a kept one cover every entity but one written with
 * leading zeros. A cut inside an entity drops the half entity, so no `&#x4` is left in what is kept.
 */
export function unescapeUpTo(raw: string, max: number): string {
  if (max <= 0) return "";
  const room = max * 10;
  let s = raw;
  if (s.length > room) {
    s = s.slice(0, room);
    const at = s.lastIndexOf("&");
    if (at >= 0 && /^&#?[0-9a-z]*$/i.test(s.slice(at))) s = s.slice(0, at);
  }
  const out = unescape(s);
  if (out.length <= max) return out;
  // Whole characters only: a cut between the halves of a surrogate pair would leave half a character.
  const last = out.charCodeAt(max - 1);
  return out.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
/** Characters of text an import may still keep, across the workbook. The editor's import never cuts a cell, so past this it refuses the file. */
export type TextRoom = { left: number };
const spend = (kept: string, room: TextRoom) => {
  room.left -= kept.length;
  if (room.left < 0) throw tooMany("text");
  return kept;
};
/** Raw characters unescaped at a time when a text is kept whole: unescaping 47 MB of `&lt;` in one go takes a gigabyte. */
const PIECE = 65_536;
const RUNS_JOINED = 4_096;
/** A text a file wrote, unescaped and kept whole. It is read a piece at a time, and a piece never ends inside an entity. */
export function unescapeWhole(raw: string, room: TextRoom): string {
  if (raw.length <= PIECE) return spend(unescape(raw), room);
  const out: string[] = [];
  for (let at = 0; at < raw.length; ) {
    let piece = raw.slice(at, at + PIECE);
    if (at + PIECE < raw.length) {
      const amp = piece.lastIndexOf("&");
      if (amp > 0 && /^&#?[0-9a-z]*$/i.test(piece.slice(amp))) piece = piece.slice(0, amp);
    }
    at += piece.length;
    out.push(spend(unescape(piece), room));
  }
  return out.join("");
}
/** The longest a sheet's name is kept, in characters (Excel's own is 31). */
const NAME_MAX = 255;
/** Raw characters a formula or a rule's text may take. Excel's own limit is 8,192 characters, and a longer one is refused, never cut: a cut formula is another formula. */
const FORMULA_RAW = 81_920;
const formulaText = (raw: string) => {
  if (raw.length > FORMULA_RAW) throw new SheetFileError("This workbook has a formula longer than a sheet can hold", "too-large");
  return unescape(raw);
};
const ATTR_RE = new Map<string, RegExp>();
/** An attribute's value in a tag's text (which starts with a space). The expressions are kept: a sheet reads this once per cell. */
export const attr = (tag: string, name: string) => {
  let re = ATTR_RE.get(name);
  if (!re) ATTR_RE.set(name, (re = new RegExp(`\\s${name}="([^"]*)"`)));
  return tag.match(re)?.[1];
};
/**
 * What a file may list before it is refused. A tag can repeat millions of times in a few kilobytes, so
 * each list is read as it goes and ends at its count: Excel allows 65,490 cell formats and a cell holds
 * 32,767 characters. A count past one of these is refused with the import's own error, never cut short,
 * because a list cut short would give a cell another cell's string or format.
 */
export const LIMIT = { sharedStrings: 1_000_000, formats: 65_490, sheets: 1_000, items: 100_000, arrays: 10_000, styledCells: 2_000_000, gridSlots: 10_000_000, cellText: 32_767, textRuns: 100_000, importText: 100_000_000 } as const;

const tooMany = (what: string) => new SheetFileError(`This workbook has more ${what} than a sheet can hold`, "too-large");

/** The matches of a global pattern in a part, as a list that ends at `max` and refuses a file that goes past it. */
function listOf<T>(xml: string, re: RegExp, max: number, what: string, pick: (m: RegExpMatchArray) => T): T[] {
  const out: T[] = [];
  for (const m of xml.matchAll(re)) {
    if (out.length >= max) throw tooMany(what);
    out.push(pick(m));
  }
  return out;
}

/** The raw text of each run of a string item (<si>), in order. A phonetic guide is skipped whole, and a tag that never closes ends the text. */
function* runsOf(xml: string): Generator<string> {
  const open = /<(rPh|t)(?:\s[^<>]*)?>/g;
  for (let m = open.exec(xml); m; m = open.exec(xml)) {
    const end = xml.indexOf(m[1] === "t" ? "</t>" : "</rPh>", open.lastIndex);
    if (end < 0) return;
    if (m[1] === "t") yield xml.slice(open.lastIndex, end);
    open.lastIndex = end;
  }
}

// Both readers below collect the runs and join them once: adding each run to a string keeps an object for every one.

/** All text runs of a string item, joined: rich text keeps its words. Reads at most a cell's worth of characters and runs, for the preview. */
export function textOf(xml: string, max: number = LIMIT.cellText): string {
  const out: string[] = [];
  let left = max;
  let runs = 0;
  for (const raw of runsOf(xml)) {
    // What is left of the cell's room bounds the raw text of this run, so the cell as a whole stays under the cap.
    const run = unescapeUpTo(raw, left);
    if (run) out.push(run);
    left -= run.length;
    if (left <= 0 || ++runs >= LIMIT.textRuns) break;
  }
  return out.join("");
}

/** The same runs kept whole, for the editor's import: our own export writes a cell of any length, and it has to come back as it went out. */
export function wholeTextOf(xml: string, room: TextRoom): string {
  const out: string[] = [];
  let runs: string[] = [];
  for (const raw of runsOf(xml)) {
    if (raw) runs.push(unescapeWhole(raw, room));
    // Joined as it goes, so a cell of millions of one-letter runs does not hold a list of them all.
    if (runs.length >= RUNS_JOINED) {
      out.push(runs.join(""));
      runs = [];
    }
  }
  out.push(runs.join(""));
  return out.join("");
}

/** Built-in Excel number formats: dates (14 to 22, 45 to 47), percents (9, 10), currency (5 to 8, 44). */
const DATE_FMT_IDS = new Set([14, 15, 16, 17]);
const TIME_FMT_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);
const DATETIME_FMT_IDS = new Set([22]);
/** Excel's built-in number formats the sheet has a format for. */
const BUILTIN_FORMATS: Record<number, CellStyle> = {
  // 0 and 0.00 do not group thousands, so they are codes, not the sheet's grouped number format.
  1: { nf: "custom", code: "0" },
  2: { nf: "custom", code: "0.00" },
  3: { nf: "number", dp: 0 },
  4: { nf: "number", dp: 2 },
  37: { nf: "custom", code: "#,##0_);(#,##0)" },
  38: { nf: "custom", code: "#,##0_);[Red](#,##0)" },
  39: { nf: "custom", code: "#,##0.00_);(#,##0.00)" },
  40: { nf: "custom", code: "#,##0.00_);[Red](#,##0.00)" },
  41: { nf: "custom", code: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)' },
  42: { nf: "custom", code: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)' },
  43: { nf: "custom", code: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)' },
  10: { nf: "percent", dp: 2 },
  11: { nf: "scientific", dp: 2 },
  48: { nf: "scientific", dp: 1 },
  49: { nf: "text" },
};
const PERCENT_FMT_IDS = new Set([9, 10]);
const CURRENCY_FMT_IDS = new Set([5, 6, 7, 8, 44]);

export type CellKind = "date" | "time" | "datetime" | "percent" | "currency";

/** What each cell style shows a number as, so an import types it the same way ("12%", "$1,200", a date). */
export type Styles = Map<number, CellKind> & { symbols?: Map<number, string>; looks?: Map<number, CellStyle> };

/** The palette color nearest an Excel ARGB, among fills or text colors; none for the defaults (white fill, black text). */
export function snapColor(argb: string | undefined, as: "fill" | "text"): PaletteColor | undefined {
  if (!argb || argb.length < 6) return undefined;
  const rgb = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(-6).slice(i, i + 2), 16));
  const [r, g, b] = rgb(argb);
  if (as === "fill" ? r + g + b > 750 : r + g + b < 120) return undefined;
  let best: PaletteColor | undefined;
  let bestD = Infinity;
  for (const [name, hex] of Object.entries(PALETTE_HEX)) {
    const [pr, pg, pb] = rgb(hex[as]);
    const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (d < bestD) [best, bestD] = [name as PaletteColor, d];
  }
  return best;
}

/** How each cell style looks: bold, italic, underline, colors snapped to the sheet's palette, alignment and wrap. */
function styleLooks(stylesXml: string, xfs: string[]): Map<number, CellStyle> {
  const section = (tag: string) => listOf(stylesXml.match(new RegExp(`<${tag}s[^>]*>([\\s\\S]*?)</${tag}s>`))?.[1] ?? "", new RegExp(`<${tag}(?:\\s[^>]*)?(?:/>|>[\\s\\S]*?</${tag}>)`, "g"), LIMIT.formats, `${tag}s`, (m) => m[0]);
  const fonts = section("font");
  const fills = section("fill");
  const borders = section("border");
  const looks = new Map<number, CellStyle>();
  xfs.forEach((xf, i) => {
    const style: CellStyle = {};
    const font = fonts[Number(attr(xf, "fontId") ?? 0)] ?? "";
    if (/<b(?:\s+val="(?:1|true)")?\s*\/>/.test(font)) style.b = true;
    if (/<i(?:\s+val="(?:1|true)")?\s*\/>/.test(font)) style.i = true;
    // Points to the sheet's px; Excel's default 11pt (and 10, its near twin) stays the sheet's default.
    const sz = Number(attr(font.match(/<sz\s[^>]*>/)?.[0] ?? "", "val"));
    if (sz && sz !== 11 && sz !== 10) style.fs = Math.round(sz / 0.75);
    if (/<u(?:\s+val="(?!none)[^"]*")?\s*\/>/.test(font)) style.u = true;
    const color = snapColor(attr(font.match(/<color\s[^>]*>/)?.[0] ?? "", "rgb"), "text");
    if (color) style.color = color;
    const fill = fills[Number(attr(xf, "fillId") ?? 0)] ?? "";
    if (/patternType="solid"/.test(fill)) {
      const bg = snapColor(attr(fill.match(/<fgColor\s[^>]*>/)?.[0] ?? "", "rgb"), "fill");
      if (bg) style.fill = bg;
    }
    const border = borders[Number(attr(xf, "borderId") ?? 0)] ?? "";
    const bd = [["t", "top"], ["r", "right"], ["b", "bottom"], ["l", "left"]].filter(([, side]) => new RegExp(`<${side}\\s[^>]*style="`).test(border)).map(([x]) => x).join("");
    if (bd) style.bd = bd;
    const align = xf.match(/<alignment\s[^>]*>/)?.[0] ?? "";
    const al = attr(align, "horizontal");
    if (al === "left" || al === "center" || al === "right") style.al = al;
    if (/wrapText="(?:1|true)"/.test(align)) style.wrap = true;
    if (Object.keys(style).length) looks.set(i, style);
  });
  return looks;
}

/** The symbols a typed number can start with, as the sheet reads them (values.ts parseLiteral). */
const TYPED_SYMBOLS = new Set(["$", "€", "£"]);

/** The currency a number format code shows: the symbol, and whether it follows the number. [$EUR-407] names a symbol; [$-409] names only a locale, so it shows none. */
function currencyIn(code: string | undefined): { sym: string; after: boolean } | undefined {
  if (!code) return undefined;
  const firstDigit = code.search(/[0#]/);
  // Brackets cannot nest in a code, so neither part of the pattern reads past the next one (a long run of [$ stays linear).
  for (const m of code.matchAll(/\[\$([^\]\[-]*)(?:-[^\]\[]*)?\]/g)) if (m[1]) return { sym: m[1], after: firstDigit >= 0 && m.index! > firstDigit };
  // A bare symbol: bracketed names blanked out in place, so where it sits against the digits stays true.
  const bare = code.replace(/\[\$[^\]\[]*\]/g, (b) => " ".repeat(b.length)).match(/[$€£¥₹]/);
  return bare ? { sym: bare[0], after: firstDigit >= 0 && bare.index! > firstDigit } : undefined;
}

function styleKinds(stylesXml: string | undefined): Styles {
  const out: Styles = new Map<number, CellKind>();
  out.symbols = new Map();
  if (!stylesXml) return out;
  const custom = new Map<number, string>();
  // A code past Excel's 255 characters (a tag past what 255 escaped ones fill) is never read, so it is never kept.
  listOf(stylesXml, /<numFmt\s[^>]*>/g, LIMIT.formats, "number formats", (m) => {
    if (m[0].length > 2048) return;
    const code = unescape(attr(m[0], "formatCode") ?? "");
    if (code.length <= 255) custom.set(Number(attr(m[0], "numFmtId")), code);
  });
  const xfList = listOf(stylesXml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] ?? "", /<xf(?:\s[^>]*?)?(?:\/>|>[\s\S]*?<\/xf>)/g, LIMIT.formats, "cell formats", (m) => m[0]);
  out.looks = styleLooks(stylesXml, xfList);
  xfList.forEach((xf, i) => {
    const id = Number(attr(xf, "numFmtId") ?? 0);
    // Excel allows 255 characters in a code; a longer one is a file made to be slow, and shows as General.
    const named = custom.get(id);
    const code = named !== undefined && named.length <= 255 ? named : undefined;
    // Letters outside quotes and brackets say what a custom code shows; [h] (elapsed hours) is a duration.
    const bare = code?.replace(/"[^"]*"|\[[^\]]*\]/g, "") ?? "";
    const hasTime = !!code && (/[hs]/i.test(bare) || /\[[hms]+\]/i.test(code));
    const hasDate = !!code && (/[dy]/i.test(bare) || /m{3,}/i.test(bare) || (/m/i.test(bare) && !hasTime));
    const dp = (code?.split(";")[0].match(/\.(0+)/)?.[1].length) ?? 0;
    const look = (f: CellStyle) => out.looks!.set(i, { ...out.looks!.get(i), ...f });
    if (DATETIME_FMT_IDS.has(id) || (hasTime && hasDate)) {
      out.set(i, "datetime");
      if (code) look({ nf: "custom", code });
    } else if (TIME_FMT_IDS.has(id) || hasTime) {
      out.set(i, "time");
      // Elapsed time and plain h:mm read as the sheet's time format; a code with AM/PM or seconds keeps its code.
      if (code && !/^\[?h\]?:mm$/i.test(code.trim())) look({ nf: "custom", code });
    } else if (DATE_FMT_IDS.has(id) || hasDate) {
      out.set(i, "date");
      if (code && !/^y{2,4}-m{1,2}-d{1,2}$/i.test(code.trim())) look({ nf: "custom", code });
    } else if (PERCENT_FMT_IDS.has(id) || bare.includes("%")) {
      out.set(i, "percent");
      if (code || id === 10) look({ nf: "percent", dp: code ? dp : 2 });
    } else if (CURRENCY_FMT_IDS.has(id) || currencyIn(code)) {
      out.set(i, "currency");
      // The symbol the format shows ("€" in "€"#,##0.00, "EUR" in #,##0.00 [$EUR-407]), so the import reads as the same money.
      const shown = currencyIn(code);
      const sym = shown?.sym;
      // Only a symbol the sheet reads back in a typed number ($, € and £) goes before the digits; any other
      // symbol stays in the cell style, since "EUR1234.5" would import as text and add up to nothing.
      if (sym) out.symbols!.set(i, TYPED_SYMBOLS.has(sym) ? sym : "");
      // Negatives in parentheses, or Excel's aligned accounting layout (_( and * ), read as accounting.
      // A symbol after the digits (European accounting) keeps its own code, which says where it goes.
      const accounting = (!!code && !shown?.after && (/;\s*\(/.test(code) || /_\(|\*\s/.test(code))) || id === 44;
      look({ nf: accounting ? "accounting" : "currency", dp: code ? dp : id === 7 || id === 8 || id === 44 ? 2 : 0, ...(sym && sym !== "$" ? { cur: sym } : {}) });
      // Anything the currency format does beyond a symbol straight before the number (a symbol after it, a space or a word between, a section for negatives) is the code's to print.
      const plainBefore = !!code && /^(?:"[^"]*"|\[\$[^\]]*\]|[$€£¥₹])[#,0.]+$/.test(code.trim());
      if (code && !accounting && !plainBefore) look({ nf: "custom", code });
    } else if (BUILTIN_FORMATS[id]) look(BUILTIN_FORMATS[id]);
    else if (code && /E\+/i.test(bare)) look({ nf: "scientific", dp });
    else if (code && /^[#,0.]+$/.test(code.trim())) look(code.includes(",") ? { nf: "number", dp } : { nf: "custom", code });
    else if (code && code !== "General") look({ nf: "custom", code });
  });
  return out;
}

/** Each conditional style (dxf) as a palette color: its fill, else its text color (textOnly). */
function dxfLooks(stylesXml: string | undefined): Array<{ color?: PaletteColor; textOnly: boolean }> {
  const block = stylesXml?.match(/<dxfs[^>]*>([\s\S]*?)<\/dxfs>/)?.[1] ?? "";
  return listOf(block, /<dxf>([\s\S]*?)<\/dxf>/g, LIMIT.formats, "conditional styles", (m) => {
    const fill = snapColor(attr(m[1].match(/<bgColor\s[^>]*>/)?.[0] ?? "", "rgb"), "fill");
    if (fill) return { color: fill, textOnly: false };
    return { color: snapColor(attr(m[1].match(/<font>[\s\S]*?<color\s[^>]*>/)?.[0].match(/<color\s[^>]*>/)?.[0] ?? "", "rgb"), "text"), textOnly: true };
  });
}

/** The rgb of the last <color> in a color scale, read without keeping the others. */
function lastColor(body: string): string | undefined {
  let last: string | undefined;
  for (const c of body.matchAll(/<color\s([^>]*)>/g)) last = attr(` ${c[1]}`, "rgb");
  return last;
}

/** A sheet's conditional formatting as the sheet's own rules, the ones it can show (cell comparisons, text, blanks, formulas, color scales). */
function condsOf(xml: string, dxfs: Array<{ color?: PaletteColor; textOnly: boolean }>): NonNullable<ImportTable["conds"]> {
  const out: NonNullable<ImportTable["conds"]> = [];
  const literal = (f: string | undefined): string | number | undefined => {
    if (f === undefined) return undefined;
    const t = formulaText(f).trim();
    const q = t.match(/^"((?:[^"]|"")*)"$/);
    if (q) return q[1].replace(/""/g, '"');
    return Number.isFinite(Number(t)) && t !== "" ? Number(t) : t;
  };
  for (const block of xml.matchAll(/<conditionalFormatting\s([^>]*)>([\s\S]*?)<\/conditionalFormatting>/g)) {
    const rects: Rect[] = [];
    for (const part of (attr(` ${block[1]}`, "sqref") ?? "").matchAll(/\S+/g)) {
      const rect = parseRectA1(part[0]);
      if (!rect) continue;
      if (rects.length >= LIMIT.items) throw tooMany("conditional formats");
      rects.push(rect);
    }
    const rules = listOf(block[2], /<cfRule\s([^>]*)>([\s\S]*?)<\/cfRule>/g, LIMIT.items, "conditional formats", (r) => {
      const head = ` ${r[1]}`;
      const look = dxfs[Number(attr(head, "dxfId") ?? -1)];
      // Only the first two formulas of a rule mean anything (between has two).
      const formulas: string[] = [];
      for (const f of r[2].matchAll(/<formula>([\s\S]*?)<\/formula>/g)) if (formulas.push(f[1]) === 2) break;
      return { type: attr(head, "type"), op: attr(head, "operator"), text: attr(head, "text"), formulas, body: r[2], look };
    });
    const found: Array<{ rule: CondRule; value?: string | number; color?: string }> = [];
    // Green text above 0 and red text below 0 is the sheet's gains-and-losses rule.
    const above = rules.find((r) => r.type === "cellIs" && r.op === "greaterThan" && r.formulas[0] === "0" && r.look?.textOnly);
    const below = rules.find((r) => r.type === "cellIs" && r.op === "lessThan" && r.formulas[0] === "0" && r.look?.textOnly);
    if (above && below) found.push({ rule: "sign" });
    for (const r of rules) {
      if (above && below && (r === above || r === below)) continue;
      const color = r.look?.color;
      const ops: Record<string, CondRule> = { greaterThan: "gt", lessThan: "lt", equal: "eq", notEqual: "ne" };
      if (r.type === "cellIs" && r.op === "between" && r.formulas.length === 2) found.push({ rule: "between", value: `${literal(r.formulas[0])}, ${literal(r.formulas[1])}`, color });
      else if (r.type === "cellIs" && r.op && ops[r.op]) found.push({ rule: ops[r.op], value: literal(r.formulas[0]), color });
      else if (r.type === "containsText" && r.text !== undefined) found.push({ rule: "contains", value: formulaText(r.text), color });
      else if (r.type === "containsBlanks") found.push({ rule: "empty", color });
      else if (r.type === "notContainsBlanks") found.push({ rule: "filled", color });
      else if (r.type === "colorScale") found.push({ rule: "scale", color: snapColor(lastColor(r.body), "text") });
      else if (r.type === "expression" && r.formulas[0]) found.push({ rule: "formula", value: `=${formulaText(r.formulas[0]).replace(/_xlfn\.(?:_xlws\.)?/gi, "")}`, color });
    }
    for (const rect of rects) {
      for (const f of found) {
        if (out.length >= LIMIT.items) throw tooMany("conditional formats");
        out.push({ rect, ...f });
      }
    }
  }
  return out;
}

function colIndexOf(ref: string): number {
  let n = 0;
  for (const ch of ref.match(/^[A-Z]+/)?.[0] ?? "A") n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** `maxText` is the characters of text the whole workbook may hold before it is refused. */
export async function readXlsx(bytes: Uint8Array, maxText: number = LIMIT.importText): Promise<ImportedTable[]> {
  return readWorkbook(bytes, { left: maxText });
}

/** A workbook opened: its parts' text, its settings and the tables its cells refer to. */
export type OpenedWorkbook = {
  text: (name: string) => string | undefined;
  date1904: boolean;
  shared: string[];
  kinds: Styles;
  stylesXml: string | undefined;
  /** Every <sheet> the workbook lists, in order, with the part it points to. */
  sheets: Array<{ name: string; part: string; hidden: boolean }>;
  /** Sheets past the first 1,000 listed, hidden or not: counted, never stored. */
  moreSheets: number;
};

/** The strings of a sharedStrings part. A self-closed <si/> is an empty string, and still takes its place in the list. */
function sharedStringsOf(xml: string, room?: TextRoom): string[] {
  return listOf(xml, /<si(?:\s[^>\/]*)?(?:\/>|>([\s\S]*?)<\/si>)/g, LIMIT.sharedStrings, "shared strings", (m) => (room ? wholeTextOf(m[1] ?? "", room) : textOf(m[1] ?? "")));
}

/** With `room` the shared strings are kept whole and spend from it; without, each stops at a cell's worth of text. */
export async function openWorkbook(bytes: Uint8Array, limits: ZipLimits, want?: (name: string) => boolean, room?: TextRoom): Promise<OpenedWorkbook> {
  const files = await unzip(bytes, limits, want);
  const text = (name: string) => {
    const b = files.get(name);
    return b ? new TextDecoder().decode(b) : undefined;
  };
  const wb = text("xl/workbook.xml");
  if (!wb) throw new SheetFileError("This file isn't a valid .xlsx", "invalid");
  const stylesXml = text("xl/styles.xml");
  // The sheets the workbook lists, up to a count; the rest are counted and not stored.
  const listed: Array<{ name: string; id: string; hidden: boolean }> = [];
  let moreSheets = 0;
  for (const m of wb.matchAll(/<sheet\s[^>]*>/g)) {
    const hidden = /\sstate="(?:hidden|veryHidden)"/.test(m[0]);
    if (listed.length < LIMIT.sheets) listed.push({ name: unescapeUpTo(attr(m[0], "name") ?? `Sheet${listed.length + 1}`, NAME_MAX), id: attr(m[0], "r:id") ?? "", hidden });
    else moreSheets++;
  }
  // Sheet -> part path, through the workbook's relationships. Only the ones a listed sheet names are kept.
  const wanted = new Set(listed.map((l) => l.id));
  const rels = new Map<string, string>();
  for (const m of (text("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attr(m[0], "Id") ?? "";
    if (!wanted.has(id)) continue;
    const target = attr(m[0], "Target") ?? "";
    rels.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  const sheets: OpenedWorkbook["sheets"] = listed.map((l) => ({ name: l.name, part: rels.get(l.id) ?? "", hidden: l.hidden }));
  return {
    text,
    date1904: /<workbookPr\s[^>]*date1904="(?:1|true)"/.test(wb),
    shared: sharedStringsOf(text("xl/sharedStrings.xml") ?? "", room),
    kinds: styleKinds(stylesXml),
    stylesXml,
    sheets,
    moreSheets,
  };
}

/** One cell as the sheet part wrote it, with where it sits. */
export type RawCell = { row: number; col: number; tag: string; body: string };

/**
 * The cells of a sheet part, in file order. A cell without a reference sits
 * after the one before it, a row without a number after the row before it, as
 * the format allows. A position no sheet can hold is damage or an attack and
 * is not yielded.
 */
export function* cellsOf(xml: string): Generator<RawCell> {
  let prevRow = 0;
  for (const r of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const given = Number(attr(` ${r[1]}`, "r"));
    const rowAt = Number.isInteger(given) && given > 0 ? given : prevRow + 1;
    prevRow = rowAt;
    let prevCol = 0;
    for (const c of (r[2] ?? "").matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = c[1] ?? "";
      const ref = attr(tag, "r");
      const letters = ref?.match(/^[A-Za-z]+/)?.[0];
      const col = letters ? colIndexOf(letters.toUpperCase()) : prevCol + 1;
      const refRow = Number(ref?.match(/\d+$/)?.[0]);
      const row = refRow > 0 ? refRow : rowAt;
      prevCol = col;
      if (row > SHEET_MAX_ROWS || col > SHEET_MAX_COLS) continue;
      yield { row, col, tag, body: c[2] ?? "" };
    }
  }
}

/**
 * Column widths in px (Excel counts characters, about 7px each), for columns up
 * to `maxCol`. A <col> tag names a range, and a file can name any range any
 * number of times: the numbers are read as whole columns inside the sheet,
 * the first width a column gets is the one it keeps, and only so many tags are read.
 */
export function readWidths(xml: string, maxCol: number): Array<{ col: number; w: number }> {
  const px = new Uint16Array(maxCol + 1);
  let tags = 0;
  for (const c of xml.matchAll(/<col\s[^>]*>/g)) {
    if (++tags > MAX_COL_TAGS) break;
    const width = Number(attr(c[0], "width"));
    const lo = Number(attr(c[0], "min"));
    if (!(width > 0) || !Number.isFinite(lo) || !/customWidth="(?:1|true)"/.test(c[0])) continue;
    const hi = Number(attr(c[0], "max"));
    const w = Math.min(1_800, Math.round(width * 7));
    for (let i = Math.max(1, Math.floor(lo)), end = Math.min(maxCol, Number.isFinite(hi) ? Math.floor(hi) : Math.floor(lo)); i <= end; i++) if (!px[i]) px[i] = w;
  }
  const out: Array<{ col: number; w: number }> = [];
  for (let col = 1; col <= maxCol; col++) if (px[col]) out.push({ col, w: px[col] });
  return out;
}

/** Frozen rows and columns, as whole counts inside the sheet: a file's "-5", "1.5" or "x" is damage, and a count past the sheet freezes all of it. */
export function readFrozen(xml: string, maxRows: number, maxCols: number): { rows: number; cols: number } | undefined {
  const pane = xml.match(/<pane\s[^>]*state="frozen"[^>]*>/)?.[0] ?? "";
  const whole = (v: string | undefined, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : 0;
  };
  const rows = whole(attr(pane, "ySplit"), maxRows);
  const cols = whole(attr(pane, "xSplit"), maxCols);
  return rows || cols ? { rows, cols } : undefined;
}

async function readWorkbook(bytes: Uint8Array, room: TextRoom): Promise<ImportedTable[]> {
  const { text, shared, kinds, stylesXml, sheets, moreSheets } = await openWorkbook(bytes, IMPORT_ZIP_LIMITS, undefined, room);
  if (moreSheets) throw new SheetFileError("This workbook has more sheets than can be imported", "too-large");
  const dxfs = dxfLooks(stylesXml);
  const tables: ImportedTable[] = [];
  /** Cells the grids have made room for across the workbook, empty padding included: a cell far to the right pads its whole row, and 50 sheets of such rows add up. */
  let slots = 0;
  for (const sheet of sheets) {
    const xml = text(sheet.part);
    if (!xml) continue;
    const grid: string[][] = [];
    const styles: NonNullable<ImportTable["styles"]> = [];
    /** Blocks an array formula fills: Excel writes their values as cells, which the sheet recomputes instead. */
    const arrays: Rect[] = [];
    /** Shared formulas: Excel writes the first of a run in full and the rest by its id; each copy shifts from the first. */
    const sharedF = new Map<string, { text: string; col: number; row: number }>();
    for (const { row, col, tag, body } of cellsOf(xml)) {
      if (row > MAX_ROWS) continue;
      const type = attr(tag, "t");
      const look = kinds.looks?.get(Number(attr(tag, "s") ?? 0));
      if (look) {
        if (styles.length >= LIMIT.styledCells) throw tooMany("styled cells");
        styles.push({ col, row, style: look });
      }
      if (arrays.some((a) => col >= a.c0 && col <= a.c1 && row >= a.r0 && row <= a.r1)) continue;
      const fTag = body.match(/<f(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/f>)/);
      const si = fTag ? attr(` ${fTag[1] ?? ""}`, "si") : undefined;
      const arrayRef = fTag && attr(` ${fTag[1] ?? ""}`, "t") === "array" ? parseRectA1(attr(` ${fTag[1] ?? ""}`, "ref") ?? "") : null;
      // The anchor (this cell) keeps the formula; the rest of its block is skipped above.
      if (arrayRef) {
        if (arrays.length >= LIMIT.arrays) throw tooMany("array formulas");
        arrays.push(arrayRef);
      }
      // Excel stores newer functions with a prefix (_xlfn.XLOOKUP, _xlfn._xlws.FILTER); the sheet names them plainly.
      let formula = fTag?.[2] ? formulaText(fTag[2]).replace(/_xlfn\.ANCHORARRAY\(([^()]+)\)/gi, "$1#").replace(/_xlfn\.(?:_xlws\.)?/gi, "") : undefined;
      if (si !== undefined) {
        const first = sharedF.get(si);
        if (formula) {
          if (sharedF.size >= LIMIT.items) throw tooMany("shared formulas");
          sharedF.set(si, { text: formula, col, row });
        }
        else if (first) formula = shiftFormula(`=${first.text}`, col - first.col, row - first.row).slice(1);
      }
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let input: string;
      if (formula) input = `=${formula}`;
      else if (type === "s") input = keepAsText(shared[Number(v)] ?? "");
      else if (type === "inlineStr") input = keepAsText(wholeTextOf(body, room));
      else if (type === "b") input = v === "1" ? "TRUE" : "FALSE";
      else if (type === "str" || type === "e") input = unescapeWhole(v ?? "", room);
      else if (v !== undefined && kinds.has(Number(attr(tag, "s") ?? -1))) {
        const n = Number(v);
        const kind = kinds.get(Number(attr(tag, "s")));
        const two = (x: number) => String(x).padStart(2, "0");
        if (kind === "date" || kind === "datetime") {
          const d = serialToDate(n);
          input = `${d.y}-${two(d.m)}-${two(d.d)}${kind === "datetime" ? ` ${two(d.h)}:${two(d.min)}:${two(d.s)}` : ""}`;
        } else if (kind === "time") {
          // Hours keep counting past a day, so a 29:45 total stays 29:45.
          const secs = Math.round(n * 86400);
          input = `${Math.floor(secs / 3600)}:${two(Math.floor(secs / 60) % 60)}:${two(secs % 60)}`;
        } else if (kind === "percent") input = `${Number((n * 100).toPrecision(12))}%`;
        else {
          const sym = kinds.symbols?.get(Number(attr(tag, "s"))) ?? "$";
          input = n < 0 ? `-${sym}${-n}` : `${sym}${n}`;
        }
      } else input = v && v.length > LIMIT.cellText ? spend(v, room) : v ?? "";
      // Text that would read as a formula stays text.
      if (!formula && input.startsWith("=")) input = `'${input}`;
      if (input === "") continue;
      slots += Math.max(0, row - grid.length) + Math.max(0, col - (grid[row - 1]?.length ?? 0));
      if (slots > LIMIT.gridSlots) throw tooMany("cells");
      while (grid.length < row) grid.push([]);
      const line = grid[row - 1];
      while (line.length < col) line.push("");
      line[col - 1] = input;
    }
    const merges = listOf(xml, /<mergeCell\s[^>]*>/g, LIMIT.items, "merged ranges", (mc) => parseRectA1(attr(mc[0], "ref") ?? "")).filter((r): r is Rect => !!r);
    // Dropdowns with their choices written out ("a,b,c"); a list read from a range has nothing to carry over.
    const lists: NonNullable<ImportTable["lists"]> = [];
    for (const dv of xml.matchAll(/<dataValidation\s([^>]*)>([\s\S]*?)<\/dataValidation>/g)) {
      const head = ` ${dv[1]}`;
      if (attr(head, "type") !== "list") continue;
      // A typed list is at most 255 characters in Excel; a longer one is not a list it wrote, and is left out like one read from a range.
      const literal = dv[2].match(/<formula1>([\s\S]*?)<\/formula1>/)?.[1] ?? "";
      if (literal.length > 2_000) continue;
      const values = (unescape(literal).match(/^"([\s\S]*)"$/)?.[1] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
      if (!values.length) continue;
      const strict = attr(head, "showErrorMessage") === "1" && (attr(head, "errorStyle") ?? "stop") === "stop";
      for (const part of (attr(head, "sqref") ?? "").matchAll(/\S+/g)) {
        const rect = parseRectA1(part[0]);
        if (!rect) continue;
        if (lists.length >= LIMIT.items) throw tooMany("dropdowns");
        lists.push({ rect, values, strict });
      }
    }
    const dates: NonNullable<ImportTable["dates"]> = [];
    for (const dv of xml.matchAll(/<dataValidation\s([^>]*)>/g)) {
      const head = ` ${dv[1]}`;
      if (attr(head, "type") !== "date") continue;
      const strict = attr(head, "showErrorMessage") === "1" && (attr(head, "errorStyle") ?? "stop") === "stop";
      for (const part of (attr(head, "sqref") ?? "").matchAll(/\S+/g)) {
        const rect = parseRectA1(part[0]);
        if (!rect) continue;
        if (dates.length >= LIMIT.items) throw tooMany("date rules");
        dates.push({ rect, strict });
      }
    }
    const conds = condsOf(xml, dxfs);
    const frozen = readFrozen(xml, SHEET_MAX_ROWS, SHEET_MAX_COLS);
    const widths = readWidths(xml, IMPORT_WIDTH_COLS);
    tables.push({ name: sheet.name, grid, ...(frozen ? { frozen } : {}), ...(widths.length ? { widths } : {}), ...(styles.length ? { styles } : {}), ...(merges.length ? { merges } : {}), ...(lists.length ? { lists } : {}), ...(dates.length ? { dates } : {}), ...(conds.length ? { conds } : {}) });
  }
  if (!tables.length) throw new Error("This workbook has no sheets");
  return tables;
}
