// Everything a document can put on the page by repeating a few bytes: each way an inline item, a cell, a row, a
// column or an image use gets into the model, at a count a small file can spell. Every one goes through one door
// (`Ctx.inline`, `Ctx.cell`), and a source that is not in the table below is the hole a hostile file will find.
// Run: bun test components/docPreview/__tests__/readItems.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DOC_PREVIEW_MAX_BLOCKS,
  DOC_PREVIEW_MAX_CELLS,
  DOC_PREVIEW_MAX_COLS,
  DOC_PREVIEW_MAX_IMAGE_USES,
  DOC_PREVIEW_MAX_PARA_ITEMS,
  DOC_PREVIEW_MAX_RUNS,
  DOC_PREVIEW_MAX_TAG_CHARS,
} from "../limits";
import type { Block, DocPreviewData, Inline } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, imageRel, p, picture, pngOf, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

setDefaultTimeout(120_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");

type Tally = { items: number; cells: number; rows: number; blocks: number; widest: number; longest: number };
/** What a read kept, over every block at any depth. */
function tally(blocks: Block[], t: Tally = { items: 0, cells: 0, rows: 0, blocks: 0, widest: 0, longest: 0 }): Tally {
  for (const b of blocks) {
    t.blocks++;
    if (b.k === "p") {
      t.items += b.runs.length;
      t.longest = Math.max(t.longest, b.runs.length);
    } else if (b.k === "table") {
      for (const row of b.rows) {
        t.rows++;
        t.cells += row.cells.length;
        t.widest = Math.max(t.widest, row.cells.reduce((n, c) => n + (c.span ?? 1), 0));
        for (const c of row.cells) tally(c.blocks, t);
      }
    } else if (b.k === "box") tally(b.blocks, t);
  }
  return t;
}

const N = 120_000;
const drawing = (inner: string) => `<w:r><w:drawing><wp:inline>${inner}</wp:inline></w:drawing></w:r>`;

/** One element that makes an inline item, inside a paragraph, at a count far past what a paragraph may keep. */
const ITEMS: Array<[string, () => string, DocxParts?]> = [
  ["w:object", () => p(`<w:r>${"<w:object/>".repeat(N)}</w:r>`)],
  ["m:oMath in a run", () => p(`<w:r>${"<m:oMath/>".repeat(N)}</w:r>`)],
  ["m:oMath in a paragraph", () => p("<m:oMath/>".repeat(N))],
  ["m:oMathPara in a paragraph", () => p("<m:oMathPara/>".repeat(N))],
  ["w:footnoteReference", () => p(`<w:r>${'<w:footnoteReference w:id="1"/>'.repeat(N)}</w:r>`)],
  ["w:endnoteReference", () => p(`<w:r>${'<w:endnoteReference w:id="1"/>'.repeat(N)}</w:r>`)],
  ["c:chart in a drawing", () => p(`<w:r><w:drawing>${"<c:chart/>".repeat(N)}</w:drawing></w:r>`)],
  ["dgm:relIds in a drawing", () => p(`<w:r><w:drawing>${"<dgm:relIds/>".repeat(N)}</w:drawing></w:r>`)],
  ["m:oMath in a drawing", () => p(`<w:r><w:drawing>${"<m:oMath/>".repeat(N)}</w:drawing></w:r>`)],
  ["a:blip with no image", () => p(`<w:r><w:drawing>${'<a:blip r:embed="nope"/>'.repeat(N)}</w:drawing></w:r>`)],
  ["a:blip of a linked image", () => p(`<w:r><w:drawing>${'<a:blip r:link="x"/>'.repeat(N)}</w:drawing></w:r>`)],
  ["v:imagedata", () => p(`<w:r><w:pict>${'<v:imagedata r:id="nope"/>'.repeat(N)}</w:pict></w:r>`)],
  ["w:txbxContent past its depth", () => p(`<w:r><w:drawing><w:txbxContent><w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:drawing>${"<w:txbxContent/>".repeat(N)}</w:drawing></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p></w:txbxContent></w:drawing></w:r>`)],
  ["w:ruby", () => p(`<w:r>${"<w:ruby><w:rubyBase><w:r><w:t>a</w:t></w:r></w:rubyBase><w:rt><w:r><w:t>b</w:t></w:r></w:rt></w:ruby>".repeat(N / 4)}</w:r>`)],
  ["runs that differ", () => p(`<w:r><w:rPr><w:b/></w:rPr><w:t>a</w:t></w:r><w:r><w:t>b</w:t></w:r>`.repeat(N / 2))],
  ["text that differs in a field", () => p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${"<w:r><w:rPr><w:i/></w:rPr><w:t>a</w:t></w:r><w:r><w:t>b</w:t></w:r>".repeat(N / 2)}`)],
  ["a:blip of an image (past the uses it may have)", () => p(`<w:r><w:drawing>${'<a:blip r:embed="rId9"/>'.repeat(N)}</w:drawing></w:r>`), { rels: imageRel("rId9", "media/a.png"), parts: { "word/media/a.png": { body: pngOf(2, 2), method: 0 } } }],
];

describe("every way an inline item gets into a paragraph", () => {
  for (const [name, body, extra] of ITEMS) {
    test(`${name}, ${N} times in a small file, keeps no more than a paragraph may and says it was cut`, async () => {
      const data = await read(body(), extra);
      const t = tally(data.blocks);
      expect(t.longest).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_ITEMS);
      expect(t.items).toBeLessThanOrEqual(DOC_PREVIEW_MAX_RUNS);
      expect(data.cut).toBe(true);
    });
  }

  test("a document of many paragraphs, each at the paragraph's cap, stops at the document's cap", async () => {
    const para = p(`<w:r>${"<w:object/>".repeat(DOC_PREVIEW_MAX_PARA_ITEMS)}</w:r>`);
    const data = await read(para.repeat(Math.ceil(DOC_PREVIEW_MAX_RUNS / DOC_PREVIEW_MAX_PARA_ITEMS) + 3));
    expect(tally(data.blocks).items).toBeLessThanOrEqual(DOC_PREVIEW_MAX_RUNS);
    expect(data.cut).toBe(true);
  });

  test("below the caps the same elements are all kept, and nothing is cut", async () => {
    const data = await read(p(`<w:r>${"<w:object/>".repeat(100)}</w:r>`));
    expect(tally(data.blocks).items).toBe(100);
    expect(data.cut).toBe(false);
  });

  test("text boxes without end are cut by the blocks a document may keep", async () => {
    const box = `<w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>x</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>`;
    const data = await read(p(box.repeat(DOC_PREVIEW_MAX_BLOCKS + 5_000)));
    expect(tally(data.blocks).blocks).toBeLessThanOrEqual(DOC_PREVIEW_MAX_BLOCKS);
    expect(data.cut).toBe(true);
  });
});

describe("every way a cell or a row gets into a table", () => {
  const cellRow = (cells: string) => tbl(tr(cells));
  const ROWS: Array<[string, () => string, (t: Tally) => number, number]> = [
    ["cells of one row", () => cellRow(tc(p(r("x"))).repeat(N)), (t) => t.widest, DOC_PREVIEW_MAX_COLS],
    ["w:gridBefore repeated in one row", () => tbl(`<w:tr><w:trPr>${'<w:gridBefore w:val="1"/>'.repeat(N)}</w:trPr></w:tr>`), (t) => t.widest, DOC_PREVIEW_MAX_COLS],
    ["cells that span the widest they may", () => cellRow(tc(p(r("x")), '<w:gridSpan w:val="64"/>').repeat(N)), (t) => t.widest, DOC_PREVIEW_MAX_COLS],
    ["a continued vertical merge in one row", () => cellRow(tc(p(), "<w:vMerge/>").repeat(N)), (t) => t.widest, DOC_PREVIEW_MAX_COLS],
    ["rows with nothing in them", () => tbl("<w:tr/>".repeat(DOC_PREVIEW_MAX_CELLS + 5_000)), (t) => t.rows, DOC_PREVIEW_MAX_CELLS],
    ["rows of a few cells", () => tbl(tr(tc(p(r("x"))).repeat(3)).repeat(DOC_PREVIEW_MAX_CELLS)), (t) => t.cells, DOC_PREVIEW_MAX_CELLS],
  ];
  for (const [name, body, measure, cap] of ROWS) {
    test(`${name}: kept within the cap and cut`, async () => {
      const data = await read(body());
      expect(measure(tally(data.blocks))).toBeLessThanOrEqual(cap);
      expect(data.cut).toBe(true);
    });
  }

  test("a cell that continues a merge from above costs a cell, though it draws none", async () => {
    const data = await read(tbl(tr(tc(p(), "<w:vMerge/>")).repeat(DOC_PREVIEW_MAX_CELLS)));
    expect(tally(data.blocks).rows).toBeLessThanOrEqual(DOC_PREVIEW_MAX_CELLS / 2 + 1);
    expect(data.cut).toBe(true);
  });

  test("29,000 cells that each span 64 columns, the file that once hung the tab, read at once", async () => {
    const t0 = performance.now();
    const data = await read(cellRow(tc(p(r("x")), '<w:gridSpan w:val="64"/>').repeat(29_000)));
    expect(performance.now() - t0).toBeLessThan(20_000);
    const t = tally(data.blocks);
    expect(t.widest).toBe(DOC_PREVIEW_MAX_COLS);
    expect(t.cells).toBeLessThanOrEqual(Math.ceil(DOC_PREVIEW_MAX_COLS / 64));
    expect(data.cut).toBe(true);
  });

  test("a cell that would pass the last column is cut short there, never dropped whole", async () => {
    const data = await read(cellRow(tc(p(r("a")), '<w:gridSpan w:val="64"/>').repeat(15) + tc(p(r("b")), '<w:gridSpan w:val="64"/>')));
    expect(tally(data.blocks).widest).toBe(DOC_PREVIEW_MAX_COLS);
    expect(JSON.stringify(data)).toContain('"b"');
  });

  test("a row of the columns a table may have is a table, not cut", async () => {
    const data = await read(cellRow(tc(p(r("x"))).repeat(DOC_PREVIEW_MAX_COLS)));
    expect(tally(data.blocks).widest).toBe(DOC_PREVIEW_MAX_COLS);
    expect(data.cut).toBe(false);
  });
});

describe("places an image is drawn", () => {
  const png = { rels: imageRel("rId9", "media/a.png"), parts: { "word/media/a.png": { body: pngOf(2, 2), method: 0 as const } } };

  test("the places one picture is drawn are capped, and the rest are placeholders", async () => {
    const uses = DOC_PREVIEW_MAX_IMAGE_USES + 500;
    const data = await read(Array.from({ length: uses }, () => p(picture("rId9"))).join(""), png);
    const items = data.blocks.flatMap((b) => (b.k === "p" ? b.runs : []));
    expect(items.filter((i: Inline) => i.k === "img").length).toBe(DOC_PREVIEW_MAX_IMAGE_USES);
    expect(items.filter((i: Inline) => i.k === "ph" && i.what === "image").length).toBe(500);
    expect(data.images.length).toBe(1);
  });

  test("below the cap every use is a picture", async () => {
    const data = await read(Array.from({ length: 50 }, () => p(picture("rId9"))).join(""), png);
    expect(data.blocks.flatMap((b) => (b.k === "p" ? b.runs : [])).every((i) => i.k === "img")).toBe(true);
  });
});

describe("source of the doors", () => {
  const src = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  test("nothing but Ctx.inline and Ctx.cell pushes to the runs of a paragraph or the cells of a row", () => {
    for (const file of ["body.ts", "drawing.ts", "inline.ts", "numbering.ts"]) {
      const text = src(file);
      expect(text).not.toMatch(/\.runs\.push\(/);
      expect(text).not.toMatch(/\.cells\.push\(/);
      expect(text).not.toMatch(/\binto\.(base|rt)\.push\(/);
    }
    expect(src("context.ts").match(/\.runs\.push\(|\.cells\.push\(|into\.push\(|row\.cells\.push\(/g)?.length).toBe(2);
  });
});

describe("a tag that is longer than any tag", () => {
  test("a tag past the length limit, even a closed one, is damage, not a tag", async () => {
    const tag = `<w:t w:x="${"a".repeat(DOC_PREVIEW_MAX_TAG_CHARS + 100)}">z</w:t>`;
    await expect(read(p(`<w:r>${tag}</w:r>`))).rejects.toThrow();
  });
  test("a tag just inside it reads", async () => {
    const tag = `<w:t w:x="${"a".repeat(DOC_PREVIEW_MAX_TAG_CHARS - 100)}">z</w:t>`;
    const data = await read(p(`<w:r>${tag}</w:r>`));
    expect(JSON.stringify(data)).toContain('"z"');
  });
});
