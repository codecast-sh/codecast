// Every cap the reader has says so when it takes something from a document: a cap that drops without a word is a document that
// reads wrongly. One test for each place a cap bites, each with its twin just inside the cap.
// Run: bun test components/docPreview/__tests__/readCaps.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { PREVIEW_MAX_IMAGE_PIXELS, PREVIEW_MAX_RELS } from "../../filePreview/limits";
import {
  DOC_PREVIEW_MAX_COLS,
  DOC_PREVIEW_MAX_FIELD_DEPTH,
  DOC_PREVIEW_MAX_IMAGES_TOTAL_PIXELS,
  DOC_PREVIEW_MAX_NOTES,
  DOC_PREVIEW_MAX_NUMBERINGS,
  DOC_PREVIEW_MAX_ROWSPAN,
  DOC_PREVIEW_MAX_STYLES,
} from "../limits";
import type { Block, DocPreviewData, Para, Row } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, imageRel, linkRel, p, picture, pngOf, pp, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

setDefaultTimeout(120_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
type Table = Extract<Block, { k: "table" }>;

/** The column each cell of each row starts in, the way a browser lays a table out: a cell skips what a cell above it still covers. */
function grid(rows: Row[]): { starts: number[][]; width: number } {
  const covered: number[] = [];
  const starts: number[][] = [];
  let width = 0;
  rows.forEach((row) => {
    const at: number[] = [];
    let col = 0;
    for (const cell of row.cells) {
      while ((covered[col] ?? 0) > 0) col++;
      at.push(col);
      const span = cell.span ?? 1;
      for (let i = 0; i < span; i++) covered[col + i] = cell.rowSpan ?? 1;
      col += span;
    }
    width = Math.max(width, ...covered.map((c, i) => (c ? i + 1 : 0)), col);
    starts.push(at);
    for (let i = 0; i < covered.length; i++) if (covered[i] > 0) covered[i]--;
  });
  return { starts, width };
}

describe("note marks past the cap", () => {
  const marks = (n: number) => p(...Array.from({ length: n }, (_, i) => `<w:r><w:footnoteReference w:id="${i + 2}"/></w:r>`));

  test("a document with more notes than are kept says it was cut", async () => {
    const data = await read(marks(DOC_PREVIEW_MAX_NOTES + 1));
    expect(data.cut).toBe(true);
    expect(data.notes).toHaveLength(DOC_PREVIEW_MAX_NOTES);
  });

  test("one with exactly the cap says nothing", async () => {
    const data = await read(marks(DOC_PREVIEW_MAX_NOTES));
    expect(data.cut).toBe(false);
  });
});

describe("a cell merged over more rows than are kept", () => {
  const column = (rows: number) =>
    tbl(...Array.from({ length: rows }, (_, i) => tr(tc(p(r(`m${i}`)), i === 0 ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>"), tc(p(r(`row ${i}`))))));

  test("starts a new cell at the cap, so the rows after it keep their columns, and says it cut", async () => {
    const data = await read(column(DOC_PREVIEW_MAX_ROWSPAN + 5));
    expect(data.cut).toBe(true);
    const { rows } = data.blocks[0] as Table;
    const { starts } = grid(rows);
    // Every row's own text is in the second column, whatever the merge did.
    const second = rows.map((row, i) => starts[i][row.cells.length - 1]);
    expect(new Set(second)).toEqual(new Set([1]));
    expect(rows.reduce((n, row) => n + row.cells.length, 0)).toBeGreaterThanOrEqual(rows.length);
    expect(rows[0].cells[0].rowSpan).toBe(DOC_PREVIEW_MAX_ROWSPAN);
    // The cell that takes the merge over at the cap is the one the rows after it go on lengthening.
    expect(rows[DOC_PREVIEW_MAX_ROWSPAN].cells[0].rowSpan).toBe(5);
  });

  test("a merge that stays within the cap is one cell and says nothing", async () => {
    const data = await read(column(DOC_PREVIEW_MAX_ROWSPAN));
    expect(data.cut).toBe(false);
    const { rows } = data.blocks[0] as Table;
    expect(rows[0].cells[0].rowSpan).toBe(DOC_PREVIEW_MAX_ROWSPAN);
    expect(grid(rows).width).toBe(2);
  });
});

describe("the width of a table", () => {
  const wide = DOC_PREVIEW_MAX_COLS;

  test("merged cells that go on with a narrower span cannot make a table wider than the cap", async () => {
    // A cell that spans the whole width and goes on down, and under it cells that say they continue it with other spans.
    const rows = [
      tr(tc(p(r("top")), `<w:gridSpan w:val="${wide}"/><w:vMerge w:val="restart"/>`)),
      ...Array.from({ length: 400 }, (_, i) => tr(tc(p(r(`a${i}`)), "<w:vMerge/>"), tc(p(r(`b${i}`)), `<w:gridSpan w:val="${wide - 1}"/>`))),
    ];
    const data = await read(tbl(...rows));
    const { rows: model } = data.blocks[0] as Table;
    expect(grid(model).width).toBeLessThanOrEqual(wide);
  });

  test("a continuation of the same span is still one cell", async () => {
    const data = await read(tbl(tr(tc(p(r("top")), '<w:gridSpan w:val="3"/><w:vMerge w:val="restart"/>')), tr(tc(p(), '<w:gridSpan w:val="3"/><w:vMerge/>')), tr(tc(p(r("x"))), tc(p(r("y"))), tc(p(r("z"))))));
    const { rows } = data.blocks[0] as Table;
    expect(rows.map((row) => row.cells.length)).toEqual([1, 0, 3]);
    expect(rows[0].cells[0]).toMatchObject({ span: 3, rowSpan: 2 });
  });

  test("a continuation that does not fit the cell above is a cell of its own, and the cell above is not lengthened", async () => {
    const data = await read(tbl(tr(tc(p(r("top")), '<w:gridSpan w:val="3"/><w:vMerge w:val="restart"/>')), tr(tc(p(r("narrow")), "<w:vMerge/>"))));
    const { rows } = data.blocks[0] as Table;
    expect(rows[0].cells[0].rowSpan).toBeUndefined();
    expect(rows[1].cells.map((c) => c.blocks.length)).toEqual([1]);
  });
});

describe("nesting the reader does not follow", () => {
  test("links nested past the limit say the rest was cut", async () => {
    const depth = 60;
    const body = `<w:p>${"<w:hyperlink>".repeat(depth)}${r("deep")}${"</w:hyperlink>".repeat(depth)}</w:p>`;
    const data = await read(body);
    expect(data.cut).toBe(true);
  });

  test("links nested to a modest depth are read and say nothing", async () => {
    const depth = 20;
    const data = await read(`<w:p>${"<w:hyperlink>".repeat(depth)}${r("deep")}${"</w:hyperlink>".repeat(depth)}</w:p>`);
    expect(data.cut).toBe(false);
    expect(JSON.stringify(data.blocks)).toContain("deep");
  });

  test("fields nested past the limit say the rest was cut", async () => {
    const fields = (n: number) =>
      `<w:p>${Array.from({ length: n }, () => '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>X</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>').join("")}${r("result")}${'<w:r><w:fldChar w:fldCharType="end"/></w:r>'.repeat(n)}</w:p>`;
    expect((await read(fields(DOC_PREVIEW_MAX_FIELD_DEPTH + 1))).cut).toBe(true);
    const inside = await read(fields(DOC_PREVIEW_MAX_FIELD_DEPTH));
    expect(inside.cut).toBe(false);
    expect(JSON.stringify(inside.blocks)).toContain("result");
  });
});

describe("what the small parts hold past their caps", () => {
  test("a link whose relationship is past the cap says the document was cut; one that is not used does not", async () => {
    const rels = Array.from({ length: PREVIEW_MAX_RELS + 5 }, (_, i) => linkRel(`rIdL${i}`, `https://example.com/${i}`)).join("");
    const link = (id: string) => p(`<w:hyperlink r:id="${id}">${r("go")}</w:hyperlink>`);
    expect((await read(link(`rIdL${PREVIEW_MAX_RELS + 2}`), { rels })).cut).toBe(true);
    expect((await read(link("rIdL1"), { rels })).cut).toBe(false);
  });

  test("a picture whose relationship is past the cap says the document was cut", async () => {
    const rels = Array.from({ length: PREVIEW_MAX_RELS + 5 }, (_, i) => linkRel(`rIdL${i}`, `https://example.com/${i}`)).join("");
    expect((await read(p(picture("rIdMissing")), { rels })).cut).toBe(true);
    expect((await read(p(picture("rIdMissing")))).cut).toBe(false);
  });

  test("a numbered paragraph whose list is past the cap says the document was cut", async () => {
    const defs = (n: number) => Array.from({ length: n }, (_, i) => `<w:abstractNum w:abstractNumId="${i}"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="${i + 1}"><w:abstractNumId w:val="${i}"/></w:num>`).join("");
    const item = (id: number) => pp(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr>`, r("x"));
    const numbering = defs(DOC_PREVIEW_MAX_NUMBERINGS + 5);
    expect((await read(item(DOC_PREVIEW_MAX_NUMBERINGS + 3), { numbering })).cut).toBe(true);
    expect((await read(item(3), { numbering })).cut).toBe(false);
    // A list the file never defined is plain text, as ever.
    expect((await read(item(9), { numbering: defs(2) })).cut).toBe(false);
  });

  test("a paragraph whose style is past the cap says the document was cut", async () => {
    const styles = Array.from({ length: DOC_PREVIEW_MAX_STYLES + 5 }, (_, i) => `<w:style w:type="paragraph" w:styleId="S${i}"><w:name w:val="S${i}"/></w:style>`).join("");
    const use = (id: string) => pp(`<w:pStyle w:val="${id}"/>`, r("x"));
    expect((await read(use(`S${DOC_PREVIEW_MAX_STYLES + 2}`), { styles })).cut).toBe(true);
    expect((await read(use("S4"), { styles })).cut).toBe(false);
  });
});

describe("content controls nested past the limit", () => {
  test("say the rest was cut", async () => {
    const nested = (n: number) => `<w:p>${"<w:sdt><w:sdtContent>".repeat(n)}${r("deep")}${"</w:sdtContent></w:sdt>".repeat(n)}</w:p>`;
    expect((await read(nested(60))).cut).toBe(true);
    const inside = await read(nested(20));
    expect(inside.cut).toBe(false);
    expect(JSON.stringify(inside.blocks)).toContain("deep");
  });
});

describe("the pictures a document may hold in all", () => {
  const huge = (n: number) => {
    const parts: Record<string, { body: Uint8Array; method: 0 }> = {};
    let rels = "";
    for (let i = 0; i < n; i++) {
      parts[`word/media/i${i}.png`] = { body: pngOf(7000, 7000), method: 0 };
      rels += imageRel(`rId${100 + i}`, `media/i${i}.png`);
    }
    return { rels, parts };
  };
  const pics = (n: number) => p(...Array.from({ length: n }, (_, i) => picture(`rId${100 + i}`, `pic ${i}`, 95250, 95250)));
  const fits = Math.floor(DOC_PREVIEW_MAX_IMAGES_TOTAL_PIXELS / (7000 * 7000));

  test("images past the total are placeholders, the first ones stay, and the page says so", async () => {
    expect(7000 * 7000).toBeLessThan(PREVIEW_MAX_IMAGE_PIXELS);
    const data = await read(pics(fits + 4), huge(fits + 4));
    expect(data.images).toHaveLength(fits);
    const kinds = (data.blocks[0] as Para).runs.map((i) => (i.k === "ph" ? i.what : i.k));
    expect(kinds).toEqual([...Array(fits).fill("img"), ...Array(4).fill("tooLarge")]);
    expect(data.left).toContain("images");
  });

  test("images within the total say nothing, and a picture used twice is counted once", async () => {
    const within = await read(pics(fits), huge(fits));
    expect(within.images).toHaveLength(fits);
    expect(within.left).toEqual([]);
    const again = await read(p(...Array.from({ length: fits * 3 }, (_, i) => picture(`rId${100 + (i % fits)}`, "", 95250, 95250))), huge(fits));
    expect(again.images).toHaveLength(fits);
    expect(again.left).toEqual([]);
  });
});
