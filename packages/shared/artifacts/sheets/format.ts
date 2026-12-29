// How a value reads in a cell: the cell's number format (number, percent,
// currency, date, ...) with its decimals and sign, or a TEXT() format code.
import { isError, parseDateText, serialToDate, numberToText, type NumberFormatKind, type Scalar, type ImpliedFormat } from "./values";

export type CellNumberFormat = {
  nf?: NumberFormatKind;
  /** Decimal places; default depends on the kind. */
  dp?: number;
  /** Show a + on positive numbers ("+10%", "+4,213"). */
  sign?: boolean;
  /** Currency symbol, default "$". */
  cur?: string;
  /** A custom format code (nf "custom"), the TEXT() codes: "#,##0.0 \"kg\"", "0.00%", "mmm d". */
  code?: string;
};

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** toFixed and toExponential throw past 100 digits, and a file can name any number of decimals; nothing shows more than 20. */
const clampDp = (dp: number) => Math.min(20, Math.max(0, Math.floor(dp) || 0));

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 1234.5 -> "1,234.50" with dp=2. Rounds half away from zero. */
export function formatFixed(n: number, dp: number, group = true): string {
  dp = clampDp(dp);
  const neg = n < 0;
  const abs = Math.abs(n);
  const factor = 10 ** dp;
  const rounded = Math.round((abs + Number.EPSILON * abs) * factor) / factor;
  const [i, f] = rounded.toFixed(dp).split(".");
  const body = (group ? groupThousands(i) : i) + (f ? `.${f}` : "");
  return (neg && rounded !== 0 ? "-" : "") + body;
}

/** The locale of whoever is reading, for what a file leaves to their system (Excel's built-in short date). Read here and nowhere else; callers that must be fixed pass one in. */
export const readerLocale = (): string => (typeof navigator !== "undefined" && navigator.language) || "en-US";

const shortDates = new Map<string, Intl.DateTimeFormat>();

/**
 * Excel's built-in short date (number format 14), which a file names by number only: Excel prints it in the
 * reader's own regional format, 1/6/2024 in the US and 06/01/2024 in Britain. Only that built-in id means this;
 * a code of the same letters ("m/d/yyyy") is the code's own and prints as written (formatWithCode).
 * It is text to look at: a sheet reads 06/01/2024 as June, so whatever leaves the screen is written by formatDate.
 */
export function formatSystemShortDate(serial: number, locale: string = readerLocale()): string {
  let f = shortDates.get(locale);
  if (!f) {
    // One calendar for every reader: Thai and Persian locales would otherwise count the year from another start.
    const parts = { calendar: "gregory", year: "numeric", month: "numeric", day: "numeric", timeZone: "UTC" } as const;
    try {
      f = new Intl.DateTimeFormat(locale, parts);
    } catch {
      f = new Intl.DateTimeFormat("en-US", parts);
    }
    shortDates.set(locale, f);
  }
  const d = serialToDate(serial);
  const at = new Date(0);
  // setUTCFullYear, not Date.UTC, which reads the years 0 to 99 as 1900 to 1999.
  at.setUTCFullYear(d.y, d.m - 1, d.d);
  return f.format(at);
}

/** A time of day or a duration: 9:05, 14:30:15, or 27:30 past a day (hours keep counting, as a timesheet needs). */
export function formatTime(v: number): string {
  const total = Math.round(Math.abs(v) * 86400);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
  return `${v < 0 ? "-" : ""}${h}:${String(m).padStart(2, "0")}${sec ? `:${String(sec).padStart(2, "0")}` : ""}`;
}

