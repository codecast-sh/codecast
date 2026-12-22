// A file can spend 240 KB on 47 MB of `&lt;`, so the text a cell, a name or a formula holds is cut before it is
// unescaped, never after. These tests assert on what was unescaped (the longest text handed to the unescaper) and
// on what was kept, not on time or memory.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { SHEET_PREVIEW_MAX_SLOTS, SHEET_PREVIEW_ZIP } from "../sheetPreview/limits";
import { scanned } from "../sheetPreview/__tests__/entitySpy";
import { workbookOf } from "../sheetPreview/__tests__/xlsxFixture";
import { readXlsx, SheetFileError, textOf, unescape, unescapeUpTo } from "./importFile";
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

  test("a shared string stops at the cell's text limit, even one no cell uses", async () => {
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
        expect(imported).toBe("<".repeat(CELL));
      }
    }
  });

  test("an inline string stops at the cell's text limit", async () => {
    const bytes = workbookOf([{ name: "S", xml: cell(' t="inlineStr"', `<is><t>${LT(2_000_000)}</t></is>`) }]);
    let shown = "";
    let imported = "";
    const seen = await scanned(async () => {
      shown = (await readXlsxPreview(bytes, preview)).tables[0].grid[0][0];
      imported = (await readXlsx(bytes))[0].grid[0][0];
    });
    expect(longest(seen)).toBeLessThanOrEqual(CELL * 10);
    expect(shown).toBe("<".repeat(preview.cellChars));
    expect(imported).toBe("<".repeat(CELL));
  });

  test("the value of a text, an error and a number cell stops at the cell's text limit", async () => {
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
      // The editor keeps what a number cell holds as the text it wrote, up to the same limit.
      expect(imported).toBe(attrs === "" ? LT(2_000_000).slice(0, CELL) : "<".repeat(CELL));
    }
  });

  test("a long run of digits in a number cell is cut to the cell's text limit", async () => {
    const imported = (await readXlsx(workbookOf([{ name: "S", xml: cell("", `<v>${"7".repeat(1_000_000)}</v>`) }])))[0].grid[0][0];
    expect(imported).toBe("7".repeat(CELL));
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
