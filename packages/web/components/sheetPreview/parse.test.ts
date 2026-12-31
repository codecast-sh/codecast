import { describe, expect, test } from "bun:test";
import { decodeDelimited, parseSheetPreview } from "./parse";
import { SheetFileError } from "../sheets/importFile";
import { workbookOf, zipOf } from "./__tests__/xlsxFixture";

const rowsOf = async (bytes: Uint8Array, name: string) => (await parseSheetPreview(bytes, name)).tabs[0].rows;
const enc = (s: string) => new TextEncoder().encode(s);

const STYLES = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2"><numFmt numFmtId="164" formatCode="d mmm yyyy"/><numFmt numFmtId="165" formatCode="&quot;€&quot;#,##0.00"/></numFmts>
  <cellXfs count="5"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/><xf numFmtId="165"/><xf numFmtId="164"/></cellXfs>
</styleSheet>`;

describe("workbook preview", () => {
  test("shows the cached value of a formula and never the formula", async () => {
    const bytes = workbookOf([{ name: "Sums", xml: `<sheetData><row r="1"><c r="A1"><v>20</v></c><c r="B1"><v>22</v></c><c r="C1"><f>SUM(A1:B1)</f><v>42</v></c><c r="D1" t="str"><f>"x"&amp;"y"</f><v>xy</v></c><c r="E1"><f>NOW()</f></c></row></sheetData>` }]);
    expect(await rowsOf(bytes, "a.xlsx")).toEqual([["20", "22", "42", "xy"]]);
  });

  test("a formula the file holds no result for is counted, a text formula that came out empty is not", async () => {
    // As openpyxl writes it: the formula with an empty value, no matter which spelling of empty.
    const sums = `<row r="1"><c r="A1"><v>1200</v></c></row><row r="2"><c r="A2"><f>SUM(A1:A1)</f><v /></c><c r="B2"><f>A1*2</f><v></v></c><c r="C2"><f t="shared" si="0"/></c></row>`;
    const blank = `<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="str"><f>IF(A1,"","x")</f><v></v></c><c r="C1" t="str"><f>""</f><v/></c><c r="D1"/></row>`;
    const { tabs } = await parseSheetPreview(workbookOf([
      { name: "Sums", xml: `<sheetData>${sums}</sheetData>` },
      { name: "Only formulas", xml: `<sheetData><row r="1"><c r="A1"><f>Sums!A1</f><v/></c></row></sheetData>` },
      { name: "Blank", xml: `<sheetData>${blank}</sheetData>` },
      { name: "Far", xml: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="900000"><c r="A900000"><f>A1</f></c></row></sheetData>` },
    ]), "a.xlsx");
    expect(tabs.map((t) => t.uncalculated)).toEqual([3, 1, undefined, 1]);
    expect(tabs[1]).toMatchObject({ rows: [], totalRows: 0 });
  });

  test("text that looks like a formula stays text, with no apostrophe added", async () => {
    const bytes = workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData>` }], { sharedStrings: ["=HYPERLINK(&quot;http://x&quot;)", "00123"] });
    expect(await rowsOf(bytes, "a.xlsx")).toEqual([['=HYPERLINK("http://x")', "00123"]]);
  });

  test("dates, percents and currency read as Excel formatted them", async () => {
    const bytes = workbookOf(
      [{ name: "S", xml: `<sheetData><row r="1"><c r="A1" s="1"><v>45297</v></c><c r="B1" s="2"><v>0.256</v></c><c r="C1" s="3"><v>1234.5</v></c><c r="D1" s="4"><v>45297</v></c><c r="E1" t="b"><v>1</v></c><c r="F1" t="e"><v>#N/A</v></c></row></sheetData>` }],
      { styles: STYLES },
    );
    const [row] = await rowsOf(bytes, "a.xlsx");
    expect(row[0]).toBe("1/6/2024");
    expect(row[1]).toBe("26%");
    expect(row[2]).toBe("€1,234.50");
    expect(row[3]).toBe("6 Jan 2024");
    expect(row.slice(4)).toEqual(["TRUE", "#N/A"]);
  });

  test("tabs come in workbook order, a hidden sheet is left out, the frozen pane and widths ride along", async () => {
    const bytes = workbookOf([
      { name: "Data", xml: `<sheetViews><sheetView><pane xSplit="1" ySplit="1" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="20" customWidth="1"/></cols><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row></sheetData>` },
      { name: "Secret", hidden: true, xml: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>` },
      { name: "Other", xml: `<sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>` },
    ]);
    const { tabs } = await parseSheetPreview(bytes, "a.xlsx");
    expect(tabs.map((t) => t.name)).toEqual(["Data", "Other"]);
    expect(tabs[0].frozen).toEqual({ rows: 1, cols: 1 });
    expect(tabs[0].widths).toEqual([{ col: 1, w: 140 }]);
  });

  test("only http, https and mailto links survive", async () => {
    const rel = (id: string, target: string) => `<Relationship Id="${id}" TargetMode="External" Target="${target}"/>`;
    const bytes = workbookOf([
      {
        name: "S",
        xml: `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>web</t></is></c><c r="B1" t="inlineStr"><is><t>js</t></is></c><c r="C1" t="inlineStr"><is><t>mail</t></is></c><c r="D1" t="inlineStr"><is><t>file</t></is></c></row></sheetData><hyperlinks><hyperlink ref="A1" r:id="rId1"/><hyperlink ref="B1" r:id="rId2"/><hyperlink ref="C1" r:id="rId3"/><hyperlink ref="D1" r:id="rId4"/></hyperlinks>`,
        rels: rel("rId1", "https://example.com/a") + rel("rId2", "javascript:alert(1)") + rel("rId3", "mailto:a@example.com") + rel("rId4", "file:///etc/passwd"),
      },
    ]);
    const { tabs } = await parseSheetPreview(bytes, "a.xlsx");
    expect(tabs[0].links).toEqual([
      { col: 1, row: 1, href: "https://example.com/a" },
      { col: 3, row: 1, href: "mailto:a@example.com" },
    ]);
  });

  test("rows and columns past the cap are counted, not kept", async () => {
    const bytes = workbookOf([{ name: "Big", xml: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="9000"><c r="A9000"><v>2</v></c><c r="DR9000"><v>3</v></c></row></sheetData>` }]);
    const [tab] = (await parseSheetPreview(bytes, "a.xlsx")).tabs;
    expect(tab.rows.length).toBeLessThanOrEqual(5000);
    expect(tab.rows.every((r) => r.length <= 100)).toBe(true);
    expect(tab.totalRows).toBe(9000);
    expect(tab.totalCols).toBe(122);
  });

  test("a cell reference no sheet can hold is ignored, not padded out to", async () => {
    const bytes = workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="ZZZZZZZZZZ1"><v>1</v></c><c r="A1"><v>7</v></c></row></sheetData>` }]);
    expect(await rowsOf(bytes, "a.xlsx")).toEqual([["7"]]);
  });
});

describe("hostile files", () => {
  test("a part that inflates past what its directory claims is cut off", async () => {
    const bomb = new Uint8Array(60 * 1024 * 1024);
    const bytes = zipOf({
      "xl/workbook.xml": `<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": { body: bomb, claimedSize: 10 },
    });
    expect(bytes.length).toBeLessThan(200_000);
    await expect(parseSheetPreview(bytes, "bomb.xlsx")).rejects.toMatchObject({ code: "too-large" });
  });

  test("a directory that admits the size is refused before anything inflates", async () => {
    const bytes = zipOf({
      "xl/workbook.xml": `<workbook/>`,
      "xl/worksheets/sheet1.xml": { body: "x", claimedSize: 2_000_000_000 },
    });
    await expect(parseSheetPreview(bytes, "a.xlsx")).rejects.toMatchObject({ code: "too-large" });
  });

  test("a workbook of thousands of parts is refused", async () => {
    const parts: Record<string, string> = {};
    for (let i = 0; i < 1_100; i++) parts[`xl/media/${i}.png`] = "x";
    await expect(parseSheetPreview(zipOf(parts), "a.xlsx")).rejects.toMatchObject({ code: "too-large" });
  });

  test("parts a sheet never reads (images, embedded files) are not inflated", async () => {
    // A 150 MB image beside the sheets would break the zip budget if it were read; nothing reads it.
    const bytes = workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>` }], {
      parts: { "xl/media/image1.png": { body: new Uint8Array(150 * 1024 * 1024) } },
    });
    expect(await rowsOf(bytes, "a.xlsx")).toEqual([["1"]]);
  });

  test("a password protected workbook says so", async () => {
    const ole = new Uint8Array(1024);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    // A protected .xlsx holds a stream named EncryptedPackage, written in UTF-16LE.
    ole.set([...("EncryptedPackage")].flatMap((ch) => [ch.charCodeAt(0), 0]), 512);
    await expect(parseSheetPreview(ole, "locked.xlsx")).rejects.toMatchObject({ code: "encrypted" });
    const flagged = zipOf({ "xl/workbook.xml": { body: "<workbook/>", flags: 1 } });
    await expect(parseSheetPreview(flagged, "locked.xlsx")).rejects.toMatchObject({ code: "encrypted" });
  });

  test("an old .xls renamed .xlsx is unreadable, not password protected", async () => {
    const ole = new Uint8Array(1024);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    ole.set([...("Workbook")].flatMap((ch) => [ch.charCodeAt(0), 0]), 512);
    await expect(parseSheetPreview(ole, "old.xlsx")).rejects.toMatchObject({ code: "invalid" });
  });

  test("a damaged file is a SheetFileError, not a crash", async () => {
    const junk = new Uint8Array(2000).map((_, i) => (i * 31) % 251);
    await expect(parseSheetPreview(junk, "junk.xlsx")).rejects.toBeInstanceOf(SheetFileError);
    const cut = workbookOf([{ name: "S", xml: `<sheetData/>` }]).slice(0, 80);
    await expect(parseSheetPreview(cut, "cut.xlsx")).rejects.toBeInstanceOf(Error);
  });

  test("an old .xls is declined by name", async () => {
    await expect(parseSheetPreview(new Uint8Array(10), "old.xls")).rejects.toBeInstanceOf(SheetFileError);
  });
});

describe("delimited files", () => {
  test("quotes, doubled quotes, embedded newlines and a BOM", async () => {
    const text = '﻿name,note\n"Smith, J","said ""hi"""\n"two\nlines",ok\n';
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc(text.slice(1))]);
    expect(await rowsOf(bytes, "a.csv")).toEqual([["name", "note"], ["Smith, J", 'said "hi"'], ["two\nlines", "ok"]]);
  });

  test("semicolons, tabs, and a header that stays frozen", async () => {
    const semi = await parseSheetPreview(enc("a;b;c\n1,5;2;3\n"), "eu.csv");
    expect(semi.tabs[0].rows).toEqual([["a", "b", "c"], ["1,5", "2", "3"]]);
    expect(semi.tabs[0].frozen).toEqual({ rows: 1, cols: 0 });
    expect((await parseSheetPreview(enc("a\tb\n1\t2\n"), "x.tsv")).tabs[0].rows).toEqual([["a", "b"], ["1", "2"]]);
  });

  test("a legacy encoding reads as text, not as replacement characters", async () => {
    const latin1 = new Uint8Array([...enc("name\ncaf"), 0xe9]);
    expect(await rowsOf(latin1, "a.csv")).toEqual([["name"], ["café"]]);
    expect(decodeDelimited(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0x62, 0x00]))).toBe("a,b");
  });

  test("a comma inside quotes does not make the separator; a sep= line names it and is not data", async () => {
    expect(await rowsOf(enc('"a,b,c,d";x;y\n1;2;3\n'), "a.csv")).toEqual([["a,b,c,d", "x", "y"], ["1", "2", "3"]]);
    const marked = await parseSheetPreview(enc("sep=;\nname;note\nAnn;hi, there\n"), "a.csv");
    expect(marked.tabs[0].rows).toEqual([["name", "note"], ["Ann", "hi, there"]]);
    expect(marked.tabs[0].totalRows).toBe(2);
  });

  test("a header line is bold, and stands against the right edge over a column of numbers", async () => {
    const tabOf = async (text: string) => (await parseSheetPreview(enc(text), "a.csv")).tabs[0];
    const looksOf = async (text: string) => {
      const tab = await tabOf(text);
      return tab.lookRows && Array.from(tab.lookRows[0]!, (k) => tab.looks![k - 1]);
    };
    const [text, number] = [{ b: true }, { b: true, al: "right" }];
    expect(await looksOf("name,total,rate,mixed,empty\nAnn,1200,5%,7,\nBob,,6%,n/a,\nCy,$3.50,7%,x,\n")).toEqual([text, number, number, text, text]);
    // Only the header line has a look: the rows under it are the file's own.
    expect((await tabOf("name,total\nAnn,1\n")).lookRows!.length).toBe(1);
    // A first line that holds a number is data, and so is a file's only line.
    expect(await looksOf("Ann,12\nBob,13\n")).toBeUndefined();
    expect(await looksOf("name,total\n")).toBeUndefined();
    expect(await looksOf(",\n1,2\n")).toBeUndefined();
  });

  test("a formula in a csv is text, and leading zeros stay", async () => {
    expect(await rowsOf(enc("id,x\n00123,=1+1\n"), "a.csv")).toEqual([["id", "x"], ["00123", "=1+1"]]);
  });

  test("a very long cell is clipped and the count of rows is the file's", async () => {
    const rows = await parseSheetPreview(enc(`a\n${"x".repeat(20_000)}\n` + "r\n".repeat(6_000)), "a.csv");
    expect(rows.tabs[0].rows[1][0].length).toBe(5_000);
    expect(rows.tabs[0].rows.length).toBe(5_000);
    expect(rows.tabs[0].totalRows).toBe(6_002);
  });
});

describe("the editor's import shares the same bounds", () => {
  test("a reference past the last column is refused, not padded out to and not dropped without a word", async () => {
    const { readXlsx } = await import("../sheets/importFile");
    const at = (ref: string) => workbookOf([{ name: "S", xml: `<sheetData><row r="1"><c r="A1"><v>7</v></c><c r="${ref}1"><v>1</v></c></row></sheetData>` }]);
    expect((await readXlsx(at("XFD")))[0].grid[0]).toHaveLength(16_384);
    for (const ref of ["XFE", "ZZZZZZZZZZ"]) await expect(readXlsx(at(ref))).rejects.toMatchObject({ code: "too-large", message: expect.stringContaining("columns") });
  });

  test("a part that inflates past the import's limit is refused", async () => {
    const { readXlsx } = await import("../sheets/importFile");
    const bomb = zipOf({ "xl/workbook.xml": { body: new Uint8Array(300 * 1024 * 1024), claimedSize: 5 } });
    await expect(readXlsx(bomb)).rejects.toMatchObject({ code: "too-large" });
  });
});
