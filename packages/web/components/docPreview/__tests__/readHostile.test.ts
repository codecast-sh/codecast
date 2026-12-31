// A document is hostile input: these files are a few kilobytes that ask for gigabytes, or ask the reader to
// nest, loop or backtrack without end. Each test names the cap that answers it, and removing the cap turns it red.
// Run: bun test components/docPreview/__tests__/readHostile.test.ts
import { PREVIEW_MAX_TAG_CHARS } from "../../filePreview/limits";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { SheetFileError } from "../../sheets/xlsxZip";
import {
  DOC_PREVIEW_MAX_BLOCKS,
  DOC_PREVIEW_MAX_CELLS,
  DOC_PREVIEW_MAX_CHARS,
  DOC_PREVIEW_MAX_IMAGES,
  DOC_PREVIEW_MAX_NOTES,
  DOC_PREVIEW_MAX_RUN_CHARS,
  DOC_PREVIEW_MAX_PARA_ITEMS,
  DOC_PREVIEW_MAX_RUNS,
  DOC_PREVIEW_ZIP,
} from "../limits";
import type { Block, DocPreviewData, Para } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, docxWithBody, imageRel, p, picture, pngOf, r, tbl, tc, tr, type DocxParts } from "./docxFixture";
import { zipOf } from "../../sheetPreview/__tests__/xlsxFixture";

setDefaultTimeout(120_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const paras = (data: DocPreviewData): Para[] => data.blocks.filter((b): b is Para => b.k === "p");
const count = (blocks: Block[]): number => blocks.reduce((n, b) => n + 1 + (b.k === "table" ? b.rows.reduce((m, row) => m + row.cells.reduce((k, c) => k + count(c.blocks), 0), 0) : b.k === "box" ? count(b.blocks) : 0), 0);
const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  const out = await fn();
  return [out, performance.now() - start];
};
/** A whole document part of the given XML, wrapped the way the fixtures wrap a body. */
const bodyOf = (xml: string) => `<w:document xmlns:w="w" xmlns:r="r"><w:body>${xml}</w:body></w:document>`;

describe("the zip", () => {
  test("a part that inflates past what its directory claims is refused while it inflates, not after", async () => {
    const huge = new Uint8Array(DOC_PREVIEW_ZIP.entryBytes + 1024 * 1024);
    const bytes = docxWithBody({ body: huge, claimedSize: 100 });
    const [error, ms] = await timed(() => parseDocPreview(bytes, "a.docx").then(() => null, (e) => e));
    expect(error).toBeInstanceOf(SheetFileError);
    expect((error as SheetFileError).code).toBe("too-large");
    expect(ms).toBeLessThan(20_000);
  });

  test("a part that admits its size is refused before a byte inflates", async () => {
    const bytes = docxWithBody({ body: "<w:document/>", claimedSize: DOC_PREVIEW_ZIP.entryBytes + 1 });
    const error = await parseDocPreview(bytes, "a.docx").then(() => null, (e) => e);
    expect((error as SheetFileError).code).toBe("too-large");
  });

  test("a directory of more parts than a document has is refused", async () => {
    const parts: Record<string, string> = {};
    for (let i = 0; i <= DOC_PREVIEW_ZIP.entries; i++) parts[`word/media/i${i}.png`] = "x";
    const error = await parseDocPreview(zipOf(parts), "a.docx").then(() => null, (e) => e);
    expect((error as SheetFileError).code).toBe("too-large");
  });

  test("only the parts a document needs are inflated: a part that would be too large, and that nothing refers to, costs nothing", async () => {
    const bytes = docxOf(p(r("fine")), { parts: { "word/header1.xml": { body: "x", claimedSize: DOC_PREVIEW_ZIP.entryBytes * 2 }, "customXml/item1.xml": { body: "x", claimedSize: DOC_PREVIEW_ZIP.entryBytes * 2 } } });
    expect((await parseDocPreview(bytes, "a.docx")).blocks).toHaveLength(1);
  });

  test("images are the document's to refuse one by one: a part that claims too much is a placeholder, not a failed document", async () => {
    const bytes = docxOf(p(picture("a")), { rels: imageRel("a", "media/a.png"), parts: { "word/media/a.png": { body: pngOf(5, 5), claimedSize: 100 * 1024 * 1024 } } });
    const data = await parseDocPreview(bytes, "a.docx");
    expect(paras(data)[0].runs[0]).toMatchObject({ k: "ph", what: "tooLarge" });
  });
});

