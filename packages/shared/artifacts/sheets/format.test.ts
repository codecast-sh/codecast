import { describe, expect, test } from "bun:test";
import { formatDateCopy, formatSystemShortDate, formatValue, formatWithCode } from "./format";

// The format codes Excel itself writes: the ones a workbook arrives with.
describe("formatWithCode on codes Excel writes", () => {
  const accounting = '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)';
  test("accounting: padding and fill characters never print, zero takes its own section", () => {
    expect(formatWithCode(1234.5, accounting)).toBe("1,234.50");
    expect(formatWithCode(-1234.5, accounting)).toBe("(1,234.50)");
    expect(formatWithCode(0, accounting)).toBe("-");
  });

  test("a trailing _) pads and prints nothing", () => {
    expect(formatWithCode(1234.5, "#,##0_);(#,##0)")).toBe("1,235");
    expect(formatWithCode(-1234.5, "#,##0_);(#,##0)")).toBe("(1,235)");
    expect(formatWithCode(-1234.5, "#,##0_);[Red](#,##0)")).toBe("(1,235)");
  });

  test("a zero section is used when there are three", () => {
    expect(formatWithCode(0, '0;-0;"zero"')).toBe("zero");
    expect(formatWithCode(3, '0;-0;"zero"')).toBe("3");
    expect(formatWithCode(0, "0;-0")).toBe("0");
  });

  test("escaped characters in a date code read as the character", () => {
    expect(formatWithCode(45297, "yyyy\\-mm\\-dd")).toBe("2024-01-06");
    expect(formatWithCode(45297, "[$-409]d\\-mmm\\-yy;@")).toBe("6-Jan-24");
    expect(formatWithCode(45297.5, "yyyy\\-mm\\-dd\\Thh:mm")).toBe("2024-01-06T12:00");
    expect(formatWithCode(45297, "dd\\.mm\\.yyyy")).toBe("06.01.2024");
  });

  test("a currency symbol inside [$...] is the symbol, in the place the code puts it", () => {
    expect(formatWithCode(1234.5, "#,##0.00\\ [$EUR-407]")).toBe("1,234.50 EUR");
    expect(formatWithCode(1234.5, "[$£-809]#,##0.00")).toBe("£1,234.50");
    expect(formatWithCode(1234.5, "[$€-2] #,##0.00")).toBe("€ 1,234.50");
    expect(formatWithCode(1234.5, "#,##0.00 [$kr-41D]")).toBe("1,234.50 kr");
    expect(formatWithCode(1234.5, "#,##0.00 [$zł-415]")).toBe("1,234.50 zł");
  });

  test("[$-409] names a locale and adds no symbol", () => {
    expect(formatWithCode(1234.5, "[$-409]#,##0.00")).toBe("1,234.50");
  });

  test("text and quoted units still show as written", () => {
    expect(formatWithCode(5, '0" units"')).toBe("5 units");
    expect(formatValue(1234.5, { nf: "custom", code: "#,##0.00_);(#,##0.00)" })).toBe("1,234.50");
  });
});

// 45297 is 6 January 2024.
describe("Excel's built-in short date (format 14) follows the reader's locale", () => {
  test("each locale prints its own order and separators", () => {
    expect(formatSystemShortDate(45297, "en-US")).toBe("1/6/2024");
    expect(formatSystemShortDate(45297, "en-GB")).toBe("06/01/2024");
    expect(formatSystemShortDate(45297, "de-DE")).toBe("6.1.2024");
    expect(formatSystemShortDate(45297, "ja-JP")).toBe("2024/1/6");
  });

  test("the day is the file's, whatever the machine's time zone", () => {
    expect(formatSystemShortDate(61, "en-US")).toBe("3/1/1900");
    expect(formatSystemShortDate(45297.99999, "en-US")).toBe("1/6/2024");
  });

  test("every reader gets the same calendar, those whose own counts the year from another start included", () => {
    expect(formatSystemShortDate(45297, "th-TH")).toBe("6/1/2024");
    expect(formatSystemShortDate(45297, "fa-IR-u-nu-latn")).toContain("2024");
    expect(formatSystemShortDate(45297, "ar-SA-u-ca-islamic-nu-latn")).toContain("2024");
  });

  test("a locale the engine does not know falls back to the US one", () => {
    expect(formatSystemShortDate(45297, "not a locale")).toBe("1/6/2024");
  });

  test("a code of the same letters is the code's own and never follows the locale", () => {
    expect(formatWithCode(45297, "m/d/yyyy")).toBe("1/6/2024");
    expect(formatWithCode(45297, "dd/mm/yyyy")).toBe("06/01/2024");
  });
});

