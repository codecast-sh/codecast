// Everything a document can put on the page by repeating a few bytes: each way an inline item, a cell, a row, a
// column or an image use gets into the model, at a count a small file can spell. Every one goes through one door
// (`Ctx.inline`, `Ctx.cell`), and a source that is not in the table below is the hole a hostile file will find.
// Run: bun test components/docPreview/__tests__/readItems.test.ts
import { PREVIEW_MAX_TAG_CHARS } from "../../filePreview/limits";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DOC_PREVIEW_MAX_BLOCKS,
  DOC_PREVIEW_MAX_CELLS,
  DOC_PREVIEW_MAX_CHARS,
  DOC_PREVIEW_MAX_COLS,
  DOC_PREVIEW_MAX_IMAGE_USES,
  DOC_PREVIEW_MAX_PARA_CHARS,
  DOC_PREVIEW_MAX_PARA_ITEMS,
  DOC_PREVIEW_MAX_PARA_LINES,
  DOC_PREVIEW_MAX_PARA_TICKS,
  DOC_PREVIEW_MAX_RUNS,
} from "../limits";
import type { Block, DocPreviewData, Inline } from "../model";
import { ticksOf, weightOf } from "../layout";
import { parseDocPreview } from "../parse";
import { docxOf, imageRel, linkRel, p, picture, pngOf, pp, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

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

/** What a read kept of text: the most characters and line breaks any paragraph holds, and the characters of the whole. */
function textTally(blocks: Block[], t = { chars: 0, widest: 0, lines: 0, longest: 0 }) {
  for (const b of blocks) {
    if (b.k === "p") {
      let chars = 0;
      let lines = 0;
      for (const i of b.runs) {
        if (i.k === "t") {
          chars += i.text.length;
          lines += i.text.split("\n").length - 1;
        }
      }
      t.chars += chars;
      t.widest = Math.max(t.widest, chars);
      t.longest = Math.max(t.longest, lines);
      t.lines += lines;
    } else if (b.k === "table") for (const row of b.rows) for (const c of row.cells) textTally(c.blocks, t);
    else if (b.k === "box") textTally(b.blocks, t);
  }
  return t;
}

describe("every way characters get into a paragraph", () => {
  const run = (inner: string) => `<w:r>${inner}</w:r>`;
  const big = DOC_PREVIEW_MAX_PARA_CHARS * 2;
  const SOURCES: Array<[string, () => string]> = [
    // A paragraph of nothing but breaks shows nothing and is dropped, so each of these starts with a word.
    ["w:br", () => p(r("x") + run("<w:br/>".repeat(2_000_000)))],
    ["w:cr", () => p(r("x") + run("<w:cr/>".repeat(2_000_000)))],
    ["w:tab", () => p(r("x") + run("<w:tab/>".repeat(big)))],
    ["w:ptab", () => p(r("x") + run("<w:ptab/>".repeat(big)))],
    ["w:noBreakHyphen", () => p(r("x") + run("<w:noBreakHyphen/>".repeat(big)))],
    ["w:sym", () => p(r("x") + run('<w:sym w:font="Wingdings" w:char="F0FC"/>'.repeat(DOC_PREVIEW_MAX_PARA_CHARS + 1_000)))],
    ["runs of preserved line breaks", () => p(r("x") + Array.from({ length: 25 }, () => r("\n".repeat(199_000))).join(""))],
    ["runs of plain text", () => p(Array.from({ length: 25 }, () => r("x".repeat(199_000))).join(""))],
    ["text in a field result", () => p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${Array.from({ length: 25 }, () => r("y".repeat(199_000))).join("")}`)],
    ["ruby", () => p(run(`<w:ruby><w:rubyBase>${r("b".repeat(199_000))}</w:rubyBase><w:rt>${r("r".repeat(199_000))}</w:rt></w:ruby>`.repeat(25)))],
  ];
  for (const [name, body] of SOURCES) {
    test(`${name}: one paragraph keeps no more than it may, and the read says it was cut`, async () => {
      const data = await read(body());
      const t = textTally(data.blocks);
      expect(t.widest).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_CHARS);
      expect(t.longest).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_LINES);
      expect(t.widest).toBeGreaterThan(0);
      expect(data.cut).toBe(true);
    });
  }

  test("line breaks stop at the lines a paragraph may hold, before its characters run out", async () => {
    const data = await read(p(r("x") + run("<w:br/>".repeat(DOC_PREVIEW_MAX_PARA_LINES + 500))) + p(r("x\n".repeat(DOC_PREVIEW_MAX_PARA_LINES + 500))));
    const t = textTally(data.blocks);
    expect(t.longest).toBe(DOC_PREVIEW_MAX_PARA_LINES);
    expect(data.cut).toBe(true);
  });

  const ticksIn = (data: DocPreviewData) => {
    let most = 0;
    for (const b of data.blocks) {
      if (b.k !== "p") continue;
      let n = 0;
      for (const i of b.runs) if (i.k === "t") n += ticksOf(i.text);
      most = Math.max(most, n);
    }
    return most;
  };

  test("tabs cost a line each: a paragraph of them stops at the ticks it may hold", async () => {
    const data = await read(p(r("x") + run("<w:tab/>".repeat(DOC_PREVIEW_MAX_PARA_TICKS / 100 + 500))));
    expect(ticksIn(data)).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_TICKS);
    expect(ticksIn(data)).toBeGreaterThan(DOC_PREVIEW_MAX_PARA_TICKS / 2);
    expect(data.cut).toBe(true);
  });

  test("text the browser lays out slowly (another script's letters) stops at the same ticks, long before the characters do", async () => {
    const data = await read(p(r("\u0436".repeat(DOC_PREVIEW_MAX_PARA_CHARS / 2))));
    expect(ticksIn(data)).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_TICKS);
    expect(textTally(data.blocks).widest).toBeLessThan(DOC_PREVIEW_MAX_PARA_CHARS / 2);
    expect(data.cut).toBe(true);
  });

  test("ordinary text in other scripts is kept whole and weighs about what English does: a Russian document of 200,000 characters, and a Greek, an Arabic and a Chinese one of 5,000", async () => {
    const english = "The quick brown fox jumps over the lazy dog. ".repeat(4_445).slice(0, 200_000);
    const russian = "\u0421\u044a\u0435\u0448\u044c \u0435\u0449\u0451 \u044d\u0442\u0438\u0445 \u043c\u044f\u0433\u043a\u0438\u0445 \u0444\u0440\u0430\u043d\u0446\u0443\u0437\u0441\u043a\u0438\u0445 \u0431\u0443\u043b\u043e\u043a, \u0434\u0430 \u0432\u044b\u043f\u0435\u0439 \u0447\u0430\u044e. ".repeat(4_000).slice(0, 200_000);
    const body = (text: string) => Array.from({ length: Math.ceil(text.length / 1_000) }, (_, i) => p(r(text.slice(i * 1_000, i * 1_000 + 1_000)))).join("");
    const weigh = (d: DocPreviewData) => d.blocks.reduce((n, b) => n + weightOf(b), 0);
    const en = await read(body(english));
    const ru = await read(body(russian));
    expect(en.cut).toBe(false);
    expect(ru.cut).toBe(false);
    expect(textTally(ru.blocks).chars).toBe(200_000);
    expect(weigh(ru)).toBeLessThanOrEqual(weigh(en) * 2);
    // One paragraph of it, too.
    const whole = await read(p(r(russian)));
    expect(whole.cut).toBe(false);
    expect(textTally(whole.blocks).widest).toBe(200_000);
    const greek = "\u039f\u03b9 \u03ac\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03b9 \u03b5\u03af\u03bd\u03b1\u03b9 \u03b5\u03bb\u03b5\u03cd\u03b8\u03b5\u03c1\u03bf\u03b9. ".repeat(200).slice(0, 5_000);
    const arabic = "\u064a\u0648\u0644\u062f \u062c\u0645\u064a\u0639 \u0627\u0644\u0646\u0627\u0633 \u0623\u062d\u0631\u0627\u0631\u0627 \u0645\u062a\u0633\u0627\u0648\u064a\u0646 ".repeat(200).slice(0, 5_000);
    const chinese = "\u4eba\u4eba\u751f\u800c\u81ea\u7531\uff0c\u5728\u5c0a\u4e25\u548c\u6743\u5229\u4e0a\u4e00\u5f8b\u5e73\u7b49\u3002".repeat(300).slice(0, 5_000);
    for (const text of [greek, arabic, chinese]) {
      const d = await read(p(r(text)));
      expect(d.cut).toBe(false);
      expect(textTally(d.blocks).chars).toBe(5_000);
    }
  });

  test("text in the same look that is cut into runs of a row each is one row: it is cut as the same text in one run is", async () => {
    const piece = "\u0436".repeat(60);
    const one = await read(p(r(piece.repeat(1_000))));
    const split = await read(p(piece.repeat(1_000).match(/.{60}/g)!.map((x) => r(x, "<w:b/>")).join("")));
    expect(split.cut).toBe(true);
    expect(textTally(split.blocks).widest).toBeLessThan(DOC_PREVIEW_MAX_PARA_CHARS / 10);
    expect(ticksIn(split)).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_TICKS);
    expect(textTally(one.blocks).widest).toBeLessThan(DOC_PREVIEW_MAX_PARA_CHARS / 10);
  });

  test("a page break starts the word over as well: the first letters after it are priced as a word of their own", async () => {
    const data = await read(p(r("\u0436".repeat(60)) + run('<w:br w:type="page"/>') + r("\u0436".repeat(20_000))));
    // 64 letters at 2 and the rest at 80 in what is left of the ticks (a break to a new page counts nothing against it).
    const after = 64 + Math.floor((DOC_PREVIEW_MAX_PARA_TICKS - 64 * 2) / 80);
    expect(textTally(data.blocks).chars).toBe(60 + after);
  });

  test("a few thousand tabs and a long page of non-Latin text stay whole", async () => {
    const data = await read(p(r("x") + run("<w:tab/>".repeat(2_000))) + p(r("\u043f\u0440\u0438\u0432\u0435\u0442 ".repeat(1_500))));
    expect(textTally(data.blocks).chars).toBe(1 + 2_000 + 7 * 1_500);
    expect(data.cut).toBe(false);
  });

  test("a page break starts a paragraph of its own: what came before is not counted against it", async () => {
    // Three runs of 100,000 (a run is cut at 200,000): 300,000 on each side of the break, more than the paragraph may hold in all.
    const half = r("x".repeat(100_000)).repeat(3);
    const lines = r("a\n".repeat(DOC_PREVIEW_MAX_PARA_LINES * 0.6));
    const data = await read(p(half + run('<w:br w:type="page"/>') + half) + p(lines + run('<w:br w:type="page"/>') + lines));
    expect(data.cut).toBe(false);
  });

  test("paragraphs that each keep what one may still stop at the characters of the document", async () => {
    const line = r("z".repeat(199_000));
    const para = p(line.repeat(Math.floor(DOC_PREVIEW_MAX_PARA_CHARS / 199_000)));
    const data = await read(para.repeat(Math.ceil(DOC_PREVIEW_MAX_CHARS / DOC_PREVIEW_MAX_PARA_CHARS) + 3));
    expect(textTally(data.blocks).chars).toBeLessThanOrEqual(DOC_PREVIEW_MAX_CHARS);
    expect(data.cut).toBe(true);
  });

  test("a long ordinary paragraph of plain text, and an ordinary one with many lines, stay whole", async () => {
    const text = "An ordinary sentence of plain text. ".repeat(2_700);
    const lined = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const data = await read(p(r(text).repeat(5)) + p(r(lined)));
    expect(textTally(data.blocks).chars).toBe(text.length * 5 + lined.length);
    expect(data.cut).toBe(false);
  });

  test("text a cap cut ends on a whole character, never half of a surrogate pair", async () => {
    // One letter first, so that the cap falls between the two halves of a pair.
    const pairs = (n: number) => "\u{1F600}".repeat(n);
    const data = await read(p(r("a" + pairs(99_999)) + r(pairs(100_000)) + r(pairs(100_000))));
    const text = (data.blocks[0] as Extract<Block, { k: "p" }>).runs.map((i) => (i.k === "t" ? i.text : "")).join("");
    expect(text.length).toBeLessThanOrEqual(DOC_PREVIEW_MAX_PARA_CHARS);
    expect(text.replaceAll("\u{1F600}", "")).toBe("a");
    expect(text.length).toBe(DOC_PREVIEW_MAX_PARA_CHARS - 1);
  });

  test("the alt text of a picture, a link's address and a list's label are spent as characters too", async () => {
    const alt = "a".repeat(499);
    const place = `<w:r><w:drawing><wp:docPr id="1" name="x" descr="${alt}"/>${'<a:blip r:embed="nope"/>'.repeat(DOC_PREVIEW_MAX_PARA_ITEMS)}</w:drawing></w:r>`;
    const pictures = await read(p(place).repeat(Math.ceil(DOC_PREVIEW_MAX_CHARS / (alt.length * DOC_PREVIEW_MAX_PARA_ITEMS)) + 3));
    const alts = pictures.blocks.flatMap((b) => (b.k === "p" ? b.runs : [])).reduce((n, i) => n + (i.k === "ph" ? (i.alt?.length ?? 0) : 0), 0);
    expect(alts).toBeLessThanOrEqual(DOC_PREVIEW_MAX_CHARS);
    expect(pictures.cut).toBe(true);

    const href = `https://example.com/${"h".repeat(2_000)}`;
    const alternating = "<w:r><w:rPr><w:b/></w:rPr><w:t>a</w:t></w:r><w:r><w:t>b</w:t></w:r>".repeat(DOC_PREVIEW_MAX_PARA_ITEMS / 2);
    const links = await read(`<w:p><w:hyperlink r:id="rL">${alternating}</w:hyperlink></w:p>`.repeat(Math.ceil(DOC_PREVIEW_MAX_CHARS / (2_000 * DOC_PREVIEW_MAX_PARA_ITEMS)) + 3), { rels: linkRel("rL", href) });
    const hrefs = links.blocks.flatMap((b) => (b.k === "p" ? b.runs : [])).reduce((n, i) => n + (i.k === "t" ? (i.href?.length ?? 0) : 0), 0);
    expect(hrefs).toBeLessThanOrEqual(DOC_PREVIEW_MAX_CHARS);
    expect(links.cut).toBe(true);

    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="${"%1.".repeat(21)}"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const item = pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', r("x"));
    const labels = await read(item.repeat(49_000), { numbering });
    const spent = labels.blocks.reduce((n, b) => n + (b.k === "p" ? (b.list?.label.length ?? 0) + b.runs.length : 0), 0);
    expect(spent).toBeLessThanOrEqual(DOC_PREVIEW_MAX_CHARS + 49_000);
    expect(labels.cut).toBe(true);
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
    const span = (text: string, n: number) => tc(p(r(text)), `<w:gridSpan w:val="${n}"/>`);
    const data = await read(cellRow(span("a", 40) + span("b", 40) + span("c", 40)));
    const row = (data.blocks[0] as Extract<Block, { k: "table" }>).rows[0];
    expect(row.cells.map((c) => c.span)).toEqual([40, 24]);
    expect(JSON.stringify(data)).toContain('"b"');
    expect(JSON.stringify(data)).not.toContain('"c"');
    expect(data.cut).toBe(true);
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
    for (const file of ["body.ts", "drawing.ts", "inline.ts", "numbering.ts", "table.ts", "fields.ts", "omitted.ts"]) {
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
    const tag = `<w:t w:x="${"a".repeat(PREVIEW_MAX_TAG_CHARS + 100)}">z</w:t>`;
    await expect(read(p(`<w:r>${tag}</w:r>`))).rejects.toThrow();
  });
  test("a tag just inside it reads", async () => {
    const tag = `<w:t w:x="${"a".repeat(PREVIEW_MAX_TAG_CHARS - 100)}">z</w:t>`;
    const data = await read(p(`<w:r>${tag}</w:r>`));
    expect(JSON.stringify(data)).toContain('"z"');
  });
});
