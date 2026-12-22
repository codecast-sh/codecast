// What a file may list before the reader gives up on it. A tag can repeat millions of times in a few kilobytes,
// so every list is read as it goes and stops at a count. Each test sits one tag either side of the count: the
// last allowed one reads, the next is refused, and a refusal is the import's own error, never a cut-short list
// (which would hand a cell another cell's string or format). They assert on counts, not on time or memory.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { SHEET_PREVIEW_MAX_SLOTS, SHEET_PREVIEW_ZIP } from "../sheetPreview/limits";
import { workbookOf, zipOf } from "../sheetPreview/__tests__/xlsxFixture";
import { readSheetFile, readXlsx, SheetFileError, textOf, wholeTextOf } from "./importFile";
import { readXlsxPreview } from "./xlsxPreview";

setDefaultTimeout(30_000);
const preview = { rows: 5_000, cols: 100, cellChars: 5_000, cells: 500_000, chars: 10_000_000, sheets: 50, slots: SHEET_PREVIEW_MAX_SLOTS, links: 5_000, zip: SHEET_PREVIEW_ZIP };
const one = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';
const sheet = (xml = one) => [{ name: "S", xml }];
const both = async (bytes: Uint8Array) => {
  await readXlsxPreview(bytes, preview);
  return readXlsx(bytes);
};
const refused = async (run: () => Promise<unknown>, what: string) => {
  const e = await run().then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(SheetFileError);
  expect((e as SheetFileError).code).toBe("too-large");
  expect((e as SheetFileError).message).toContain(what);
};

