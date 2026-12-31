// Documents written the way Word, Google Docs and LibreOffice write them (built in code: docxApps.ts), each read whole: what a
// person sees of the file is there, in order, in the look the file gave it. A reader that passes every hand-made case and
// fails one of these has learned the tests, not the format.
// Run: bun test components/docPreview/__tests__/docxApps.test.ts
import { describe, expect, test } from "bun:test";
import type { Block, DocPreviewData, Inline, Para } from "../model";
import { parseDocPreview } from "../parse";
import { googleDocx, libreOfficeDocx, wordDocx } from "./docxApps";

const text = (para: Para) => para.runs.map((i) => (i.k === "t" ? i.text : i.k === "fn" ? `[${i.n}]` : `<${i.k}>`)).join("");
const shape = (blocks: Block[]): string[] =>
  blocks.flatMap((b) => {
    if (b.k === "p") return [`${b.h ? `h${b.h} ` : ""}${b.list ? `${b.list.label} ` : ""}${text(b)}`];
    if (b.k === "table") return [`table ${b.rows.map((row) => row.cells.map((c) => shape(c.blocks).join("/")).join("|")).join(" // ")}`];
    if (b.k === "box") return [`box ${shape(b.blocks).join("/")}`];
    return [`{${b.k}}`];
  });
const runs = (data: DocPreviewData): Inline[] => data.blocks.flatMap((b) => (b.k === "p" ? b.runs : []));

describe("a document Word wrote", async () => {
  const data = await parseDocPreview(wordDocx(), "report.docx");

  test("every block is there in order: title, heading, text with its note, the contents, the list, the table, the picture and the page break", () => {
    expect(shape(data.blocks)).toEqual([
      "h1 Quarterly report",
      "h1 Summary",
      "Revenue grew twelve percent, see the dashboard.[1]",
      "Summary\t1",
      "\u2022 First point",
      "\u25e6 Detail",
      "\u2022 Second point",
      "table Region|Sales // North|1,200",
      "<img>",
      "{pb}",
      "Appendix",
    ]);
  });

  test("the looks the file gave survive: bold word, link, header row, right-aligned cell, justified paragraph, the picture's size and alt", () => {
    const bold = runs(data).find((i) => i.k === "t" && i.text === "twelve");
    expect(bold).toMatchObject({ b: true });
    const link = runs(data).find((i) => i.k === "t" && i.text === "the dashboard");
    expect(link).toMatchObject({ href: "https://example.com/dashboard", u: true });
    const table = data.blocks.find((b) => b.k === "table") as Extract<Block, { k: "table" }>;
    expect(table.rows[0].head).toBe(true);
    expect((table.rows[1].cells[1].blocks[0] as Para).align).toBe("end");
    expect(data.blocks[2]).toMatchObject({ align: "justify" });
    expect(runs(data).find((i) => i.k === "img")).toMatchObject({ alt: "Sales chart", w: 200, h: 100 });
    expect(data.images).toHaveLength(1);
  });

  test("the note is numbered and has its text, and the separators Word writes are not notes", () => {
    expect(data.notes.map((n) => [n.n, shape(n.blocks)])).toEqual([[1, [" Figures are unaudited."]]]);
  });

  test("nothing of the markup shows: no instruction text, no revision ids, and the whole document is read", () => {
    const flat = JSON.stringify(data.blocks);
    expect(flat).not.toContain("TOC");
    expect(flat).not.toContain("PAGEREF");
    expect(flat).not.toContain("00A1B2C3");
    expect(data.cut).toBe(false);
  });
});

describe("a document Google Docs wrote", async () => {
  const data = await parseDocPreview(googleDocx(), "trip.docx");

  test("every block is there in order, the bullets with their marks, the second list numbered from 1, the break between", () => {
    expect(shape(data.blocks)).toEqual([
      "h1 Trip plan",
      "Leave early on Friday\nBring the tickets",
      "\u25cf Passport",
      "\u25cb Check the expiry",
      "\u25cf Charger",
      "1. Pack",
      "2. Go",
      "table Itinerary // Day 1|Train|08:00 // Hotel|14:00",
      "{pb}",
      "h2 Day two",
    ]);
  });

  test("the looks the file gave survive: red bold, italic highlight, the link, a spanning shaded cell, a merged cell", () => {
    expect(runs(data).find((i) => i.k === "t" && i.text === "early")).toMatchObject({ b: true });
    expect(runs(data).find((i) => i.k === "t" && i.text === "early")).toHaveProperty("c");
    expect(runs(data).find((i) => i.k === "t" && i.text === "Friday")).toMatchObject({ i: true });
    expect(runs(data).find((i) => i.k === "t" && i.text === "Friday")).toHaveProperty("f");
    expect(runs(data).find((i) => i.k === "t" && i.text === "tickets")).toMatchObject({ href: "https://example.com/tickets" });
    const table = data.blocks.find((b) => b.k === "table") as Extract<Block, { k: "table" }>;
    expect(table.rows[0].cells[0]).toMatchObject({ span: 3 });
    expect(table.rows[0].cells[0]).toHaveProperty("fill");
    expect(table.rows[1].cells[0]).toMatchObject({ rowSpan: 2 });
    expect(table.rows[2].cells.length).toBe(2);
  });

  test("a hanging indent beside a list mark is the list's, not a paragraph indent", () => {
    for (const b of data.blocks) if (b.k === "p" && b.list) expect(b.ind).toBeUndefined();
    expect(data.cut).toBe(false);
  });
});

describe("a document LibreOffice wrote", async () => {
  const data = await parseDocPreview(libreOfficeDocx(), "notes.docx");

  test("every block is there in order, a numbered heading shows its number, and a text box is read once, from its first branch", () => {
    expect(shape(data.blocks)).toEqual(["h1 1. Chapter", "Body with a strong word and a field page 1.", "box Boxed note", "table Left|Right", "Indented quote"]);
    expect(JSON.stringify(data).match(/Boxed note/g)?.length).toBe(1);
  });

  test("the looks the file gave survive: the strong word, the indent", () => {
    expect(runs(data).find((i) => i.k === "t" && i.text === "strong")).toMatchObject({ b: true });
    const quote = data.blocks.find((b) => b.k === "p" && text(b) === "Indented quote") as Para;
    expect(quote.ind).toEqual({ l: 38 });
    expect(data.cut).toBe(false);
  });
});
