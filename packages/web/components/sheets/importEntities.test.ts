// A file can spend 240 KB on 47 MB of `&lt;`, so what the preview keeps of a cell, a name or a formula is cut before
// it is unescaped, never after. The editor's import keeps a cell whole, a piece at a time, under one text budget. These tests assert on what was unescaped (the longest text handed to the unescaper) and
// on what was kept, not on time or memory.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { SHEET_PREVIEW_MAX_SLOTS, SHEET_PREVIEW_ZIP } from "../sheetPreview/limits";
import { scanned } from "../sheetPreview/__tests__/entitySpy";
import { workbookOf } from "../sheetPreview/__tests__/xlsxFixture";
import { readXlsx, SheetFileError, textOf, unescape, unescapeUpTo, unescapeWhole } from "./importFile";
import { readXlsxPreview } from "./xlsxPreview";

setDefaultTimeout(30_000);
const preview = { rows: 5_000, cols: 100, cellChars: 5_000, cells: 500_000, chars: 10_000_000, sheets: 50, slots: SHEET_PREVIEW_MAX_SLOTS, links: 5_000, zip: SHEET_PREVIEW_ZIP };
const CELL = 32_767;
const LT = (n: number) => "&lt;".repeat(n);
const cell = (attrs: string, inner: string) => `<sheetData><row r="1"><c r="A1"${attrs}>${inner}</c></row></sheetData>`;

const longest = (seen: number[]) => Math.max(0, ...seen);

describe("unescapeUpTo", () => {
  test("cuts the raw text before it unescapes it", async () => {
    const seen = await scanned(() => unescapeUpTo(LT(100_000), 10));
    expect(longest(seen)).toBeLessThanOrEqual(100);
    expect(unescapeUpTo(LT(100_000), 10)).toBe("<".repeat(10));
  });

  test("a cut inside an entity drops the half entity", () => {
    // Thirteen raw characters make one letter, so a cut at 100 falls inside the eighth entity.
    const raw = "&#x000000041;".repeat(100);
    expect(unescapeUpTo(raw, 10)).toBe("A".repeat(7));
    // A lone ampersand is text, and a cut in the middle of one stays.
    expect(unescapeUpTo("a & b ".repeat(30), 10)).toBe("a & b a & ");
  });

  test("a text that fits is unescaped whole, and a cut never splits a surrogate pair", () => {
    expect(unescapeUpTo("&lt;a&amp;b&gt;", 100)).toBe("<a&b>");
    expect(unescapeUpTo("ab&#x1F600;", 3)).toBe("ab");
    expect(unescapeUpTo("ab&#x1F600;", 4)).toBe("ab\u{1F600}");
  });

  test("a number past the last code point is a replacement character, not a crash", () => {
    expect(unescape("a&#x110000;b&#99999999999999;c&#x" + "f".repeat(400) + ";")).toBe("a�b�c�");
  });
});