describe("a negative time under a time-only code", () => {
  // Minus 5 minutes 30 seconds. Excel fills such a cell with ####; the sheet shows the duration, signed, as its time format does.
  const v = -330 / 86400;
  test("every code of hours, minutes and seconds agrees with the sheet's time format", () => {
    expect(formatValue(v, { nf: "time" })).toBe("-0:05:30");
    expect(formatWithCode(v, "h:mm:ss")).toBe("-0:05:30");
    expect(formatWithCode(v, "[h]:mm:ss")).toBe("-0:05:30");
    expect(formatWithCode(v, "h:mm")).toBe("-0:05");
    expect(formatWithCode(v, "mm:ss")).toBe("-05:30");
    expect(formatWithCode(v, "mm:ss.0")).toBe("-05:30.0");
    expect(formatWithCode(v, "[mm]:ss")).toBe("-05:30");
    expect(formatWithCode(v, "[ss]")).toBe("-330");
  });

  test("a duration past a day counts its hours from zero", () => {
    expect(formatWithCode(-1.24, "[h]:mm:ss")).toBe("-29:45:36");
    expect(formatWithCode(-1.24, "h:mm")).toBe("-5:45");
  });

  test("a code with two sections writes the sign itself, once", () => {
    expect(formatWithCode(v, "h:mm;-h:mm")).toBe("-0:05");
    expect(formatWithCode(v, "h:mm;(h:mm)")).toBe("(0:05)");
  });

  test("a time that rounds to nothing has no sign", () => {
    expect(formatWithCode(-0.01 / 86400, "mm:ss")).toBe("00:00");
    expect(formatWithCode(-0.01 / 86400, "mm:ss.0")).toBe("00:00.0");
  });

  test("a code with a day, month or year keeps the calendar day", () => {
    expect(formatWithCode(v, "m/d/yyyy")).toBe("12/29/1899");
    expect(formatWithCode(v, "d h:mm")).toBe("29 23:54");
    expect(formatWithCode(v, "mmm h:mm")).toBe("Dec 23:54");
    expect(formatWithCode(v, "mm")).toBe("12");
  });

  test("text in quotes does not make a time a date", () => {
    expect(formatWithCode(v, '"d" mm:ss')).toBe("-d 05:30");
    expect(formatWithCode(v, 'h "d" mm')).toBe("-0 d 05");
  });
});

describe("text between codes decides nothing about m", () => {
  // 9:41:07 on 6 January 2024: a month reads 1, minutes read 41.
  const at = 45297 + (9 * 3600 + 41 * 60 + 7) / 86400;
  test("minutes after an hour, with a quoted or escaped word between", () => {
    expect(formatWithCode(at, 'h "h" mm "min"')).toBe("9 h 41 min");
    expect(formatWithCode(at, 'h"h"mm')).toBe("9h41");
    expect(formatWithCode(at, "h\\h mm")).toBe("9h 41");
    expect(formatWithCode(at, 'hh "m" m')).toBe("09 m 41");
  });

  test("minutes before seconds, with a quoted or escaped word between", () => {
    expect(formatWithCode(at, 'mm "m" ss')).toBe("41 m 07");
    expect(formatWithCode(at, 'mm"m"ss')).toBe("41m07");
    expect(formatWithCode(at, 'mm "x" ss')).toBe("41 x 07");
    expect(formatWithCode(at, "mm\\sss")).toBe("41s07");
  });

  test("a padding or fill character is text too", () => {
    expect(formatWithCode(at, "h _x mm")).toBe("9   41");
    expect(formatWithCode(at, "h *x mm")).toBe("9  41");
    expect(formatWithCode(at, "mm _x ss")).toBe("41   07");
    expect(formatWithCode(at, "mm *x ss")).toBe("41  07");
  });

  test("a code that decides still does", () => {
    expect(formatWithCode(at, 'd "h" mm')).toBe("6 h 01");
    expect(formatWithCode(at, 'yyyy "h" mm')).toBe("2024 h 01");
    expect(formatWithCode(at, 'mm "m"')).toBe("01 m");
    expect(formatWithCode(at, 'h d mm')).toBe("9 6 01");
  });
});

