// What a link and a style can cost: one tag in a file can name thousands of cells, so what each cell
// carries is spent from the same budget the cell text is, and a style keeps only what the grid draws.
import { describe, expect, test } from "bun:test";
import { lookTable, readXlsxPreview } from "../sheets/xlsxPreview";
import { SHEET_PREVIEW_MAX_SLOTS, SHEET_PREVIEW_ZIP } from "./limits";
import { scanned } from "./__tests__/entitySpy";
import { workbookOf } from "./__tests__/xlsxFixture";

const limits = { rows: 5_000, cols: 100, cellChars: 5_000, cells: 500_000, chars: 10_000_000, sheets: 50, slots: SHEET_PREVIEW_MAX_SLOTS, links: 5_000, zip: SHEET_PREVIEW_ZIP };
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

describe("what a sheet's hyperlinks make the reader visit", () => {
  const rel = (id: string, n: number) => `<Relationship Id="${id}" Type="hyperlink" Target="https://example.com/${n}" TargetMode="External"/>`;
  const cell = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';

  test("only the relationships a hyperlink names have their address read", async () => {
    const rels = Array.from({ length: 3_000 }, (_, i) => rel(`r${i}`, i)).join("");
    const xml = `${cell}<hyperlinks><hyperlink ref="B2" r:id="r10"/><hyperlink ref="C3" r:id="r2000"/></hyperlinks>`;
    let links: Array<{ href: string }> | undefined;
    const seen = await scanned(async () => { links = (await readXlsxPreview(workbookOf([{ name: "S", xml, rels }]), limits)).tables[0].links; });
    expect(links?.map((l) => l.href)).toEqual(["https://example.com/10", "https://example.com/2000"]);
    // The address of two relationships went to the unescaper, the 2,998 nobody names did not.
    expect(seen.filter((n) => n === "https://example.com/10".length || n === "https://example.com/2000".length)).toHaveLength(2);
    expect(seen.filter((n) => n >= 20 && n <= 30)).toHaveLength(2);
  });

  test("a sheet that makes no hyperlink reads no relationship at all", async () => {
    const rels = Array.from({ length: 3_000 }, (_, i) => rel(`r${i}`, i)).join("");
    const seen = await scanned(() => readXlsxPreview(workbookOf([{ name: "S", xml: cell, rels }]), limits));
    expect(seen.filter((n) => n >= 20 && n <= 30)).toHaveLength(0);
  });

  test("hyperlinks past the count the budget can keep are not looked at", async () => {
    // The first 5,000 name a relationship the file does not have. The 5,001st names one that exists, and is past the count.
    const tags = Array.from({ length: limits.links }, (_, i) => `<hyperlink ref="A1" r:id="gone${i}"/>`).join("") + '<hyperlink ref="B2" r:id="real"/>';
    const xml = `${cell}<hyperlinks>${tags}</hyperlinks>`;
    const { tables } = await readXlsxPreview(workbookOf([{ name: "S", xml, rels: rel("real", 1) }]), limits);
    expect(tables[0].links).toBeUndefined();
    // Inside the count the same relationship is found.
    const inside = `${cell}<hyperlinks>${tags.slice(0, tags.indexOf('<hyperlink ref="A1" r:id="gone10"/>'))}<hyperlink ref="B2" r:id="real"/></hyperlinks>`;
    expect((await readXlsxPreview(workbookOf([{ name: "S", xml: inside, rels: rel("real", 1) }]), limits)).tables[0].links).toEqual([{ col: 2, row: 2, href: "https://example.com/1" }]);
  });
});

describe("the look of each style a sheet names", () => {
  const known = new Map(Array.from({ length: 70_000 }, (_, i) => [i, { b: true, color: i < 100 ? "red" : undefined, fill: i >= 100 ? `#${i.toString(16).padStart(6, "0")}` : undefined } as never]));

  test("a style number with no look is answered with none and never remembered", () => {
    const table = lookTable(new Map([[1, { b: true }]]));
    let answers = 0;
    for (let style = 1_000; style < 101_000; style++) answers += table.indexOf(style);
    expect(answers).toBe(0);
    expect(table.remembered()).toBe(0);
    // A style the file does describe is remembered, once.
    expect(table.indexOf(1)).toBe(1);
    expect(table.indexOf(1)).toBe(1);
    expect(table.remembered()).toBe(1);
    expect(table.looks).toEqual([{ b: true }]);
  });

  test("styles that draw the same share one look, and a table holds 65,535 looks", () => {
    const same = lookTable(new Map([[1, { b: true, numFmt: "0.00" } as never], [2, { b: true, numFmt: "0.0" } as never]]));
    expect(same.indexOf(1)).toBe(1);
    expect(same.indexOf(2)).toBe(1);
    expect(same.looks).toHaveLength(1);
    const many = lookTable(known);
    for (let style = 0; style < 70_000; style++) many.indexOf(style);
    expect(many.looks.length).toBe(65_535);
    expect(many.indexOf(69_999)).toBe(0);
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

  test("a date or percent code past 255 characters is not read at all, so a file full of long codes stays quick", async () => {
    // The formatter has a cap of its own for a number code, so only a kind the style table names shows that the code was dropped there.
    const long = (code: string) => `${code}&quot;${"x".repeat(300)}&quot;`;
    const codes = [long("yyyy-mm-dd"), long("0%"), "yyyy-mm-dd", "0%"];
    const styles = `<styleSheet><numFmts>${codes.map((c, i) => `<numFmt numFmtId="${200 + i}" formatCode="${c}"/>`).join("")}</numFmts><cellXfs>${xfs(4)}</cellXfs></styleSheet>`;
    const xml = `<sheetData><row r="1"><c r="A1" s="0"><v>46000</v></c><c r="B1" s="1"><v>0.5</v></c><c r="C1" s="2"><v>46000</v></c><c r="D1" s="3"><v>0.5</v></c></row></sheetData>`;
    const { tables } = await readXlsxPreview(workbookOf([{ name: "S", xml }], { styles }), limits);
    expect(tables[0].grid[0]).toEqual(["46000", "0.5", "2025-12-09", "50%"]);
  });
});
