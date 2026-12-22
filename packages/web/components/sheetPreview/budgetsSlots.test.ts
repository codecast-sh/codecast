// A grid costs more than its cells: a cell far to the right pads its whole row with empty slots, and a styled cell
// takes a row of look numbers whether it holds text or not. The workbook's budget counts both, so 50 sheets of
// 5,000 rows with one styled cell each in column CV cannot cost what 25 million cells would. The tests assert on
// what was kept (the slots of the result, the rows and sheets left out), not on time or memory.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { workbookOf } from "./__tests__/xlsxFixture";
import { readXlsx, SheetFileError } from "../sheets/importFile";
import { readXlsxPreview, type PreviewTable } from "../sheets/xlsxPreview";
import { SHEET_PREVIEW_MAX_CELLS, SHEET_PREVIEW_MAX_CHARS, SHEET_PREVIEW_MAX_COLS, SHEET_PREVIEW_MAX_LINKS, SHEET_PREVIEW_MAX_ROWS, SHEET_PREVIEW_MAX_SHEETS, SHEET_PREVIEW_MAX_SLOTS, SHEET_PREVIEW_ZIP } from "./limits";

setDefaultTimeout(30_000);
const limits = { rows: SHEET_PREVIEW_MAX_ROWS, cols: SHEET_PREVIEW_MAX_COLS, cellChars: 5_000, cells: SHEET_PREVIEW_MAX_CELLS, chars: SHEET_PREVIEW_MAX_CHARS, sheets: SHEET_PREVIEW_MAX_SHEETS, slots: SHEET_PREVIEW_MAX_SLOTS, links: SHEET_PREVIEW_MAX_LINKS, zip: SHEET_PREVIEW_ZIP };
const styles = '<styleSheet><fonts><font><b/></font></fonts><cellXfs><xf/><xf fontId="0"/></cellXfs></styleSheet>';
/** What a result holds: a slot for each place in a grid row, and a row of look numbers (a quarter of the columns, and a header) for each styled row. */
const slotsOf = (tables: PreviewTable[]) =>
  tables.reduce((n, t) => n + t.grid.reduce((m, r) => m + r.length, 0) + (t.lookRows ?? []).reduce((m, r) => m + (r ? limits.cols / 4 + 8 : 0), 0), 0);

