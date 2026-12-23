import { describe, expect, test } from "bun:test";
import { shiftPlainDecimals } from "@codecast/shared/artifacts/sheets";
import { workbookOf } from "../sheetPreview/__tests__/xlsxFixture";
import { readXlsx } from "./importFile";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** One sheet of three numbers and their SUM, all in a style with the given number format code. */
function book(code: string): Uint8Array {
  return workbookOf(
    [{ name: "S", xml: `<sheetData><row r="1"><c r="A1" s="1"><v>1234.5</v></c><c r="B1" s="1"><v>-10.5</v></c><c r="C1" s="1"><v>0</v></c><c r="D1"><f>SUM(A1:C1)</f><v>1224</v></c></row></sheetData>` }],
    { styles: `<styleSheet><numFmts><numFmt numFmtId="170" formatCode="${esc(code)}"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>` },
  );
}

async function sheetOf(tables: Awaited<ReturnType<typeof readXlsx>>) {
  const { LiveSheet, importTablesOps } = await import("@codecast/shared/artifacts/sheets");
  const { foldOps, toElement } = await import("@codecast/shared/artifacts");
  const base = new LiveSheet();
  base.update([]);
  const r = importTablesOps(base.model, tables);
  const live = new LiveSheet();
  live.update([...foldOps(new Map(), r.ops)].map(([k, x]: any) => toElement(k, x)));
  return { live, tab: r.tabIds[0], cell: (c: number, row: number) => live.wb.cell(r.tabIds[0], c, row) };
}

const CODES = [
  "#,##0.00\\ [$EUR-407]", "[$EUR]\\ #,##0.00", "#,##0.00\\ [$€-407]", "[$£-809]#,##0.00", "#,##0.00\\ [$kr-41D]", "#,##0.00\\ [$zł-415]",
  "[$CHF-807]\\ #,##0.00", "[$¥-411]#,##0", "[$₹-4009]\\ #,##0.00", "[$R$-416]\\ #,##0.00", "[$$-409]#,##0.00", "[$USD]\\ #,##0.00",
  '"$"#,##0.00', '"€"#,##0.00', '"¥"#,##0', "$#,##0.00", "[$-409]#,##0.00", '_-* #,##0.00\\ [$€-407]_-', '_-* #,##0.00\\ "€"_-;\\-* #,##0.00\\ "€"_-',
  '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
];

describe("an editor import of money", () => {
  test.each(CODES)("%s imports as numbers that add up, before and after an export", async (code) => {
    const { sheetXlsx } = await import("./exportFile");
    const first = await sheetOf(await readXlsx(book(code)));
    expect([1, 2, 3].map((c) => typeof first.cell(c, 1)?.value)).toEqual(["number", "number", "number"]);
    expect(first.cell(4, 1)?.value).toBe(1224);
    // Out and in again: still numbers, still adding up.
    const second = await sheetOf(await readXlsx(sheetXlsx(first.live.model, first.live.wb)));
    expect([1, 2, 3].map((c) => typeof second.cell(c, 1)?.value)).toEqual(["number", "number", "number"]);
    expect(second.cell(4, 1)?.value).toBe(1224);
  });

  test("a symbol the sheet cannot read in a typed number is not written before the digits", async () => {
    const t = await readXlsx(book("#,##0.00\\ [$EUR-407]"));
    expect(t[0].grid[0].slice(0, 2)).toEqual(["1234.5", "-10.5"]);
    const y = await readXlsx(book('"¥"#,##0'));
    expect(y[0].grid[0].slice(0, 2)).toEqual(["1234.5", "-10.5"]);
    // One it can read stays in the cell, as before.
    const e = await readXlsx(book('"€"#,##0.00'));
    expect(e[0].grid[0].slice(0, 2)).toEqual(["€1234.5", "-€10.5"]);
  });

  test("European accounting shows its own text, the symbol after the number and a minus", async () => {
    const { sheetCsv } = await import("./exportFile");
    for (const code of ["_-* #,##0.00\\ [$€-407]_-", '_-* #,##0.00\\ "€"_-;\\-* #,##0.00\\ "€"_-']) {
      const s = await sheetOf(await readXlsx(book(code)));
      expect(sheetCsv(s.live.model, s.live.wb, s.tab).trim()).toBe('"1,234.50 €",-10.50 €,0.00 €,"1,224.00 €"');
    }
  });
});

describe("hostile format codes", () => {
  test("a code past Excel's 255 characters is read as a shorter one is", async () => {
    for (const n of [10, 100]) expect((await readXlsx(book(`0${"[$a".repeat(n)}0`)))[0].grid[0].slice(0, 3)).toEqual(["$1234.5", "-$10.5", "$0"]);
  });

  test("a long code shared by thousands of styles is read once, not once a style", async () => {
    const bytes = workbookOf([{ name: "S", xml: '<sheetData><row r="1"><c r="A1" s="1"><v>1</v></c></row></sheetData>' }], {
      styles: `<styleSheet><numFmts><numFmt numFmtId="170" formatCode="0.0${"[".repeat(1_000_000)}"/></numFmts><cellXfs>${'<xf numFmtId="170"/>'.repeat(20_000)}</cellXfs></styleSheet>`,
    });
    let reads = 0;
    const real = String.prototype.split;
    String.prototype.split = function (this: string, ...args: any[]) {
      if (args[0] === ";" && this.length > 1_000_000) reads++;
      return (real as any).apply(this, args);
    } as typeof real;
    try {
      expect((await readXlsx(bytes))[0].styles![0].style.code).toHaveLength(1_000_003);
    } finally {
      String.prototype.split = real;
    }
    expect(reads).toBe(1);
  });

  test("a code of a million unclosed brackets is read in one pass", async () => {
    const time = async (n: number) => { const b = book(`0${"[$a".repeat(n)}0`); const t0 = performance.now(); await readXlsx(b); return performance.now() - t0; };
    await time(100);
    expect(await time(1_000_000)).toBeLessThan(3_000);
  });
});

describe("More and Fewer decimals on a plain code", () => {
  test("rewrite the digits of 0 and 0.00", () => {
    expect(shiftPlainDecimals("0.00", 1)).toBe("0.000");
    expect(shiftPlainDecimals("0.00", -1)).toBe("0.0");
    expect(shiftPlainDecimals("0.0", -1)).toBe("0");
    expect(shiftPlainDecimals("0", 1)).toBe("0.0");
    expect(shiftPlainDecimals("0", -1)).toBe("0");
    expect(shiftPlainDecimals("#,##0.00", 1)).toBeUndefined();
    expect(shiftPlainDecimals('0" units"', 1)).toBeUndefined();
    expect(shiftPlainDecimals(undefined, 1)).toBeUndefined();
  });
});