describe("formatDateCopy, what a copy of a date cell writes", () => {
  // 6 January 2024, 21:30:45. British text for the day, 06/01/2024, is 1 June to a sheet.
  const at = 45297 + (21 * 3600 + 30 * 60 + 45) / 86400;

  test("a date in digits only goes out year first, with the time when the code shows one", () => {
    for (const code of ["dd/mm/yyyy", "m/d/yy", "m/d/yyyy", "dd.mm.yyyy", "d-m-yy", "yyyy/mm/dd", "dd\\.mm\\.yyyy", "[$-409]m/d/yyyy;@", "[Red]dd/mm/yyyy"]) {
      expect([code, formatDateCopy(at, code)]).toEqual([code, "2024-01-06"]);
    }
    expect(formatDateCopy(at, "dd.mm.yyyy h:mm")).toBe("2024-01-06 21:30");
    expect(formatDateCopy(at, "m/d/yyyy h:mm AM/PM")).toBe("2024-01-06 21:30");
    expect(formatDateCopy(at, "dd/mm/yyyy hh:mm:ss")).toBe("2024-01-06 21:30:45");
    expect(formatDateCopy(at, "ddd dd/mm/yyyy")).toBe("2024-01-06");
  });

  test("the time is the one the screen shows", () => {
    // 59.96 seconds with one place shows 0:01:00.0, so the copy says so.
    expect(formatDateCopy(45297 + 59.96 / 86400, "dd/mm/yyyy hh:mm:ss.0")).toBe("2024-01-06 00:01:00");
  });

  test("a month in letters stays as shown when a sheet reads it back as the same day, and goes out year first when not", () => {
    for (const code of ["d mmm yyyy", "d mmmm yyyy", "mmm d, yyyy", "mmmm d, yyyy", "mmmm d yyyy"]) expect([code, formatDateCopy(at, code)]).toEqual([code, undefined]);
    for (const code of ["d-mmm-yy", "d-mmm-yyyy", "dddd, d mmmm yyyy", "d mmm yyyy hh:mm", "d mmm yy"]) expect([code, typeof formatDateCopy(at, code)]).toEqual([code, "string"]);
    expect(formatDateCopy(at, "d-mmm-yy")).toBe("2024-01-06");
    expect(formatDateCopy(at, "d mmm yyyy hh:mm")).toBe("2024-01-06 21:30");
  });

  test("a code that shows part of a date, only a time, or not a date at all stays as shown", () => {
    for (const code of ["mmm yyyy", "mm/yyyy", "dddd", "d", "d mmm", "dd/mm", "h:mm", "mm:ss", "[h]:mm", "h:mm AM/PM", "0.00", "General", "@", "[>1]dd/mm/yyyy;0"]) {
      expect([code, formatDateCopy(at, code)]).toEqual([code, undefined]);
    }
    expect(formatDateCopy(-1, "dd/mm/yyyy")).toBeUndefined();
  });

  test("what the screen and TEXT show does not change", () => {
    expect(formatWithCode(at, "dd/mm/yyyy")).toBe("06/01/2024");
    expect(formatWithCode(at, "dd.mm.yyyy h:mm")).toBe("06.01.2024 21:30");
    expect(formatWithCode(at, "d mmm yyyy")).toBe("6 Jan 2024");
    expect(formatWithCode(at, "m/d/yy")).toBe("1/6/24");
  });
});