/** `rows` rows, each with one styled cell in column CV (the 100th), with the text "x" or none. */
const styledAtCV = (name: string, rows: number, text: boolean) => ({
  name,
  xml: `<sheetData>${Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="CV${i + 1}" s="1"${text ? ' t="inlineStr"><is><t>x</t></is></c>' : "/>"}</row>`).join("")}</sheetData>`,
});
const fifty = (text: boolean) => workbookOf(Array.from({ length: 50 }, (_, i) => styledAtCV(`S${i + 1}`, 5_000, text)), { styles });

describe("padded slots and style rows spend from the workbook's budget", () => {
  test("50 sheets of 5,000 rows with one styled cell in column CV, each with text", async () => {
    const { tables, omittedSheets } = await readXlsxPreview(fifty(true), limits);
    expect(slotsOf(tables)).toBeLessThanOrEqual(limits.slots);
    // Each row takes 134 slots (99 of padding, 34 of style, one for the row), so the budget holds 14,925 of the 250,000 rows.
    const kept = tables.reduce((n, t) => n + t.grid.length, 0);
    expect(kept).toBeGreaterThan(14_000);
    expect(kept).toBeLessThan(15_100);
    // What was left out is said: a cut sheet counts its true rows, and the sheets after it are not shown.
    expect(tables[0].grid.length).toBe(5_000);
    expect(tables[tables.length - 1].rows).toBe(5_000);
    expect(tables.length + omittedSheets).toBe(50);
    expect(omittedSheets).toBeGreaterThan(40);
  });

  test("the same without text: a styled cell with nothing in it still takes its style row", async () => {
    const { tables, omittedSheets } = await readXlsxPreview(fifty(false), limits);
    expect(slotsOf(tables)).toBeLessThanOrEqual(limits.slots);
    const styled = tables.reduce((n, t) => n + (t.lookRows ?? []).filter(Boolean).length, 0);
    expect(styled).toBeGreaterThan(58_000);
    expect(styled).toBeLessThan(59_000);
    expect(tables.length + omittedSheets).toBe(50);
    expect(omittedSheets).toBeGreaterThan(30);
  });

  test("a sheet cut by the slot budget keeps its whole rows and the footer's true row count", async () => {
    const { tables } = await readXlsxPreview(workbookOf([styledAtCV("A", 5_000, true)], { styles }), { ...limits, slots: 10_000 });
    // 10,000 slots at 134 a row.
    expect(tables[0].grid.length).toBe(74);
    expect(tables[0].grid.every((r) => r.length === 100 && r[99] === "x")).toBe(true);
    expect(tables[0].rows).toBe(5_000);
    expect(tables[0].lookRows?.length).toBe(74);
  });

  test("unstyled cells spend their padding too, with no style row to stop the sheet first", async () => {
    const xml = `<sheetData>${Array.from({ length: 5_000 }, (_, i) => `<row r="${i + 1}"><c r="CV${i + 1}"><v>1</v></c></row>`).join("")}</sheetData>`;
    const { tables } = await readXlsxPreview(workbookOf([{ name: "A", xml }]), { ...limits, slots: 10_000 });
    // A row takes 100 slots, 99 of padding and one for the row, so the hundredth row takes the last one.
    expect(tables[0].grid.length).toBe(100);
    expect(tables[0].grid.every((r) => r.length === 100 && r[99] === "1")).toBe(true);
    expect(tables[0].rows).toBe(5_000);
    expect(tables[0].lookRows).toBeUndefined();
  });

  test("a wide, sparse workbook still opens whole, and one past the budget says what it left out", async () => {
    // A value in column A and another in CV, both styled: a row takes 134 slots (99 of padding, 34 of style, one for the row).
    const wide = (name: string, rows: number) => ({
      name,
      xml: `<sheetData>${Array.from({ length: rows }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}" s="1"><v>${r}</v></c><c r="CV${r + 1}" s="1"><v>${r}</v></c></row>`).join("")}</sheetData>`,
    });
    const ten = await readXlsxPreview(workbookOf(Array.from({ length: 10 }, (_, i) => wide(`S${i + 1}`, 1_000)), { styles }), limits);
    expect(ten.omittedSheets).toBe(0);
    expect(ten.tables.map((t) => t.grid.length)).toEqual(Array(10).fill(1_000));
    // A single sheet of 5,000 rows takes 670,000, a third of the budget.
    const tall = await readXlsxPreview(workbookOf([wide("T", 5_000)], { styles }), limits);
    expect(tall.omittedSheets).toBe(0);
    expect(tall.tables[0].grid.length).toBe(5_000);
    expect(slotsOf(tall.tables)).toBeGreaterThan(600_000);
    expect(slotsOf(tall.tables)).toBeLessThan(700_000);
    // Twenty of the 1,000-row sheets are 2.66 million (133 slots a row): fifteen open whole, the sixteenth stops at its last whole row, and the footer counts the other four.
    const twenty = await readXlsxPreview(workbookOf(Array.from({ length: 20 }, (_, i) => wide(`S${i + 1}`, 1_000)), { styles }), limits);
    expect(twenty.tables.length).toBe(16);
    expect(twenty.omittedSheets).toBe(4);
    expect(twenty.tables.slice(0, 15).every((t) => t.grid.length === 1_000)).toBe(true);
    expect(twenty.tables[15].grid.length).toBeGreaterThan(30);
    expect(twenty.tables[15].grid.length).toBeLessThan(45);
    expect(twenty.tables[15].rows).toBe(1_000);
  });
});

describe("the editor's import", () => {
  test("counts padded slots across the sheets of a workbook, not one sheet at a time", async () => {
    // A cell in column XFD pads its row with 16,383 slots, so 400 rows are 6.5 million: one such sheet is read, two are not.
    const far = (name: string) => ({ name, xml: `<sheetData>${Array.from({ length: 400 }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}"><v>1</v></c></row>`).join("")}</sheetData>` });
    expect((await readXlsx(workbookOf([far("A")])))[0].grid.length).toBe(400);
    const e = await readXlsx(workbookOf([far("A"), far("B")])).then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(SheetFileError);
    expect((e as SheetFileError).code).toBe("too-large");
    expect((e as SheetFileError).message).toContain("cells");
  });
});