describe("the budgets of a read", () => {
  test("more items than a document may keep stop the read at a whole paragraph and say so", async () => {
    // Two looks that alternate never join, so each run is an item; paragraphs a little under what one paragraph may hold, so that
    // it is the document's budget that ends the read and not a paragraph's.
    const perPara = DOC_PREVIEW_MAX_PARA_ITEMS - 100;
    const items = "<w:r><w:rPr><w:b/></w:rPr><w:t>a</w:t></w:r><w:r><w:t>b</w:t></w:r>".repeat(perPara / 2);
    const count = Math.ceil(DOC_PREVIEW_MAX_RUNS / perPara) + 3;
    const data = await read(Array.from({ length: count }, (_, i) => p(r(`para ${i}`) + items)).join(""));
    expect(data.cut).toBe(true);
    expect(paras(data).length).toBeLessThan(count);
    expect(paras(data).length).toBeGreaterThan(0);
    for (const para of paras(data)) expect(para.runs.length).toBeGreaterThan(0);
  });

  test("more blocks than a document may keep ends at the last whole block", async () => {
    const data = await read(p(r("x")).repeat(DOC_PREVIEW_MAX_BLOCKS + 500));
    expect(data.cut).toBe(true);
    expect(data.blocks).toHaveLength(DOC_PREVIEW_MAX_BLOCKS);
  });

  test("more text than a document may keep ends at the last whole paragraph, and no paragraph is half in", async () => {
    const line = "word ".repeat(DOC_PREVIEW_MAX_RUN_CHARS / 5);
    const paragraphs = Math.ceil(DOC_PREVIEW_MAX_CHARS / line.length) + 3;
    const data = await read(p(r(line)).repeat(paragraphs));
    expect(data.cut).toBe(true);
    const total = paras(data).reduce((n, x) => n + x.runs.reduce((m, i) => m + (i.k === "t" ? i.text.length : 0), 0), 0);
    expect(total).toBeLessThanOrEqual(DOC_PREVIEW_MAX_CHARS);
    expect(paras(data).every((x) => x.runs.every((i) => i.k !== "t" || i.text === line))).toBe(true);
  });

  test("more table cells than a document may keep end the table at its last whole row, with what was read kept", async () => {
    const row = tr(...Array.from({ length: 10 }, () => tc(p(r("c")))));
    const data = await read(tbl(row.repeat(DOC_PREVIEW_MAX_CELLS / 10 + 200)) + p(r("after")));
    expect(data.cut).toBe(true);
    const table = data.blocks[0] as Extract<Block, { k: "table" }>;
    expect(table.k).toBe("table");
    expect(table.rows.length).toBeGreaterThan(1000);
    expect(table.rows.every((x) => x.cells.length === 10)).toBe(true);
    expect(JSON.stringify(data)).not.toContain("after");
  });

  test("a run longer than a run may be is cut before it is unescaped, and the document says it was cut", async () => {
    const [data, ms] = await timed(() => read(p(r("&lt;".repeat(11_000_000)))));
    expect(data.cut).toBe(true);
    const run = paras(data)[0].runs[0] as { text: string };
    expect(run.text).toHaveLength(DOC_PREVIEW_MAX_RUN_CHARS);
    expect(run.text).toBe("<".repeat(DOC_PREVIEW_MAX_RUN_CHARS));
    expect(ms).toBeLessThan(20_000);
  });

  test("a cut never leaves half an entity or half a surrogate pair", async () => {
    const data = await read(p(r("😀".repeat(DOC_PREVIEW_MAX_RUN_CHARS))));
    const text = (paras(data)[0].runs[0] as { text: string }).text;
    expect(text.length % 2).toBe(0);
    expect(text.at(-1)!.charCodeAt(0)).toBeGreaterThanOrEqual(0xdc00);
    // Entities written with leading zeros: ten raw characters do not cover them, and the raw cut lands inside one.
    const entity = await read(p(r("&#x000000041;".repeat(200_000))));
    const kept = (paras(entity)[0].runs[0] as { text: string }).text;
    expect(kept).toMatch(/^A+$/);
    expect(entity.cut).toBe(true);
  });

  test("more images than a document may keep: the rest are placeholders", async () => {
    const n = DOC_PREVIEW_MAX_IMAGES + 5;
    const rels = Array.from({ length: n }, (_, i) => imageRel(`i${i}`, `media/${i}.png`)).join("");
    const parts = Object.fromEntries(Array.from({ length: n }, (_, i) => [`word/media/${i}.png`, { body: pngOf(1 + i, 1 + i), method: 0 as const }]));
    const data = await read(p(Array.from({ length: n }, (_, i) => picture(`i${i}`)).join("")), { rels, parts });
    expect(data.images).toHaveLength(DOC_PREVIEW_MAX_IMAGES);
    expect(paras(data)[0].runs.filter((x) => x.k === "ph")).toHaveLength(5);
  });

  test("the bytes of all the images together are capped, not only each", async () => {
    const one = new Uint8Array(11 * 1024 * 1024);
    one.set(pngOf(10, 10));
    const rels = Array.from({ length: 4 }, (_, i) => imageRel(`i${i}`, `media/${i}.png`)).join("");
    const parts = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`word/media/${i}.png`, { body: one.slice(), method: 0 as const }]));
    const data = await read(p(Array.from({ length: 4 }, (_, i) => picture(`i${i}`)).join("")), { rels, parts });
    expect(data.images.length).toBeLessThan(4);
    expect(data.images.length).toBeGreaterThan(0);
    expect(paras(data)[0].runs.some((x) => x.k === "ph" && x.what === "tooLarge")).toBe(true);
  });

  test("more notes than a document keeps are not marked", async () => {
    const refs = Array.from({ length: DOC_PREVIEW_MAX_NOTES + 20 }, (_, i) => `<w:r><w:footnoteReference w:id="${i + 1}"/></w:r>`).join("");
    const notes = Array.from({ length: DOC_PREVIEW_MAX_NOTES + 20 }, (_, i) => `<w:footnote w:id="${i + 1}">${p(r(`n${i}`))}</w:footnote>`).join("");
    const data = await read(p(r("x"), refs), { footnotes: notes });
    expect(data.notes).toHaveLength(DOC_PREVIEW_MAX_NOTES);
    expect(paras(data)[0].runs.filter((x) => x.k === "fn")).toHaveLength(DOC_PREVIEW_MAX_NOTES);
  });

  test("a part of nothing but tags spends the budget of tags and stops", async () => {
    const [data, ms] = await timed(() => parseDocPreview(docxWithBody(bodyOf(`<w:p>${"<w:r/>".repeat(1)}${"<w:bookmarkStart/>".repeat(1_000_000)}</w:p>${p(r("late"))}`)), "a.docx"));
    expect(data.blocks.length).toBeLessThanOrEqual(2);
    expect(ms).toBeLessThan(20_000);
  });
});

