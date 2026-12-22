// What a link and a style can cost: one tag in a file can name thousands of cells, so what each cell
// carries is spent from the same budget the cell text is, and a style keeps only what the grid draws.
import { describe, expect, test } from "bun:test";
import { readXlsxPreview } from "../sheets/xlsxPreview";
import { SHEET_PREVIEW_ZIP } from "./limits";
import { workbookOf } from "./__tests__/xlsxFixture";

const limits = { rows: 5_000, cols: 100, cellChars: 5_000, cells: 500_000, chars: 10_000_000, sheets: 50, links: 5_000, zip: SHEET_PREVIEW_ZIP };
const linked = (ref: string, href: string) => ({
  name: "S",
  xml: `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row></sheetData><hyperlinks><hyperlink ref="${ref}" r:id="rId1"/></hyperlinks>`,
  rels: `<Relationship Id="rId1" Type="hyperlink" Target="${href}" TargetMode="External"/>`,
});
const sizeOf = (links: Array<{ href: string }> | undefined) => (links ?? []).reduce((n, l) => n + l.href.length, 0);

describe("link addresses", () => {
  test("an address longer than a browser takes is not a link", async () => {
    const { tables } = await readXlsxPreview(workbookOf([linked("A1:CV50", `https://example.com/${"a".repeat(100_000)}`)]), limits);
    expect(tables[0].links).toBeUndefined();
  });

  test("one address over a block of cells is paid for once per cell, from the character budget", async () => {
    const href = `https://example.com/${"a".repeat(2_000)}`;
    const { tables } = await readXlsxPreview(workbookOf([linked("A1:CV50", href)]), { ...limits, chars: 50_000 });
    const links = tables[0].links ?? [];
    expect(links.length).toBeGreaterThan(10);
    expect(sizeOf(links)).toBeLessThanOrEqual(50_000);
    // At the real budget the same file keeps no more than the budget holds.
    const full = await readXlsxPreview(workbookOf([linked("A1:CV50", href)]), limits);
    expect(sizeOf(full.tables[0].links)).toBeLessThanOrEqual(limits.chars);
  });

  test("the address of a link that fits is kept", async () => {
    const { tables } = await readXlsxPreview(workbookOf([linked("A1", "https://example.com/a?b=1")]), limits);
    expect(tables[0].links).toEqual([{ col: 1, row: 1, href: "https://example.com/a?b=1" }]);
  });
});

describe("relationships", () => {
  test("a link finds its address among relationships nothing names, which are not kept", async () => {
    const rels = Array.from({ length: 200_000 }, (_, i) => `<Relationship Id="r${i}" Type="hyperlink" Target="https://example.com/${i}" TargetMode="External"/>`).join("");
    const xml = `<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><hyperlinks><hyperlink ref="B2" r:id="r150000"/><hyperlink ref="C3" r:id="nope"/></hyperlinks>`;
    const { tables } = await readXlsxPreview(workbookOf([{ name: "S", xml, rels }]), limits);
    expect(tables[0].links).toEqual([{ col: 2, row: 2, href: "https://example.com/150000" }]);
  });

  test("a workbook's sheets find their parts among relationships nothing names", async () => {
    const rels = Array.from({ length: 50_000 }, (_, i) => `<Relationship Id="x${i}" Target="worksheets/x${i}.xml"/>`).join("");
    const parts = { "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/>${rels}</Relationships>` };
    const { tables } = await readXlsxPreview(workbookOf([{ name: "S", xml: '<sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData>' }], { parts }), limits);
    expect(tables[0].grid).toEqual([["7"]]);
  });
});

describe("style tables", () => {
  const numFmts = (n: number, code: string) => Array.from({ length: n }, (_, i) => `<numFmt numFmtId="${200 + i}" formatCode="${code}"/>`).join("");
  const xfs = (n: number) => Array.from({ length: n }, (_, i) => `<xf numFmtId="${200 + i}" fontId="1"/>`).join("");

  test("thousands of styles that differ only in a number format keep one look, and no code", async () => {
    const styles = `<styleSheet><numFmts>${numFmts(3_000, "0".repeat(10_000))}</numFmts><fonts count="2"><font/><font><b/></font></fonts><cellXfs>${xfs(3_000)}</cellXfs></styleSheet>`;
    const rows = Array.from({ length: 3_000 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}" s="${r}"><v>${r}</v></c></row>`).join("");
    const { tables } = await readXlsxPreview(workbookOf([{ name: "S", xml: `<sheetData>${rows}</sheetData>` }], { styles }), limits);
    expect(tables[0].looks).toEqual([{ b: true }]);
    expect(tables[0].grid[2_999][0]).toBe("2999");
  });

  test("a code past 255 characters shows its number as General, a code within it is read", async () => {
    const styles = `<styleSheet><numFmts>${numFmts(1, "0.00".padEnd(300, "0"))}<numFmt numFmtId="900" formatCode="0.00"/></numFmts><cellXfs><xf numFmtId="200"/><xf numFmtId="900"/></cellXfs></styleSheet>`;
    const xml = `<sheetData><row r="1"><c r="A1" s="0"><v>1.5</v></c><c r="B1" s="1"><v>1.5</v></c></row></sheetData>`;
    const { tables } = await readXlsxPreview(workbookOf([{ name: "S", xml }], { styles }), limits);
    expect(tables[0].grid[0]).toEqual(["1.5", "1.50"]);
  });
});
