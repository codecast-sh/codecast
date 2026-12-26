// The answers a form holds (a ticked box, a chosen entry, a typed value) and a cell a tracked change deleted. A document read without
// them reads wrongly with no sign of it.
// Run: bun test components/docPreview/__tests__/readForms.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Block, DocPreviewData } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, p, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

setDefaultTimeout(60_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const lines = (blocks: Block[]): string[] =>
  blocks.flatMap((b) => {
    if (b.k === "p") return [b.runs.map((i) => (i.k === "t" ? i.text : `<${i.k}>`)).join("")];
    if (b.k === "table") return b.rows.map((row) => row.cells.map((c) => lines(c.blocks).join("/")).join("|"));
    if (b.k === "box") return lines(b.blocks);
    return [];
  });

/** A legacy form field: begin (with its data), the instruction, and an end, with a result when there is one. */
const field = (instr: string, ffData: string, result = "") =>
  `<w:r><w:fldChar w:fldCharType="begin">${ffData}</w:fldChar></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>${result ? `<w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}` : ""}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
const check = (inner: string) => `<w:ffData><w:name w:val="Check1"/><w:enabled/><w:calcOnExit w:val="0"/><w:checkBox><w:sizeAuto/>${inner}</w:checkBox></w:ffData>`;
const drop = (inner: string) => `<w:ffData><w:name w:val="Drop1"/><w:enabled/><w:ddList>${inner}</w:ddList></w:ffData>`;
const entries = ["Basic", "Silver", "Gold"].map((v) => `<w:listEntry w:val="${v}"/>`).join("");

describe("a legacy check box", () => {
  const ticked = async (inner: string) => lines((await read(p(r("I consent: "), field("FORMCHECKBOX", check(inner)), r(" yes")))).blocks)[0];

  test("a checked box is ticked and an unchecked one is empty", async () => {
    expect(await ticked('<w:default w:val="0"/><w:checked/>')).toBe("I consent: \u2612 yes");
    expect(await ticked('<w:default w:val="0"/>')).toBe("I consent: \u2610 yes");
  });

  test("the answer is `checked` when the file has it, and the default only when it has not", async () => {
    expect(await ticked('<w:default w:val="1"/>')).toBe("I consent: \u2612 yes");
    expect(await ticked('<w:default w:val="1"/><w:checked w:val="0"/>')).toBe("I consent: \u2610 yes");
    expect(await ticked('<w:default w:val="0"/><w:checked w:val="1"/>')).toBe("I consent: \u2612 yes");
    expect(await ticked('<w:default w:val="0"/><w:checked w:val="true"/>')).toBe("I consent: \u2612 yes");
    expect(await ticked("")).toBe("I consent: \u2610 yes");
  });

  test("the field's instruction is never shown, and a box in a table cell is read", async () => {
    const data = await read(tbl(tr(tc(p(field("FORMCHECKBOX", check("<w:checked/>")))), tc(p(field("FORMCHECKBOX", check("<w:default w:val=\"0\"/>")))))));
    expect(lines(data.blocks)).toEqual(["\u2612|\u2610"]);
  });
});

describe("a legacy drop-down", () => {
  const picked = async (inner: string) => lines((await read(p(r("Plan: "), field("FORMDROPDOWN", drop(inner))))).blocks)[0];

  test("shows the entry the file chose", async () => {
    expect(await picked(`<w:result w:val="2"/>${entries}`)).toBe("Plan: Gold");
    expect(await picked(`<w:default w:val="1"/><w:result w:val="0"/>${entries}`)).toBe("Plan: Basic");
  });

  test("with no choice made it shows the default, and the first entry when there is none", async () => {
    expect(await picked(`<w:default w:val="1"/>${entries}`)).toBe("Plan: Silver");
    expect(await picked(entries)).toBe("Plan: Basic");
  });

  test("a choice that points at no entry shows nothing, and nothing is made up", async () => {
    expect(await picked(`<w:result w:val="9"/>${entries}`)).toBe("Plan: ");
    expect(await picked("")).toBe("Plan: ");
  });

  test("a list of more entries than are kept shows nothing for an answer past them", async () => {
    const many = Array.from({ length: 100 }, (_, i) => `<w:listEntry w:val="E${i}"/>`).join("");
    expect(await picked(`<w:result w:val="5"/>${many}`)).toBe("Plan: E5");
    expect(await picked(`<w:result w:val="80"/>${many}`)).toBe("Plan: ");
  });

  test("an entry's text is text: it is bounded like any other", async () => {
    const long = "x".repeat(2_000);
    const got = await picked(`<w:result w:val="0"/><w:listEntry w:val="${long}"/>`);
    expect(got.length).toBeLessThanOrEqual("Plan: ".length + 500);
  });
});

describe("a legacy text field", () => {
  const typed = (result: string, data = "") => read(p(r("Name: "), field("FORMTEXT", `<w:ffData><w:textInput>${data}</w:textInput></w:ffData>`, result)));

  test("shows what was typed, and not its instruction", async () => {
    expect(lines((await typed(r("Jane Doe"))).blocks)).toEqual(["Name: Jane Doe"]);
  });

  test("an empty field is empty: its default is only what a reset would write", async () => {
    expect(lines((await typed("", '<w:default w:val="Enter name"/>')).blocks)).toEqual(["Name: "]);
  });
});

describe("a content control", () => {
  const checkbox = (state: string, content: string) =>
    `<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="${state}"/><w14:checkedState w14:val="2612" w14:font="MS Gothic"/><w14:uncheckedState w14:val="2610" w14:font="MS Gothic"/></w14:checkbox></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;
  const asked = async (control: string) => lines((await read(p(r("Agreed: "), control))).blocks)[0];

  test("a ticked and an empty check box read as the glyph Word saved", async () => {
    expect(await asked(checkbox("1", r("\u2612")))).toBe("Agreed: \u2612");
    expect(await asked(checkbox("0", r("\u2610")))).toBe("Agreed: \u2610");
    expect(await asked(checkbox("1", '<w:r><w:sym w:font="MS Gothic" w:char="2612"/></w:r>'))).toBe("Agreed: \u2612");
  });

  test("a check box whose content is empty shows its state", async () => {
    expect(await asked(checkbox("1", ""))).toBe("Agreed: \u2612");
    expect(await asked(checkbox("0", "<w:r/>"))).toBe("Agreed: \u2610");
  });

  test("a check box shows its state in a block level control as well", async () => {
    const data = await read(`<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/></w14:checkbox></w:sdtPr><w:sdtContent>${p(r("\u2612 Terms accepted"))}</w:sdtContent></w:sdt>`);
    expect(lines(data.blocks)).toEqual(["\u2612 Terms accepted"]);
  });

  const dropdown = (inner: string, content: string, list = "dropDownList") =>
    `<w:sdt><w:sdtPr><w:${list} w:lastValue="gold">${inner}</w:${list}></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;
  const items = '<w:listItem w:displayText="Basic" w:value="basic"/><w:listItem w:displayText="Gold" w:value="gold"/>';

  test("a drop-down and a combo box show the entry in their content", async () => {
    expect(await asked(dropdown(items, r("Gold")))).toBe("Agreed: Gold");
    expect(await asked(dropdown(items, r("Gold"), "comboBox"))).toBe("Agreed: Gold");
  });

  test("a drop-down whose content is empty shows the entry its last value names", async () => {
    expect(await asked(dropdown(items, ""))).toBe("Agreed: Gold");
    expect(await asked(dropdown(items, "<w:r/>"))).toBe("Agreed: Gold");
    // Nothing is made up for a value that names no entry.
    expect(await asked(dropdown('<w:listItem w:displayText="Basic" w:value="basic"/>', ""))).toBe("Agreed: ");
  });

  test("a control with its own glyphs shows the one its state names, in a combo box too", async () => {
    const glyphs = (state: string) => `<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="${state}"/><w14:checkedState w14:val="2714" w14:font="Segoe UI Symbol"/><w14:uncheckedState w14:val="2716" w14:font="Segoe UI Symbol"/></w14:checkbox></w:sdtPr><w:sdtContent/></w:sdt>`;
    expect(await asked(glyphs("1"))).toBe("Agreed: \u2714");
    expect(await asked(glyphs("0"))).toBe("Agreed: \u2716");
    expect(await asked(dropdown(items, "", "comboBox"))).toBe("Agreed: Gold");
  });

  test("a control that shows its placeholder shows it, as Word does", async () => {
    const control = `<w:sdt><w:sdtPr><w:showingPlcHdr/><w:dropDownList>${items}</w:dropDownList></w:sdtPr><w:sdtContent>${r("Choose an item.")}</w:sdtContent></w:sdt>`;
    expect(await asked(control)).toBe("Agreed: Choose an item.");
  });
});

describe("rows inside a custom XML element", () => {
  test("are read in a table and in a row, as they are in a form", async () => {
    const row = (t: string) => tr(tc(p(r(t))));
    const inTable = await read(`<w:tbl><w:tblPr/><w:tblGrid/><w:customXml w:element="rows">${row("one")}${row("two")}</w:customXml></w:tbl>`);
    expect(lines(inTable.blocks)).toEqual(["one", "two"]);
    expect(inTable.left).toEqual([]);
    const inRow = await read(`<w:tbl><w:tblPr/><w:tblGrid/><w:tr><w:customXml w:element="cells">${tc(p(r("a")))}${tc(p(r("b")))}</w:customXml></w:tr></w:tbl>`);
    expect(lines(inRow.blocks)).toEqual(["a|b"]);
    expect(inRow.left).toEqual([]);
  });
});

describe("a cell a tracked change deleted", () => {
  const dead = '<w:cellDel w:id="1" w:author="A" w:date="2025-01-01T00:00:00Z"/>';

  test("is not shown, like a cell in a deleted row", async () => {
    const data = await read(tbl(tr(tc(p(r("kept"))), tc(p(r("removed text")), dead), tc(p(r("also kept"))))));
    expect(lines(data.blocks)).toEqual(["kept|also kept"]);
    expect(JSON.stringify(data)).not.toContain("removed text");
  });

  test("a cell that was inserted is shown, and a merge a deleted cell began is gone with it", async () => {
    const inserted = '<w:cellIns w:id="2" w:author="A" w:date="2025-01-01T00:00:00Z"/>';
    expect(lines((await read(tbl(tr(tc(p(r("new"), ), inserted))))).blocks)).toEqual(["new"]);
    const merged = tbl(tr(tc(p(r("top")), '<w:vMerge w:val="restart"/><w:cellDel w:id="3"/>'), tc(p(r("x")))), tr(tc(p(r("under")), "<w:vMerge/>"), tc(p(r("y")))));
    const data = await read(merged);
    expect(JSON.stringify(data)).not.toContain("top");
    const table = data.blocks[0] as Extract<Block, { k: "table" }>;
    expect(table.rows.map((row) => row.cells.length)).toEqual([1, 2]);
  });

  test("the fields a deleted cell opens and closes still count, so the text after it is not hidden", async () => {
    const open = '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>MERGEFIELD x</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p>';
    const close = '<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
    const data = await read(tbl(tr(tc(open), tc(close, dead), tc(p(r("after"))))) + p(r("outside")));
    expect(lines(data.blocks).join(" ")).toContain("after");
    expect(lines(data.blocks).join(" ")).toContain("outside");
  });
});