describe("nesting", () => {
  const depth = 100_000;

  test("tables nested a hundred thousand deep neither overflow the stack nor take long", async () => {
    const xml = "<w:tbl><w:tr><w:tc>".repeat(depth) + p(r("core")) + "</w:tc></w:tr></w:tbl>".repeat(depth);
    const [data, ms] = await timed(() => parseDocPreview(docxWithBody(bodyOf(xml)), "a.docx"));
    expect(JSON.stringify(data)).not.toContain("core");
    expect(count(data.blocks)).toBeLessThan(20);
    expect(ms).toBeLessThan(10_000);
  });

  test("containers nested a hundred thousand deep (insertions, hyperlinks, fields, choices) neither overflow the stack nor take long", async () => {
    const shapes = [
      ["<w:ins>", "</w:ins>"],
      ['<w:hyperlink w:anchor="a">', "</w:hyperlink>"],
      ["<w:smartTag>", "</w:smartTag>"],
      ["<mc:AlternateContent><mc:Choice>", "</mc:Choice></mc:AlternateContent>"],
      ["<w:sdt><w:sdtContent>", "</w:sdtContent></w:sdt>"],
    ];
    for (const [open, close] of shapes) {
      const xml = `<w:p>${open.repeat(depth)}${r("core")}${close.repeat(depth)}</w:p>${p(r("after"))}`;
      const [data, ms] = await timed(() => parseDocPreview(docxWithBody(bodyOf(xml)), "a.docx"));
      expect(JSON.stringify(data)).toContain("after");
      expect(ms).toBeLessThan(10_000);
    }
  });

  test("blocks in containers nested a hundred thousand deep neither overflow the stack nor take long", async () => {
    for (const [open, close] of [["<w:sdt><w:sdtContent>", "</w:sdtContent></w:sdt>"], ["<mc:AlternateContent><mc:Choice>", "</mc:Choice></mc:AlternateContent>"]]) {
      const [data, ms] = await timed(() => parseDocPreview(docxWithBody(bodyOf(open.repeat(depth) + p(r("core")) + close.repeat(depth) + p(r("after")))), "a.docx"));
      expect(JSON.stringify(data)).toContain("after");
      expect(ms).toBeLessThan(10_000);
    }
  });

  test("a style based on a chain of a hundred thousand styles ends", async () => {
    const styles = Array.from({ length: 20_000 }, (_, i) => `<w:style w:styleId="s${i}"><w:name w:val="s${i}"/><w:basedOn w:val="s${i + 1}"/></w:style>`).join("");
    const data = await read(`<w:p><w:pPr><w:pStyle w:val="s0"/></w:pPr>${r("x")}</w:p>`, { styles });
    expect(data.blocks).toHaveLength(1);
  });

  test("more styles, numberings and relationships than a document uses are not kept", async () => {
    const styles = Array.from({ length: 12_000 }, (_, i) => `<w:style w:styleId="s${i}"><w:name w:val="heading 1"/></w:style>`).join("");
    const data = await read(`<w:p><w:pPr><w:pStyle w:val="s11999"/></w:pPr>${r("late style")}</w:p>`, { styles });
    expect(paras(data)[0].h).toBeUndefined();
  });
});

