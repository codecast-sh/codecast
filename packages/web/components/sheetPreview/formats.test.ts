// What a preview prints for the number formats Excel writes, and for the dates
// of each calendar system. Each case is a cell holding a number under a format.
import { describe, expect, test } from "bun:test";
import { readXlsx } from "../sheets/importFile";
import { parseSheetPreview } from "./parse";
import { workbookOf } from "./__tests__/xlsxFixture";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
/** One cell per case: the stored number, shown under a custom format code or a built-in id. */
async function show(cases: Array<[number, string | number]>, workbookPr?: string, locale = "en-US"): Promise<string[]> {
  const codes = cases.filter(([, f]) => typeof f === "string") as Array<[number, string]>;
  const fmtId = (f: string | number) => (typeof f === "number" ? f : 164 + codes.findIndex(([, c]) => c === f));
  const styles = `<styleSheet><numFmts count="${codes.length}">${codes.map(([, c], i) => `<numFmt numFmtId="${164 + i}" formatCode="${esc(c)}"/>`).join("")}</numFmts><cellXfs count="${cases.length}">${cases.map(([, f]) => `<xf numFmtId="${fmtId(f)}"/>`).join("")}</cellXfs></styleSheet>`;
  const row = cases.map(([n], i) => `<c r="${String.fromCharCode(65 + i)}1" s="${i}"><v>${n}</v></c>`).join("");
  const bytes = workbookOf([{ name: "S", xml: `<sheetData><row r="1">${row}</row></sheetData>` }], { styles, workbookPr });
  return (await parseSheetPreview(bytes, "a.xlsx", locale)).tabs[0].rows[0];
}

