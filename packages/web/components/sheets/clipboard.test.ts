// Copy and paste inside a sheet keep formulas even though the system
// clipboard (Chrome) keeps only text/plain and text/html.
import { describe, expect, test } from "bun:test";
import { foldOps, toElement, type ArtifactElement, type ArtifactOp } from "@codecast/shared/artifacts";
import { parseSheetPreview } from "../sheetPreview/parse";
import { rangeText } from "../sheetPreview/selection";
import { workbookOf } from "../sheetPreview/__tests__/xlsxFixture";
import { LiveSheet } from "./sheetCore";
import { pasteSheetClipboard, writeSheetClipboard, type SheetCtx } from "./sheetActions";

function sheet(inputs: Record<string, string>) {
  const ops: ArtifactOp[] = [{ k: "tab:Sheet1", put: { kind: "tab", name: "Sheet1", order: 0 } }];
  for (const [a1, input] of Object.entries(inputs)) ops.push({ k: `c:Sheet1!${a1}`, put: { kind: "cell", input } });
  const state = foldOps(new Map(), ops);
  const live = new LiveSheet();
  live.update([...state].map(([k, s]) => toElement(k, s)) as ArtifactElement[]);
  return live;
}

/** A clipboard that, like Chrome's, drops every type but text and HTML between copy and paste. */
function systemClipboard() {
  const stored = new Map<string, string>();
  const event = () => ({ preventDefault() {}, clipboardData: { setData: (t: string, v: string) => { if (t === "text/plain" || t === "text/html") stored.set(t, v); }, getData: (t: string) => stored.get(t) ?? "" } }) as any;
  return { event };
}

function ctx(live: LiveSheet, rect: { c0: number; r0: number; c1: number; r1: number }, applied: ArtifactOp[][]): SheetCtx {
  const tab = live.model.byId.get("Sheet1")!;
  const S = { current: { model: live.model, wb: live.wb, tab, activeTabId: "Sheet1", sel: { anchor: { col: rect.c0, row: rect.r0 }, focus: { col: rect.c1, row: rect.r1 } }, rect, hiddenRows: new Set<number>(), readOnly: false } };
  return { S, docId: "doc1", pasteValuesRef: { current: false }, apply: (ops: ArtifactOp[]) => applied.push(ops), select: () => {}, setCopyRect: () => {}, move: () => {} } as unknown as SheetCtx;
}