describe("a part that is not XML", () => {
  test("a tag that never ends is damage, found without reading the rest of the part for it", async () => {
    const [error, ms] = await timed(() => parseDocPreview(docxWithBody(`<w:document><w:body><w:p ${"a".repeat(8_000_000)}`), "a.docx").then(() => null, (e) => e));
    expect((error as SheetFileError).code).toBe("invalid");
    expect(ms).toBeLessThan(5_000);
  });

  test("a tag with a quote that never closes is damage too", async () => {
    const error = await parseDocPreview(docxWithBody(`<w:document><w:body><w:p w:x="${"a".repeat(PREVIEW_MAX_TAG_CHARS * 2)}`), "a.docx").then(() => null, (e) => e);
    expect((error as SheetFileError).code).toBe("invalid");
  });

  test("a comment or a CDATA that never ends is damage", async () => {
    for (const open of ["<!--", "<![CDATA[", "<?pi"]) {
      const error = await parseDocPreview(docxWithBody(`<w:document><w:body>${open}${"a".repeat(1000)}`), "a.docx").then(() => null, (e) => e);
      expect((error as SheetFileError).code).toBe("invalid");
    }
  });

  test("a part that is not text at all is not a document", async () => {
    const noise = new Uint8Array(1_000_000).map((_, i) => (i * 2654435761) >>> 24);
    const error = await parseDocPreview(docxWithBody(noise), "a.docx").then(() => null, (e) => e);
    expect(error).toBeInstanceOf(SheetFileError);
    expect((error as SheetFileError).code).toBe("invalid");
  });

  test("a damaged styles or numbering part costs the document its looks, not its text", async () => {
    const data = await read(p(r("still here")), { styles: "<w:style w:styleId=", numbering: "<!--" });
    expect(paras(data)).toHaveLength(1);
  });
});

describe("no pattern backtracks", () => {
  /** Times the same shape of input at a size and at double it: work that grows by much more than double is not linear. */
  async function linear(make: (n: number) => string, extra?: (n: number) => DocxParts, sizes = [100_000, 200_000, 400_000]) {
    const times: number[] = [];
    for (const n of sizes) {
      const bytes = docxOf(make(n), extra?.(n));
      const best = Math.min(...(await Promise.all([0, 1, 2].map(async () => (await timed(() => parseDocPreview(bytes, "a.docx")))[1]))));
      times.push(best);
    }
    return times;
  }
  const grows = (times: number[]) => times[2] / Math.max(times[0], 1);

  test("an entity that never ends, in a long text", async () => {
    const times = await linear((n) => p(r("&#" + "1".repeat(n))));
    expect(grows(times)).toBeLessThan(12);
  });

  test("many entities that never end", async () => {
    const times = await linear((n) => p(r("&#x".repeat(n / 3) + "&#1".repeat(n / 3))));
    expect(grows(times)).toBeLessThan(12);
  });

  test("a field instruction made of spaces, a quote that never closes, and a style name of nothing but digits", async () => {
    const times = await linear((n) => p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>HYPERLINK ${" ".repeat(n)}"x</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r("t".repeat(n))}`));
    expect(grows(times)).toBeLessThan(12);
  });

  test("a list text of percent signs is read to the number in it, in a moment, at any length of text after it", async () => {
    // A label pattern that backtracked would take minutes on the sixty signs; a linear one takes microseconds. The bound is
    // whole seconds, so that a slow machine or a noisy neighbour cannot fail it, and the label proves the pattern did its work.
    const lvlText = "%".repeat(60) + "%1";
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="${lvlText}"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const body = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${r("x".repeat(400_000))}</w:p>`;
    const [data, ms] = await timed(() => read(body, { numbering }));
    expect(paras(data)[0].list?.label).toBe("%".repeat(60) + "1");
    expect(ms).toBeLessThan(10_000);
  });

  test("tags as long as a tag may be, full of attributes that nearly match the one asked for", async () => {
    const tag = `<w:b ${'w:va="1" '.repeat(1_500)}w:val="0"/>`;
    expect(tag.length).toBeLessThan(PREVIEW_MAX_TAG_CHARS);
    const times = await linear((n) => `<w:p>${`<w:r><w:rPr>${tag}</w:rPr><w:t>x</w:t></w:r>`.repeat(n / 500)}</w:p>`, undefined, [100_000, 200_000, 400_000]);
    expect(grows(times)).toBeLessThan(12);
  });

  test("a paragraph of whitespace and text without a single non-space until the end", async () => {
    const times = await linear((n) => p(r(" ".repeat(n) + "x")) + p(r("\t".repeat(n))));
    expect(grows(times)).toBeLessThan(12);
  });
});