describe("currency", () => {
  test("the symbol comes from [$SYM-LCID], in the place the format gives it", async () => {
    const out = await show([
      [1234.5, "[$€-407]#,##0.00"],
      [1234.5, "#,##0.00\\ [$€-407]"],
      [1234.5, "[$£-809]#,##0.00"],
      [1234.5, "#,##0.00\\ [$zł-415]"],
      [1234.5, "[$EUR-407]\\ #,##0.00"],
      [1234.5, "#,##0.00\\ [$kr-41D]"],
    ]);
    expect(out).toEqual(["€1,234.50", "1,234.50 €", "£1,234.50", "1,234.50 zł", "EUR 1,234.50", "1,234.50 kr"]);
  });

  test("a locale with no symbol is not a currency, and gains no dollar sign", async () => {
    expect(await show([[1234.5, "[$-409]#,##0.00"]])).toEqual(["1,234.50"]);
  });

  test("a plain symbol in quotes still reads as money", async () => {
    expect(await show([[1234.5, '"€"#,##0.00'], [1234.5, "$#,##0.00"]])).toEqual(["€1,234.50", "$1,234.50"]);
  });

  test("the editor's import keeps the same symbol", async () => {
    const styles = `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="[$€-407]#,##0.00"/></numFmts><cellXfs count="1"><xf numFmtId="164"/></cellXfs></styleSheet>`;
    const [table] = await readXlsx(workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1" s="0"><v>5</v></c></row></sheetData>` }], { styles }));
    expect(table.grid[0][0]).toBe("€5");
  });
});

describe("codes that print raw characters", () => {
  test("spacing and fill codes print nothing, a third section is zero", async () => {
    const out = await show([
      [1234.5, "_(* #,##0.00_);_(* \\(#,##0.00\\);_(* \"-\"??_);_(@_)"],
      [-1234.5, "_(* #,##0.00_);_(* \\(#,##0.00\\);_(* \"-\"??_);_(@_)"],
      [0, "_(* #,##0.00_);_(* \\(#,##0.00\\);_(* \"-\"??_);_(@_)"],
      [1234, "#,##0_);(#,##0)"],
      [-1234, "#,##0_);(#,##0)"],
    ]);
    expect(out.join("|")).not.toMatch(/[_*\\]/);
    expect(out[0].trim()).toBe("1,234.50");
    expect(out[1].trim()).toBe("(1,234.50)");
    expect(out[2].trim()).toBe("-");
    expect(out[3].trim()).toBe("1,234");
    expect(out[4].trim()).toBe("(1,234)");
  });

  test("an escaped dash in a date code is a dash", async () => {
    expect(await show([[45297, "yyyy\\-mm\\-dd"], [45297, "[$-409]d\\-mmm\\-yy;@"]])).toEqual(["2024-01-06", "6-Jan-24"]);
  });

  test("the built-in formats Excel never writes out", async () => {
    // 1 and 2 are 0 and 0.00 (no grouping), 37 to 40 the parenthesis forms.
    const out = await show([[1234.5, 1], [1234.5, 2], [-1234.5, 37], [1234.5, 39], [-1234.5, 40]]);
    expect(out.map((s) => s.trim())).toEqual(["1235", "1234.50", "(1,235)", "1,234.50", "(1,234.50)"]);
  });
});

describe("dates", () => {
  test("the 1904 offset applies to dates, not to every custom format", async () => {
    const pr = '<workbookPr date1904="1"/>';
    expect(await show([[1.5, "0.00"], [1.5, "#,##0.0"], [0, 14], [0, "yyyy-mm-dd"]], pr)).toEqual(["1.50", "1.5", "1/1/1904", "1904-01-01"]);
  });

  test("a serial before March 1900 is the day Excel shows, not the one before", async () => {
    // Excel counts a 29 February 1900 that did not exist, so its 1 to 59 are a day later than the calendar's.
    expect(await show([[1, 14], [59, 14], [61, 14], [45297, 14]])).toEqual(["1/1/1900", "2/28/1900", "3/1/1900", "1/6/2024"]);
  });

  // 45297.3965625 is 6 January 2024, 9:31:03.
  test("a built-in date or time reads the way Excel prints it, though the file names it by number only", async () => {
    const at = 45297.3965625;
    expect(await show([14, 15, 16, 17, 18, 19, 20, 21, 22, 45].map((id) => [at, id]))).toEqual(["1/6/2024", "6-Jan-24", "6-Jan", "Jan-24", "9:31 AM", "9:31:03 AM", "9:31", "9:31:03", "1/6/2024 9:31", "31:03"]);
    expect(await show([[1.24, 46], [328.7 / 86_400, 47], [328.96 / 86_400, 47]])).toEqual(["29:45:36", "05:28.7", "05:29.0"]);
  });

  test("the built-in short date (14) prints in the reader's locale, and a code of the same letters does not", async () => {
    const at = 45297.3965625;
    const cases: Array<[number, string | number]> = [[at, 14], [at, "m/d/yyyy"], [at, 22]];
    expect(await show(cases, undefined, "en-US")).toEqual(["1/6/2024", "1/6/2024", "1/6/2024 9:31"]);
    expect(await show(cases, undefined, "en-GB")).toEqual(["06/01/2024", "1/6/2024", "1/6/2024 9:31"]);
    expect(await show(cases, undefined, "de-DE")).toEqual(["6.1.2024", "1/6/2024", "1/6/2024 9:31"]);
  });

  test("with no locale given, the reader's own is the browser's", async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { language: "de-DE" }, configurable: true });
    try {
      const bytes = workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1" s="0"><v>45297</v></c></row></sheetData>` }], { styles: `<styleSheet><cellXfs count="1"><xf numFmtId="14"/></cellXfs></styleSheet>` });
      expect((await parseSheetPreview(bytes, "a.xlsx")).tabs[0].rows[0]).toEqual(["6.1.2024"]);
    } finally {
      if (real) Object.defineProperty(globalThis, "navigator", real);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  test("a file that writes its own code for id 14 is followed as written", async () => {
    const styles = `<styleSheet><numFmts count="1"><numFmt numFmtId="14" formatCode="dd/mm/yyyy"/></numFmts><cellXfs count="1"><xf numFmtId="14"/></cellXfs></styleSheet>`;
    const bytes = workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1" s="0"><v>45297</v></c></row></sheetData>` }], { styles });
    expect((await parseSheetPreview(bytes, "a.xlsx", "de-DE")).tabs[0].rows[0]).toEqual(["06/01/2024"]);
  });

  test("the 1904 system and the day Excel counts that 1900 never had still land on the right calendar day", async () => {
    expect(await show([[1, 14], [61, 14]], undefined, "en-GB")).toEqual(["01/01/1900", "01/03/1900"]);
    expect(await show([[0, 14]], '<workbookPr date1904="1"/>', "en-GB")).toEqual(["01/01/1904"]);
  });

  test("a date code of the file's own is followed as written, the ones close to the sheet's date included", async () => {
    expect(await show([[45297, "yy-mm-dd"], [45297, "yyyy-m-d"], [45297, "dd/mm/yyyy"], [0.3965625, "h:mm"], [1.24, "[h]:mm"]])).toEqual(["24-01-06", "2024-1-6", "06/01/2024", "9:31", "29:45"]);
  });

  test("a date Excel has no day for keeps the plain form", async () => {
    expect(await show([[-0.5, 20], [2_958_466, 14]])).toEqual(["-12:00", "10000-01-01"]);
  });

  test("the editor's import still types a built-in date the sheet's one way", async () => {
    const styles = `<styleSheet><cellXfs count="1"><xf numFmtId="14"/></cellXfs></styleSheet>`;
    const [table] = await readXlsx(workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1" s="0"><v>45297</v></c></row></sheetData>` }], { styles }));
    expect(table.grid[0][0]).toBe("2024-01-06");
  });
});
