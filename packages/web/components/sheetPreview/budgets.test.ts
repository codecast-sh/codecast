// What a hostile or merely huge workbook may cost: the sheet's own numbers
// (column ranges, frozen panes) are clamped, and the workbook as a whole has a
// budget of cells, characters and sheets, so no file chooses what the tab pays.
import { describe, expect, test } from "bun:test";
import { readXlsxPreview } from "../sheets/xlsxPreview";
import { readXlsx } from "../sheets/importFile";
import { SHEET_PREVIEW_MAX_SLOTS, SHEET_PREVIEW_ZIP } from "./limits";
import { parseSheetPreview } from "./parse";
import { workbookOf, zipOf } from "./__tests__/xlsxFixture";

const cell = (ref: string, v: string | number) => `<c r="${ref}"><v>${v}</v></c>`;
const row1 = (c: string) => `<row r="1">${c}</row>`;
const sheetOf = (inner: string, head = "") => [{ name: "S", xml: `${head}<sheetData>${inner}</sheetData>` }];
const small = { rows: 5_000, cols: 100, cellChars: 5_000, cells: 500_000, chars: 10_000_000, sheets: 50, slots: SHEET_PREVIEW_MAX_SLOTS, links: 5_000, zip: SHEET_PREVIEW_ZIP };
const one = async (bytes: Uint8Array) => (await parseSheetPreview(bytes, "a.xlsx")).tabs[0];

describe("column widths", () => {
  test("a <col> range no number can finish is read as whole columns inside the sheet, and ends", async () => {
    const head = `<cols><col min="1e300" max="1e300" width="9" customWidth="1"/><col min="2" max="3.7" width="10" customWidth="1"/><col min="-4" max="x" width="12" customWidth="1"/><col min="5" max="1e9" width="14" customWidth="1"/></cols>`;
    const started = performance.now();
    const tab = await one(workbookOf(sheetOf(row1(cell("A1", 1)), head)));
    expect(performance.now() - started).toBeLessThan(2_000);
    const cols = tab.widths!.map((w) => w.col);
    expect(cols.every((c) => Number.isInteger(c) && c >= 1 && c <= 100)).toBe(true);
    expect(new Set(cols).size).toBe(cols.length);
    expect(tab.widths!.find((w) => w.col === 2)?.w).toBe(70);
    expect(tab.widths!.find((w) => w.col === 5)?.w).toBe(98);
  });

  test("a hundred thousand <col> tags make one width per column, not twenty million", async () => {
    const tags = `<col min="1" max="201" width="9" customWidth="1"/>`.repeat(100_000);
    const started = performance.now();
    const tab = await one(workbookOf(sheetOf(row1(cell("A1", 1)), `<cols>${tags}</cols>`)));
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(tab.widths!.length).toBe(100);
  });

  test("the editor's import reads a tag for every column a sheet has, and refuses a file with more", async () => {
    const book = (tags: number) => workbookOf(sheetOf(row1(cell("A1", 1)), `<cols><col min="1e300" max="1e300" width="9" customWidth="1"/>${`<col min="1" max="201" width="9" customWidth="1"/>`.repeat(tags - 1)}</cols>`));
    const [table] = await readXlsx(book(16_384));
    expect(table.widths!.length).toBe(201);
    expect(table.grid).toEqual([["1"]]);
    await expect(readXlsx(book(16_385))).rejects.toMatchObject({ code: "too-large", message: expect.stringContaining("column widths") });
  });

  test("one range in the editor's import reaches column 1,000, or 200 past where it starts", async () => {
    const last = async (min: number) => (await readXlsx(workbookOf(sheetOf(row1(cell("A1", 1)), `<cols><col min="${min}" max="16384" width="9" customWidth="1"/></cols>`))))[0].widths!.at(-1)!.col;
    expect(await last(1)).toBe(1_000);
    expect(await last(1_500)).toBe(1_700);
    expect(await last(16_300)).toBe(16_384);
  });
});

describe("frozen panes", () => {
  const pane = (attrs: string) => `<sheetViews><sheetView><pane ${attrs} state="frozen"/></sheetView></sheetViews>`;
  test("a negative, fractional or non-numeric split is clamped to whole lines", async () => {
    const at = async (attrs: string) => (await one(workbookOf(sheetOf(row1(cell("A1", 1)), pane(attrs))))).frozen;
    expect(await at('ySplit="-5"')).toBeUndefined();
    expect(await at('ySplit="x" xSplit="-1"')).toBeUndefined();
    expect(await at('ySplit="1.5"')).toEqual({ rows: 1, cols: 0 });
    expect(await at('xSplit="1e300"')).toEqual({ rows: 0, cols: 100 });
  });
});