export function formatDate(serial: number, withTime = false): string {
  const d = serialToDate(serial);
  const base = `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
  return withTime ? `${base} ${String(d.h).padStart(2, "0")}:${String(d.min).padStart(2, "0")}` : base;
}

/** Plain display of a number with no format: up to 10 significant decimals, no grouping. */
function plainNumber(n: number): string {
  if (!Number.isFinite(n)) return "#NUM!";
  if (Math.abs(n) >= 1e15 || (Math.abs(n) < 1e-9 && n !== 0)) return n.toExponential(4).replace("e+", "E+").replace("e-", "E-");
  return numberToText(Number(n.toPrecision(12)));
}

/** A plain digits code (0 or 0.00) with the decimals More or Fewer asks for; undefined for any other code. */
export function shiftPlainDecimals(code: string | undefined, delta: number): string | undefined {
  const m = code?.trim().match(/^0(?:\.(0+))?$/);
  if (!m) return undefined;
  const dp = clampDp((m[1]?.length ?? 0) + delta);
  return dp ? `0.${"0".repeat(dp)}` : "0";
}

/** The text a cell shows for its value. */
export function formatValue(v: Scalar, fmt: CellNumberFormat | undefined, implied?: ImpliedFormat): string {
  // A checkbox cell reads TRUE/FALSE (or 1/0, or empty) as a box.
  if (fmt?.nf === "check" && !isError(v)) return v === true || v === 1 || (typeof v === "string" && v.toUpperCase() === "TRUE") ? "☑" : "☐";
  if (v === null) return "";
  if (isError(v)) return v.error;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return v;
  const kind = fmt?.nf ?? implied?.nf;
  const dp = fmt?.dp ?? (fmt?.nf ? undefined : implied?.dp);
  const plus = fmt?.sign && v > 0 ? "+" : "";
  switch (kind) {
    case "number":
      return plus + formatFixed(v, dp ?? 0);
    case "percent":
      return plus + formatFixed(v * 100, dp ?? 0) + "%";
    case "currency": {
      const sym = fmt?.cur ?? implied?.cur ?? "$";
      const body = formatFixed(Math.abs(v), dp ?? 2);
      return (v < 0 ? "-" : plus) + sym + body;
    }
    case "accounting": {
      // Negatives in parentheses, the symbol kept apart from the digits, as ledgers show money.
      const sym = fmt?.cur ?? implied?.cur ?? "$";
      const body = formatFixed(Math.abs(v), dp ?? 2);
      return v < 0 ? `(${sym}${body})` : `${sym}${body}`;
    }
    case "scientific":
      return plus + v.toExponential(clampDp(dp ?? 2)).toUpperCase().replace(/E\+?(-?)(\d)$/, "E+$10$2").replace("E+-", "E-");
    case "custom": {
      const code = fmt?.code ?? implied?.code;
      return code ? formatWithCode(v, code) : plainNumber(v);
    }
    case "date":
      return formatDate(v);
    case "datetime":
      return formatDate(v, true);
    case "time":
      return formatTime(v);
    case "text":
      return plainNumber(v);
    default:
      return plus + (dp !== undefined ? formatFixed(v, dp, false) : plainNumber(v));
  }
}

/** Whether a value reads right-aligned by default (numbers, dates). */
export function isNumericValue(v: Scalar): boolean {
  return typeof v === "number";
}

/**
 * TEXT(value, format_text): the common Excel/Sheets format codes.
 * Numbers: 0, 0.00, #,##0, #,##0.00, 0%, 0.0%, $#,##0, 0.00E+00.
 * Dates: yyyy yy mmmm mmm mm m dddd ddd dd d hh h mm(min) ss AM/PM.
 */
/** The section of a format code a value uses (positive;negative), and the color it names ([Red], [Blue], ...). */
function codeSection(v: number, code: string): { section: string; color?: string } {
  const parts = splitSections(code);
  // Positive; negative; zero (when there is a third); the last is text. Conditions ([>100]) choose the section themselves, which this does not read.
  const zero = parts.length > 2 && !parts.some(hasCondition);
  const raw = parts[v < 0 && parts.length > 1 ? 1 : v === 0 && zero ? 2 : 0] ?? code;
  const color = raw.match(/\[(red|blue|green|yellow|magenta|cyan)\]/i)?.[1]?.toLowerCase();
  // One pass, so a quoted run or an escaped character is never read as code. A currency symbol ([$EUR-407],
  // [$£-809]) is text and with none ([$-409]) only names a locale. Colors and conditions ([Red], [>100]) drop out
  // (elapsed-time units [h], [mm] are part of the format). _x leaves the width of x blank (a space) and *x fills
  // the cell with x (nothing, in text); both stay tokens, so the letters either side of one never join.
  const section = raw.replace(/"[^"]*"|\\.|\[\$([^\]\[-]*)(?:-[^\]\[]*)?\]|\[(?![hms]+\])[^\]\[]*\]|_.|\*./gi, (m, sym?: string) => {
    if (m[0] === '"' || m[0] === "\\") return m;
    if (m.startsWith("[$")) return sym ? `"${sym}"` : "";
    if (m[0] === "[") return "";
    return m[0] === "_" ? '" "' : '""';
  });
  return { section, color };
}

/** Whether a section carries a condition ([>=1000], [=0]), outside quotes. */
const hasCondition = (section: string) => /\[[<>=]/.test(section.replace(/"[^"]*"/g, ""));

/** A format code's sections, split on the semicolons that are not inside quotes or after a backslash. */
function splitSections(code: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === "\\" && i + 1 < code.length) {
      cur += ch + code[++i];
      continue;
    }
    if (!quoted && ch === ";") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** The color a custom code paints a value in ("#,##0;[Red](#,##0)" makes negatives red), if any. */
export function codeColor(v: number, code: string): string | undefined {
  return codeSection(v, code).color;
}

/** Excel's own limit on a format code; a longer one is a file's attempt, not a format. */
const MAX_CODE = 255;

/**
 * A number under an Excel format code. A code this does not read (a condition, a fraction, General with
 * something around it, a text section) shows the plain number: that is what a reader can trust, where a
 * believable wrong one is not.
 */
export function formatWithCode(v: number, code: string): string {
  return formatCoded(v, code).trim();
}

/** Whether a code is one this reads at all (not a condition, a fraction, General, a text section or a code past Excel's limit); `bare` is the section with its quoted text out. */
const isReadable = (code: string, bare: string) => !(code.length > MAX_CODE || splitSections(code).some(hasCondition) || /general|@|[0#?]\s*\/\s*[0#?\d]/i.test(bare));

/** Whether a section is a date or time code: letters for a date part, and no digit placeholder beyond the zeros of a part of a second (mm:ss.0). */
const isDateSection = (bare: string) => /[ymdhs]/i.test(bare) && !/[0#]/.test(bare.replace(SECOND_PARTS, "s"));

function formatCoded(v: number, code: string): string {
  const { section: shown } = codeSection(v, code);
  // What is left of a section once quoted text and escaped characters are out: the code proper.
  const bare = shown.replace(/"[^"]*"|\\./g, "");
  if (!isReadable(code, bare)) return plainNumber(v);
  let section = shown;
  const useAbs = v < 0 && splitSections(code).length > 1;
  const n = useAbs ? Math.abs(v) : v;
  // A section with no digit placeholder is plain text: it shows as written.
  if (!/[0#?]/.test(bare) && !/[ymdhs]/i.test(bare)) return strip(section);
  // Zeros after seconds are parts of a second (mm:ss.0), not a number.
  if (isDateSection(bare)) return formatDateCode(n, section);
  // A ? holds a digit's place when there is none to show, as # does.
  section = section.replace(/"[^"]*"|\\.|\?/g, (m) => (m === "?" ? "#" : m));
  const literalPrefix = section.match(/^(?:"[^"]*"|\\.|[^0#.,%"\\])*/)?.[0] ?? "";
  const literalSuffix = section.match(/(?:"[^"]*"|\\.|[^0#.,%"\\])*$/)?.[0] ?? "";
  let core = section.slice(literalPrefix.length, section.length - literalSuffix.length);
  const percent = bare.includes("%");
  // Each comma after the last digit placeholder divides by 1,000 ("#,##0.0,," shows millions).
  const thousands = core.replace(/%/g, "").match(/,+$/)?.[0].length ?? 0;
  if (thousands) core = core.replace(/,+(%?)$/, "$1");
  const scaled = (percent ? n * 100 : n) / 1000 ** thousands;
  if (/E\+/i.test(core)) {
    const dp = (core.split(".")[1] ?? "").replace(/E.*/i, "").length;
    return strip(literalPrefix) + scaled.toExponential(clampDp(dp)).toUpperCase().replace(/E([+-])(\d)$/, "E$10$2") + strip(literalSuffix);
  }
  const [intSpec, decSpec = ""] = core.replace(/%/g, "").split(".");
  const dp = decSpec.replace(/[^0#]/g, "").length;
  const group = intSpec.includes(",");
  let body = formatFixed(scaled, dp, group);
  // Optional decimals (#): trim trailing zeros past the 0 placeholders.
  const minDp = decSpec.replace(/[^0]/g, "").length;
  if (dp > minDp && body.includes(".")) {
    let [i, f] = body.split(".");
    while (f.length > minDp && f.endsWith("0")) f = f.slice(0, -1);
    body = f ? `${i}.${f}` : i;
  }
  const minInt = intSpec.replace(/"[^"]*"|\\.|[^0]/g, "").length;
  if (minInt === 0 && /^-?0(\.|$)/.test(body) && dp > 0) body = body.replace(/^(-?)0\./, "$1.");
  // With no 0 to hold a place, a value that rounds to nothing shows nothing ("$ -" for a zero in an accounting code).
  else if (minInt === 0 && dp === 0 && /^-?0$/.test(body)) body = "";
  body = placeDigits(body, intSpec, minInt, group);
  return strip(literalPrefix) + body + (percent ? "%" : "") + strip(literalSuffix.replace(/"[^"]*"|\\.|%/g, (m) => (m === "%" ? "" : m)));
}

/** The whole part of a number set into its placeholders: zeros a 0 holds ("00000"), and text between digits ("000-00-0000"). */
function placeDigits(body: string, intSpec: string, minInt: number, group: boolean): string {
  const [, sign, whole, rest] = body.match(/^(-?)([\d,]*)(.*)$/)!;
  const digits = whole.replace(/,/g, "").padStart(minInt, "0");
  const tokens = intSpec.match(/"[^"]*"|\\.|[^]/g) ?? [];
  const isText = (t: string) => !/^[0#,]$/.test(t);
  // A quote or a backslash on its own is half of a run the decimal point split: not text to place.
  if (group || !tokens.some(isText) || tokens.some((t) => t === '"' || t === "\\")) return sign + (group ? groupThousands(digits) : digits) + rest;
  // Digits fill from the right, and the first placeholder takes all that are left.
  let left = tokens.filter((t) => !isText(t)).length;
  let end = digits.length;
  let out = "";
  for (const t of tokens.reverse()) {
    if (isText(t)) {
      out = strip(t) + out;
      continue;
    }
    const start = --left === 0 ? 0 : Math.max(0, end - 1);
    out = digits.slice(start, end) + out;
    end = start;
  }
  return sign + out + rest;
}

function strip(s: string): string {
  return s.replace(/"/g, "").replace(/\\(.)/g, "$1");
}

/** Seconds with decimals in a date code: ss.0, s.000, [ss].00. */
const SECOND_PARTS = /s\]?\.0+/gi;

/** A token that is text, not a code: a quoted run, an escaped character, _x (a blank) or *x (a fill). It decides nothing about what an m beside it means. */
const isLiteral = (t: string) => /^["\\_*]/.test(t);

/** Which m and mm tokens read as minutes: those after an hour code, or before a seconds one, with only text between. Every other one is a month. */
function minuteTokens(tokens: string[]): boolean[] {
  const isMinute = tokens.map(() => false);
  let afterHour = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isLiteral(t)) continue;
    const lower = t.toLowerCase();
    if (lower === "m" || lower === "mm") {
      const next = tokens.slice(i + 1).find((x) => !isLiteral(x) && /[a-z]/i.test(x))?.toLowerCase();
      isMinute[i] = afterHour || !!next?.startsWith("s");
    }
    if (/^\[?h+\]?$/.test(lower)) afterHour = true;
    else if (/[a-z]/i.test(t)) afterHour = false;
  }
  return isMinute;
}

/** The decimals a date code shows on its seconds: 1 for ss.0. */
const secondPlaces = (code: string) => clampDp((code.replace(/"[^"]*"|\\./g, "").match(SECOND_PARTS)?.[0].split(".")[1] ?? "").length);

/** A date code's tokens. [h], [mm], [ss] are elapsed time that keeps counting past a day (a 29:45 timesheet total). */
const dateTokens = (code: string) => code.match(/"[^"]*"|\\.|_.|\*.|\[h+\]|\[m+\]|\[s+\]|yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|\.0+|AM\/PM|./gi) ?? [];

function formatDateCode(serial: number, code: string): string {
  const parts = secondPlaces(code);
  const tokens = dateTokens(code);
  const minute = minuteTokens(tokens);
  // A negative time has no clock reading (Excel fills the cell with ####, in its 1900 system), so every code that shows
  // only hours, minutes and seconds shows a duration, signed: -0:05, -05:28.7, -29:45:36, as nf time and [h] do.
  // A code with a day, month or year in it keeps the calendar day the serial falls on.
  const dated = tokens.some((t, i) => /^(yyyy|yy|mmmm|mmm|dddd|ddd|dd|d)$/i.test(t) || (/^mm?$/i.test(t) && !minute[i]));
  if (serial < 0 && !dated) {
    const shown = formatDateCode(-serial, code);
    return Math.round(-serial * 86400 * 10 ** parts) > 0 ? `-${shown}` : shown;
  }
  // The parts are rounded, so the seconds are read from the rounded time: 28.96 with one place is 29.0.
  const ticks = parts ? Math.round(serial * 86400 * 10 ** parts) : 0;
  if (parts) serial = Math.floor(ticks / 10 ** parts) / 86400;
  const d = serialToDate(serial);
  const ampm = /AM\/PM/i.test(code);
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const lower = t.toLowerCase();
    if (t.startsWith('"')) out += t.slice(1, -1);
    else if (t.startsWith("\\")) out += t.slice(1);
    else if (t.startsWith("_") || t.startsWith("*")) continue;
    else if (/^\[[hms]+\]$/i.test(t)) {
      // Cut, not rounded, as the minutes beside it are: 1:59:59.7 is still in its first hour. The milliseconds take up the float's error.
      const secs = Math.floor(Math.round(serial * 86400000) / 1000);
      const unit = lower[1];
      const total = unit === "h" ? Math.floor(secs / 3600) : unit === "m" ? Math.floor(secs / 60) : secs;
      out += String(total).padStart(t.length - 2, "0");
    }
    else if (lower === "yyyy") out += d.y;
    else if (lower === "yy") out += String(d.y).slice(-2);
    else if (lower === "mmmm") out += MONTHS_LONG[d.m - 1];
    else if (lower === "mmm") out += MONTHS_SHORT[d.m - 1];
    else if (lower === "mm" || lower === "m") {
      const n = minute[i] ? d.min : d.m;
      out += lower === "mm" ? String(n).padStart(2, "0") : String(n);
    } else if (lower === "dddd") out += DAYS_LONG[d.dow];
    else if (lower === "ddd") out += DAYS_SHORT[d.dow];
    else if (lower === "dd") out += String(d.d).padStart(2, "0");
    else if (lower === "d") out += String(d.d);
    else if (lower === "hh" || lower === "h") {
      const h = ampm ? ((d.h + 11) % 12) + 1 : d.h;
      out += lower === "hh" ? String(h).padStart(2, "0") : String(h);
    } else if (lower === "ss") out += String(d.s).padStart(2, "0");
    else if (lower === "s") out += String(d.s);
    else if (parts && /^\.0+$/.test(t)) out += `.${String(ticks % 10 ** parts).padStart(parts, "0")}`;
    else if (lower === "am/pm") out += d.h < 12 ? "AM" : "PM";
    else out += t;
  }
  return out;
}

/**
 * The text a copy of a date cell writes when what the cell shows is not safe to paste into a sheet, or undefined
 * when the shown text is. A date the code writes in digits only (dd/mm/yyyy, m/d/yy, dd.mm.yyyy h:mm) reads as
 * day-first to one person and month-first to another, so it goes out as 2024-01-06, with the time (2024-01-06 21:30,
 * :ss when the code shows seconds) when the code shows one. A code that spells the month is not ambiguous and is
 * kept when a sheet reads it back as the same day (6 Jan 2024), else it goes out the same way. A code that shows
 * only a part of a date (mmm yyyy, dddd), or only a time, is kept as shown. `serial` is a day on the calendar.
 */
export function formatDateCopy(serial: number, code: string): string | undefined {
  if (!(serial >= 0)) return undefined;
  const { section } = codeSection(serial, code);
  const bare = section.replace(/"[^"]*"|\\./g, "");
  if (!isReadable(code, bare) || !isDateSection(bare)) return undefined;
  const tokens = dateTokens(section);
  const minute = minuteTokens(tokens);
  const has = (re: RegExp) => tokens.some((t) => re.test(t));
  const digitMonth = tokens.some((t, i) => /^mm?$/i.test(t) && !minute[i]);
  if (!has(/^yy(yy)?$/i) || !has(/^dd?$/i) || !(digitMonth || has(/^mmmm?$/i))) return undefined;
  const parts = secondPlaces(section);
  // The seconds the screen shows: read from the time rounded to the places the code asks for.
  const shown = parts ? Math.floor(Math.round(serial * 86400 * 10 ** parts) / 10 ** parts) / 86400 : serial;
  const d = serialToDate(shown);
  const day = `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
  const two = (n: number) => String(n).padStart(2, "0");
  const time = has(/^\[?h+\]?$/i) ? ` ${two(d.h)}:${two(d.min)}${has(/^\[?s+\]?$/i) ? `:${two(d.s)}` : ""}` : "";
  const whole = parseDateText(day);
  if (!digitMonth && whole !== null && parseDateText(formatWithCode(serial, code)) === whole) return undefined;
  return day + time;
}