describe("a text run, shared string, inline string, value and name", () => {
  test("the runs of one cell share its room", async () => {
    // The first run fills all but 767 characters of the cell's room, and the second is far longer than what is left.
    const xml = `<si><r><t>${LT(32_000)}</t></r><r><t>${LT(75_000)}</t></r><r><t>${LT(75_000)}</t></r></si>`;
    let out = "";
    const seen = await scanned(() => (out = textOf(xml)));
    expect(out).toBe("<".repeat(CELL));
    // A run is cut to what is left of the cell's room, ten raw characters for each character still to keep.
    expect(seen.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(CELL * 10);
  });

  test("a shared string stops at the cell's text limit in the preview, even one no cell uses, and is whole in the import", async () => {
    const book = workbookOf([{ name: "S", xml: cell("", "<v>1</v>") }], { parts: { "xl/sharedStrings.xml": `<sst><si><t>${LT(2_000_000)}</t></si></sst>` } });
    const used = workbookOf([{ name: "S", xml: cell(' t="s"', "<v>0</v>") }], { parts: { "xl/sharedStrings.xml": `<sst><si><t>${LT(2_000_000)}</t></si></sst>` } });
    for (const bytes of [book, used]) {
      let shown = "";
      let imported = "";
      const seen = await scanned(async () => {
        shown = (await readXlsxPreview(bytes, preview)).tables[0].grid[0]?.[0] ?? "";
        imported = (await readXlsx(bytes))[0].grid[0]?.[0] ?? "";
      });
      expect(longest(seen)).toBeLessThanOrEqual(CELL * 10);
      if (bytes === used) {
        expect(shown).toBe("<".repeat(preview.cellChars));
        expect(imported).toBe("<".repeat(2_000_000));
      }
    }
  });

  test("an inline string stops at the cell's text limit in the preview and is whole in the import", async () => {
    const bytes = workbookOf([{ name: "S", xml: cell(' t="inlineStr"', `<is><t>${LT(2_000_000)}</t></is>`) }]);
    let shown = "";
    let imported = "";
    const seen = await scanned(async () => {
      shown = (await readXlsxPreview(bytes, preview)).tables[0].grid[0][0];
      imported = (await readXlsx(bytes))[0].grid[0][0];
    });
    expect(longest(seen)).toBeLessThanOrEqual(CELL * 10);
    expect(shown).toBe("<".repeat(preview.cellChars));
    expect(imported).toBe("<".repeat(2_000_000));
  });

  test("the value of a text, an error and a number cell stops at the cell's text limit in the preview and is whole in the import", async () => {
    for (const attrs of [' t="str"', ' t="e"', ""]) {
      const bytes = workbookOf([{ name: "S", xml: cell(attrs, `<v>${LT(2_000_000)}</v>`) }]);
      let shown = "";
      let imported = "";
      const seen = await scanned(async () => {
        shown = (await readXlsxPreview(bytes, preview)).tables[0].grid[0][0];
        imported = (await readXlsx(bytes))[0].grid[0][0];
      });
      expect(longest(seen)).toBeLessThanOrEqual(CELL * 10);
      expect(shown).toBe("<".repeat(preview.cellChars));
      // The editor keeps what a number cell holds as the text it wrote.
      expect(imported).toBe(attrs === "" ? LT(2_000_000) : "<".repeat(2_000_000));
    }
  });

  test("the import refuses a workbook past its text budget, and never cuts a cell to fit", async () => {
    const shared = { parts: { "xl/sharedStrings.xml": `<sst><si><t>${LT(40_000)}</t></si></sst>` } };
    const books = [
      workbookOf([{ name: "S", xml: cell(' t="s"', "<v>0</v>") }], shared),
      workbookOf([{ name: "S", xml: cell(' t="inlineStr"', `<is><r><t>${LT(20_000)}</t></r><r><t>${LT(20_000)}</t></r></is>`) }]),
      workbookOf([{ name: "S", xml: cell(' t="str"', `<v>${LT(40_000)}</v>`) }]),
      workbookOf([{ name: "S", xml: cell("", `<v>${"7".repeat(40_000)}</v>`) }]),
    ];
    for (const bytes of books) {
      expect((await readXlsx(bytes, 40_000))[0].grid[0][0]).toHaveLength(40_000);
      const e = await readXlsx(bytes, 39_999).then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(SheetFileError);
      expect((e as SheetFileError).code).toBe("too-large");
      expect((e as SheetFileError).message).toContain("more text than a sheet can hold");
    }
    // The budget is the workbook's: a shared string and an inline one spend from the same room.
    const two = workbookOf([{ name: "S", xml: cell(' t="inlineStr"', `<is><t>${LT(100)}</t></is>`) }], shared);
    await readXlsx(two, 40_100);
    expect(await readXlsx(two, 40_099).then(() => null, (err: unknown) => err)).toBeInstanceOf(SheetFileError);
  });

  test("a text kept whole is unescaped a piece at a time, and a piece never ends inside an entity", async () => {
    // Seven raw characters a letter, so a cut at any round number falls inside an entity.
    const raw = "&#x41;b".repeat(100_000);
    let out = "";
    const seen = await scanned(() => (out = unescapeWhole(raw, { left: 1_000_000 })));
    expect(out).toBe("Ab".repeat(100_000));
    expect(longest(seen)).toBeLessThanOrEqual(65_536);
  });

  test("a sheet's name stops at 255 characters in the import and 64 in the preview", async () => {
    const bytes = workbookOf([{ name: LT(2_000_000), xml: cell("", "<v>1</v>") }]);
    let shown = "";
    let imported = "";
    const seen = await scanned(async () => {
      shown = (await readXlsxPreview(bytes, preview)).tables[0].name;
      imported = (await readXlsx(bytes))[0].name;
    });
    expect(longest(seen)).toBeLessThanOrEqual(255 * 10);
    expect(shown).toBe("<".repeat(64));
    expect(imported).toBe("<".repeat(255));
  });
});

describe("formulas and rule text in the editor's import", () => {
  const refused = async (bytes: Uint8Array) => {
    const e = await readXlsx(bytes).then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(SheetFileError);
    expect((e as SheetFileError).code).toBe("too-large");
    expect((e as SheetFileError).message).toContain("formula longer than a sheet can hold");
  };

  test("a formula past what Excel can write is refused, one inside it is read whole", async () => {
    const book = (n: number) => workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1"><f>${"1+".repeat(n)}1</f><v>1</v></c></row></sheetData>` }]);
    expect((await readXlsx(book(4_000)))[0].grid[0][0]).toBe(`=${"1+".repeat(4_000)}1`);
    const seen = await scanned(() => refused(book(2_000_000)));
    // Only the sheet's own short name went through the unescaper: the formula was refused as it stood.
    expect(longest(seen)).toBeLessThan(100);
  });

  test("the text and the formulas of a conditional rule are bounded the same way", async () => {
    const rule = (attrs: string, inner: string) => workbookOf([{ name: "S", xml: `${cell("", "<v>1</v>")}<conditionalFormatting sqref="A1"><cfRule ${attrs}>${inner}</cfRule></conditionalFormatting>` }]);
    await refused(rule('type="containsText" text="' + LT(2_000_000) + '"', ""));
    await refused(rule('type="expression"', `<formula>${LT(2_000_000)}</formula>`));
    await refused(rule('type="cellIs" operator="equal"', `<formula>${LT(2_000_000)}</formula>`));
    const ok = await readXlsx(rule('type="containsText" text="a&amp;b"', ""));
    expect(ok[0].conds?.[0].value).toBe("a&b");
  });
});