describe("the workbook's budget", () => {
  test("one long string used by many cells is paid for once per cell, up to the budget", async () => {
    // 1,000 rows of 3 cells of 5,000 characters is 15M characters; the budget is 10M.
    const rows = Array.from({ length: 1_000 }, (_, r) => `<row r="${r + 1}">${["A", "B", "C"].map((c) => `<c r="${c}${r + 1}" t="s"><v>0</v></c>`).join("")}</row>`).join("");
    const tab = await one(workbookOf(sheetOf(rows), { sharedStrings: ["x".repeat(5_000)] }));
    const chars = tab.rows.reduce((n, r) => n + r.reduce((m, c) => m + c.length, 0), 0);
    expect(chars).toBeLessThanOrEqual(10_000_000);
    expect(tab.rows.length).toBeLessThan(1_000);
    expect(tab.rows.length).toBeGreaterThan(600);
    // What was left out is counted, so the footer can say so.
    expect(tab.totalRows).toBe(1_000);
    expect(tab.rows.every((r) => r.length === 3)).toBe(true);
  });

  test("past the cell budget a sheet stops at its last whole row", async () => {
    const rows = Array.from({ length: 20 }, (_, r) => `<row r="${r + 1}">${[1, 2, 3, 4].map((c) => cell(`${"ABCD"[c - 1]}${r + 1}`, c)).join("")}</row>`).join("");
    const { tables } = await readXlsxPreview(workbookOf(sheetOf(rows)), { ...small, cells: 30 });
    expect(tables[0].grid.length).toBe(7);
    expect(tables[0].grid.every((r) => r.length === 4)).toBe(true);
    expect(tables[0].rows).toBe(20);
  });

  test("sheets after the budget is spent are counted, not read", async () => {
    const rows = Array.from({ length: 10 }, (_, r) => `<row r="${r + 1}">${cell(`A${r + 1}`, r)}</row>`).join("");
    const wb = workbookOf([{ name: "A", xml: `<sheetData>${rows}</sheetData>` }, { name: "B", xml: `<sheetData>${rows}</sheetData>` }, { name: "C", xml: `<sheetData>${rows}</sheetData>` }]);
    const { tables, omittedSheets } = await readXlsxPreview(wb, { ...small, cells: 10 });
    expect(tables.map((t) => t.name)).toEqual(["A"]);
    expect(omittedSheets).toBe(2);
  });

  test("twenty thousand <sheet> tags on one part are fifty tabs, one read of the part, and a count", async () => {
    const sheets = Array.from({ length: 20_000 }, (_, i) => `<sheet name="s${i}" sheetId="${i + 1}" r:id="rId1"/>`).join("");
    const bytes = zipOf({
      "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets}</sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">${cell("A1", 1)}</row></sheetData></worksheet>`,
    });
    const started = performance.now();
    const data = await parseSheetPreview(bytes, "a.xlsx");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(data.tabs.length).toBe(50);
    expect(data.omittedSheets).toBe(19_950);
    // The same part is the same rows, not fifty copies.
    expect(data.tabs[49].rows).toBe(data.tabs[0].rows);
  });

  test("styles are a short table and one small index per row, not an object per cell", async () => {
    const styles = `<styleSheet><fonts count="2"><font/><font><b/></font></fonts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="0" fontId="1"/></cellXfs></styleSheet>`;
    const rows = Array.from({ length: 50 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}" s="1"><v>${r}</v></c></row>`).join("");
    const tab = await one(workbookOf(sheetOf(rows), { styles }));
    expect(tab.looks).toEqual([{ b: true }]);
    expect(tab.lookRows!.length).toBe(50);
    expect(tab.lookRows![0]![0]).toBe(1);
  });
});

describe("what counts as the sheet's size", () => {
  test("a formula that shows nothing does not stretch the sheet", async () => {
    const rows = `<row r="1">${cell("A1", 5)}</row><row r="1000"><c r="A1000" t="str"><f>IF(1,"","")</f><v></v></c><c r="B1000"><f>A1</f></c></row>`;
    const tab = await one(workbookOf(sheetOf(rows)));
    expect(tab.totalRows).toBe(1);
    expect(tab.totalCols).toBe(1);
  });

  test("a self-closed shared string is an empty string that keeps its place", async () => {
    const sst = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>a</t></si><si/><si ><t>c</t></si></sst>`;
    const rows = `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>`;
    const tab = await one(workbookOf(sheetOf(rows), { parts: { "xl/sharedStrings.xml": sst } }));
    expect(tab.rows).toEqual([["a", "", "c"]]);
  });

  test("a cell without a reference follows the one before it, a row without a number follows its neighbour", async () => {
    const rows = `<row><c t="inlineStr"><is><t>a</t></is></c><c t="inlineStr"><is><t>b</t></is></c></row><row r="5"><c t="inlineStr"><is><t>c</t></is></c></row><row><c r="C6" t="inlineStr"><is><t>d</t></is></c></row>`;
    const tab = await one(workbookOf(sheetOf(rows)));
    expect(tab.rows).toEqual([["a", "b"], [], [], [], ["c"], ["", "", "d"]]);
  });
});

describe("the worker", () => {
  test("a result the browser cannot copy out is a failure to read, not a hang", async () => {
    const posted: any[] = [];
    const realPost = (self as any).postMessage;
    let calls = 0;
    (self as any).postMessage = (m: any) => {
      calls++;
      if (calls === 1) throw new DOMException("could not be cloned", "DataCloneError");
      posted.push(m);
    };
    try {
      await import("./sheetPreview.worker");
      (self as any).onmessage({ data: { id: 7, bytes: new TextEncoder().encode("a,b\n1,2\n"), name: "a.csv" } });
      for (let i = 0; i < 50 && !posted.length; i++) await new Promise((r) => setTimeout(r, 10));
    } finally {
      (self as any).postMessage = realPost;
    }
    expect(posted[0]).toMatchObject({ id: 7, ok: false, failure: { code: "invalid" } });
  });
});