describe("sheet clipboard", () => {
  test("a copy pasted through a text+HTML-only clipboard keeps formulas, shifted", () => {
    const live = sheet({ A1: "1", B1: "2", C1: "=A1+B1" });
    const clip = systemClipboard();
    const applied: ArtifactOp[][] = [];
    writeSheetClipboard(clip.event(), false, ctx(live, { c0: 3, r0: 1, c1: 3, r1: 1 }, applied));
    pasteSheetClipboard(clip.event(), ctx(live, { c0: 4, r0: 2, c1: 4, r1: 2 }, applied));
    const put = applied.flat().find((op) => op.k === "c:Sheet1!D2") as any;
    expect(put?.put?.input ?? put?.set?.input).toBe("=B2+C2");
  });

  test("text from elsewhere still pastes as values", () => {
    const live = sheet({ A1: "1" });
    const applied: ArtifactOp[][] = [];
    const e = { preventDefault() {}, clipboardData: { getData: (t: string) => (t === "text/plain" ? "x\ty" : "") } } as any;
    pasteSheetClipboard(e, ctx(live, { c0: 1, r0: 3, c1: 1, r1: 3 }, applied));
    const ops = applied.flat() as any[];
    expect(ops.find((o) => o.k === "c:Sheet1!B3")?.put?.input).toBe("y");
  });

  test.each(["en-GB", "en-US", "de-DE", "ar-EG", "th-TH"])("a short date copied from a file's preview pastes as the same day for a reader in %s", async (locale) => {
    // 45297 is 6 January 2024: British text for it, 06/01/2024, is 1 June to a sheet.
    const styles = `<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`;
    const xml = `<sheetData><row r="2"><c r="B2" s="1"><v>45297.75</v></c><c r="C2"><v>7</v></c><c r="D2" s="1"><v>45298</v></c></row></sheetData>`;
    const tab = (await parseSheetPreview(workbookOf([{ name: "S", xml }], { styles }), "a.xlsx", locale)).tabs[0];
    const text = rangeText(tab.rows, { r0: 1, r1: 2, c0: 2, c1: 4 }, tab.copies);
    expect(text).toBe("\t\t\n2024-01-06\t7\t2024-01-07");
    const applied: ArtifactOp[][] = [];
    const e = { preventDefault() {}, clipboardData: { getData: (t: string) => (t === "text/plain" ? text : "") } } as any;
    pasteSheetClipboard(e, ctx(sheet({ A1: "x" }), { c0: 1, r0: 1, c1: 1, r1: 1 }, applied));
    const input = (applied.flat() as any[]).find((o) => o.k === "c:Sheet1!A2")?.put?.input;
    const live = sheet({ A1: input, B1: "=MONTH(A1)", C1: "=DAY(A1)" });
    expect([live.wb.value("Sheet1", 2, 1), live.wb.value("Sheet1", 3, 1)]).toEqual([1, 6]);
  });
  test.each(["en-GB", "en-US", "de-DE", "ar-EG", "th-TH"])("a date under the file's own digits-only code pastes as the same day and time for a reader in %s", async (locale) => {
    // 45297.8965625 is 6 January 2024, 21:31. Each code shows it in the file's own order, the same for every reader.
    const codes = ["dd/mm/yyyy", "m/d/yy", "dd.mm.yyyy h:mm", "m/d/yyyy h:mm AM/PM", "d-mmm-yy", "d mmm yyyy", "mmm yyyy", "dddd"];
    const numFmts = codes.map((c, i) => `<numFmt numFmtId="${164 + i}" formatCode="${c}"/>`).join("");
    const styles = `<styleSheet><numFmts count="${codes.length}">${numFmts}</numFmts><cellXfs count="${codes.length}">${codes.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join("")}</cellXfs></styleSheet>`;
    const cells = codes.map((_, i) => `<c r="${String.fromCharCode(65 + i)}1" s="${i}"><v>45297.8965625</v></c>`).join("");
    const tab = (await parseSheetPreview(workbookOf([{ name: "S", xml: `<sheetData><row r="1">${cells}</row></sheetData>` }], { styles }), "a.xlsx", locale)).tabs[0];
    expect(tab.rows[0]).toEqual(["06/01/2024", "1/6/24", "06.01.2024 21:31", "1/6/2024 9:31 PM", "6-Jan-24", "6 Jan 2024", "Jan 2024", "Saturday"]);
    const text = rangeText(tab.rows, { r0: 1, r1: 1, c0: 1, c1: codes.length }, tab.copies);
    // A month in letters that a sheet reads back, a part of a date and a day name stay as shown.
    expect(text).toBe("2024-01-06\t2024-01-06\t2024-01-06 21:31\t2024-01-06 21:31\t2024-01-06\t6 Jan 2024\tJan 2024\tSaturday");
    const applied: ArtifactOp[][] = [];
    const e = { preventDefault() {}, clipboardData: { getData: (t: string) => (t === "text/plain" ? text : "") } } as any;
    pasteSheetClipboard(e, ctx(sheet({ A1: "x" }), { c0: 1, r0: 2, c1: 1, r1: 2 }, applied));
    const put = (a1: string) => (applied.flat() as any[]).find((o) => o.k === `c:Sheet1!${a1}`)?.put?.input;
    const inputs: Record<string, string> = {};
    for (let i = 0; i < 6; i++) inputs[`${String.fromCharCode(65 + i)}1`] = put(`${String.fromCharCode(65 + i)}2`);
    const live = sheet({ ...inputs, A2: "=MONTH(A1)*100+DAY(A1)", B2: "=MONTH(B1)*100+DAY(B1)", C2: "=MONTH(C1)*100+DAY(C1)", D2: "=HOUR(D1)*100+MINUTE(D1)", E2: "=MONTH(E1)*100+DAY(E1)", F2: "=MONTH(F1)*100+DAY(F1)" });
    expect(["A", "B", "C", "D", "E", "F"].map((c) => live.wb.value("Sheet1", c.charCodeAt(0) - 64, 2))).toEqual([106, 106, 106, 2131, 106, 106]);
    // TEXT writes what the code says, as before.
    const shown = sheet({ ...inputs, A2: '=TEXT(A1,"dd/mm/yyyy")', B2: '=TEXT(C1,"dd.mm.yyyy h:mm")' });
    expect([shown.wb.value("Sheet1", 1, 2), shown.wb.value("Sheet1", 2, 2)]).toEqual(["06/01/2024", "06.01.2024 21:31"]);
  });
});