describe("a list the file repeats", () => {
  test("shared strings stop at 1,000,000", async () => {
    const parts = (n: number) => ({ "xl/sharedStrings.xml": `<sst>${"<si/>".repeat(n)}</sst>` });
    await both(workbookOf(sheet(), { parts: parts(1_000_000) }));
    await refused(() => readXlsxPreview(workbookOf(sheet(), { parts: parts(1_000_001) }), preview), "shared strings");
    await refused(() => readXlsx(workbookOf(sheet(), { parts: parts(1_000_001) })), "shared strings");
  });

  test("cell formats, number formats, fonts, fills and borders stop at 65,490", async () => {
    const book = (inner: string) => workbookOf(sheet(), { styles: `<styleSheet>${inner}<cellXfs><xf/></cellXfs></styleSheet>` });
    const n = 65_490;
    await both(workbookOf(sheet(), { styles: `<styleSheet><cellXfs>${"<xf/>".repeat(n)}</cellXfs></styleSheet>` }));
    await refused(() => readXlsx(workbookOf(sheet(), { styles: `<styleSheet><cellXfs>${"<xf/>".repeat(n + 1)}</cellXfs></styleSheet>` })), "cell formats");
    await both(book(`<numFmts>${'<numFmt numFmtId="5" formatCode="0"/>'.repeat(n)}</numFmts>`));
    await refused(() => readXlsx(book(`<numFmts>${'<numFmt numFmtId="5" formatCode="0"/>'.repeat(n + 1)}</numFmts>`)), "number formats");
    for (const tag of ["font", "fill", "border"]) {
      await both(book(`<${tag}s>${`<${tag}/>`.repeat(n)}</${tag}s>`));
      await refused(() => readXlsx(book(`<${tag}s>${`<${tag}/>`.repeat(n + 1)}</${tag}s>`)), `${tag}s`);
      await refused(() => readXlsxPreview(book(`<${tag}s>${`<${tag}/>`.repeat(n + 1)}</${tag}s>`), preview), `${tag}s`);
    }
  });

  test("conditional styles stop at 65,490 in the editor's import", async () => {
    const book = (n: number) => workbookOf(sheet(), { styles: `<styleSheet><dxfs>${"<dxf></dxf>".repeat(n)}</dxfs><cellXfs><xf/></cellXfs></styleSheet>` });
    await readXlsx(book(65_490));
    await refused(() => readXlsx(book(65_491)), "conditional styles");
  });

  test("a workbook lists 1,000 sheets, counts the ones past it, and the editor refuses it", async () => {
    const book = (n: number) => zipOf({
      "xl/workbook.xml": `<workbook xmlns:r="r"><sheets>${Array.from({ length: n }, (_, i) => `<sheet name="s${i}" sheetId="${i + 1}" r:id="rId1"${i % 10 === 9 ? ' state="hidden"' : ""}/>`).join("")}</sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/worksheets/sheet1.xml": `<worksheet>${one}</worksheet>`,
    });
    // 1,000 listed (900 visible): 50 tabs and 850 not shown. 1,200 tags: the 200 past the list are counted too.
    expect((await readXlsxPreview(book(1_000), preview)).omittedSheets).toBe(850);
    expect((await readXlsxPreview(book(1_200), preview)).omittedSheets).toBe(1_050);
    expect((await readXlsx(book(1_000))).length).toBe(1_000);
    await refused(() => readXlsx(book(1_200)), "sheets");
  });

  test("merged ranges, dropdowns, date rules and conditional formats stop at 100,000 in the editor's import", async () => {
    const n = 100_000;
    const book = (xml: string) => workbookOf(sheet(one + xml));
    const merges = (k: number) => `<mergeCells>${'<mergeCell ref="A1:B2"/>'.repeat(k)}</mergeCells>`;
    expect((await readXlsx(book(merges(n))))[0].merges).toHaveLength(n);
    await refused(() => readXlsx(book(merges(n + 1))), "merged ranges");
    const sqref = (k: number, type: string, formula = "<formula1>\"a,b\"</formula1>") => `<dataValidations><dataValidation type="${type}" sqref="${"A1 ".repeat(k)}">${formula}</dataValidation></dataValidations>`;
    expect((await readXlsx(book(sqref(n, "list"))))[0].lists).toHaveLength(n);
    await refused(() => readXlsx(book(sqref(n + 1, "list"))), "dropdowns");
    await refused(() => readXlsx(book(sqref(n + 1, "date", ""))), "date rules");
    const cf = (k: number) => `<conditionalFormatting sqref="${"A1 ".repeat(k)}"><cfRule type="containsBlanks"></cfRule></conditionalFormatting>`;
    expect((await readXlsx(book(cf(n))))[0].conds).toHaveLength(n);
    await refused(() => readXlsx(book(cf(n + 1))), "conditional formats");
    const rules = (k: number) => `<conditionalFormatting sqref="A1">${'<cfRule type="containsBlanks"></cfRule>'.repeat(k)}</conditionalFormatting>`;
    await refused(() => readXlsx(book(rules(n + 1))), "conditional formats");
  });

  test("array formulas stop at 10,000 and shared formulas at 100,000 in the editor's import", async () => {
    const cells = (k: number, f: (i: number) => string) => `<sheetData><row r="1">${Array.from({ length: k }, (_, i) => `<c r="A1">${f(i)}</c>`).join("")}</row></sheetData>`;
    const arrays = (k: number) => workbookOf(sheet(cells(k, () => '<f t="array" ref="B1:B2">1</f><v>1</v>')));
    const shared = (k: number) => workbookOf(sheet(cells(k, (i) => `<f t="shared" si="${i}">1+1</f><v>2</v>`)));
    await readXlsx(arrays(10_000));
    await refused(() => readXlsx(arrays(10_001)), "array formulas");
    await readXlsx(shared(100_000));
    await refused(() => readXlsx(shared(100_001)), "shared formulas");
  });

  test("styled cells stop at 2,000,000 and the padded grid at 10,000,000 slots in the editor's import", async () => {
    const styles = '<styleSheet><fonts><font><b/></font></fonts><cellXfs><xf/><xf fontId="0"/></cellXfs></styleSheet>';
    const styled = (k: number) => workbookOf(sheet(`<sheetData><row r="1">${'<c r="A1" s="1"/>'.repeat(k)}</row></sheetData>`), { styles });
    expect((await readXlsx(styled(2_000_000)))[0].styles).toHaveLength(2_000_000);
    await refused(() => readXlsx(styled(2_000_001)), "styled cells");
    // One far cell on each of n rows pads each row out to 16,384 slots: 610 rows are 9.99 million, 612 are past 10 million.
    const far = (rows: number) => workbookOf(sheet(`<sheetData>${Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}"><v>1</v></c></row>`).join("")}</sheetData>`));
    expect((await readXlsx(far(610)))[0].grid).toHaveLength(610);
    await refused(() => readXlsx(far(612)), "cells");
  });

  test("dropdown options stop at 1,000,000 across the workbook in the editor's import", async () => {
    const list = (n: number) => `<dataValidation type="list" sqref="A1"><formula1>"${"a,".repeat(n)}"</formula1></dataValidation>`;
    const book = (n: number) => workbookOf([{ name: "S", xml: `${one}<dataValidations>${list(5_000)}</dataValidations>` }, { name: "T", xml: `${one}<dataValidations>${list(n)}</dataValidations>` }]);
    const [s, t] = await readXlsx(book(995_000));
    expect([s.lists![0].values.length, t.lists![0].values.length]).toEqual([5_000, 995_000]);
    await refused(() => readXlsx(book(995_001)), "dropdown options");
  });
});

describe("the text of a cell", () => {
  /** String objects alive because of what `read` gave back. */
  const stringsHeld = async (read: () => unknown) => {
    const count = () => {
      Bun.gc(true);
      return heapStats().objectTypeCounts.string ?? 0;
    };
    const before = count();
    const out = await read();
    const held = count() - before;
    expect(out).toBeTruthy();
    return held;
  };

  test("is joined once from its runs in both readers, not grown run by run", async () => {
    // Grown one at a time, a text is an object for every run it was made of.
    const xml = "<t>ab</t>".repeat(50_000);
    expect(await stringsHeld(() => textOf(xml, 100_000))).toBeLessThan(1_000);
    expect(await stringsHeld(() => wholeTextOf(xml, { left: 100_000 }))).toBeLessThan(1_000);
  });

  test("that starts with = is marked once, however many cells use its shared string", async () => {
    const text = `=${"x".repeat(100_000)}`;
    const cells = Array.from({ length: 20_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`).join("");
    const bytes = workbookOf(sheet(`<sheetData>${cells}</sheetData>`), { parts: { "xl/sharedStrings.xml": `<sst><si><t>${text}</t></si></sst>` } });
    let grid: string[][] = [];
    expect(await stringsHeld(async () => (grid = (await readXlsx(bytes))[0].grid))).toBeLessThan(5_000);
    expect(grid).toHaveLength(20_000);
    expect(grid[19_999][0]).toBe(`'${text}`);
  });

  test("ends at 32,767 characters and at 100,000 runs", () => {
    expect(textOf(`<t>${"a".repeat(50_000)}</t>`)).toHaveLength(32_767);
    expect(textOf("<t>a</t>".repeat(300_000))).toHaveLength(32_767);
    // Empty runs are runs too: the one after the hundred-thousandth is not read.
    expect(textOf(`${"<t></t>".repeat(100_000)}<t>x</t>`)).toBe("");
    expect(textOf(`${"<t></t>".repeat(99_999)}<t>x</t>`)).toBe("x");
  });

  test("keeps the words of rich text, skips phonetic guides, and ends at a tag that never closes", () => {
    expect(textOf('<r><t>Pie </t></r><rPh sb="0"><t>pai</t></rPh><r><t xml:space="preserve">&lt;big&gt;</t></r>')).toBe("Pie <big>");
    expect(textOf("<t>a</t><t>b")).toBe("a");
    expect(textOf("<rPh><t>x</t><t>y</t>")).toBe("");
    expect(textOf("<t/><tx>no</tx><t>yes</t>")).toBe("yes");
  });
});

describe("a delimited file in the editor's import", () => {
  const read = (text: string, name = "a.csv") => readSheetFile(new File([text], name)).then((t) => t[0].grid);
  test("keeps the first 50,000 rows, and refuses more columns than a sheet has instead of dropping them", async () => {
    expect(await read(",\n".repeat(60_000))).toHaveLength(50_000);
    // Empty fields on the end of a line are not columns.
    const wide = await read(`${"x,".repeat(16_384)},,\ny`);
    expect(wide[0]).toHaveLength(16_384);
    expect(wide[1]).toEqual(["y"]);
    await refused(() => read(`${"x,".repeat(16_384)}x\ny`), "columns");
  });

  test("still reads quotes, semicolons and the sep= line, and keeps leading zeros as text", async () => {
    expect(await read('a;"b;c"\n02134;1')).toEqual([["a", "b;c"], ["'02134", "1"]]);
    expect(await read("sep=|\na|b")).toEqual([["a", "b"]]);
  });
});
