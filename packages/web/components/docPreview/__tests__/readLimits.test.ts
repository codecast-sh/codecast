// The caps of the reader that a large honest file or a hostile one meets one at a time: each test is built
// to fail the moment its cap is lifted, and has a twin below the cap that shows the cap is the only difference.
// Run: bun test components/docPreview/__tests__/readLimits.test.ts
import { PREVIEW_MAX_IMAGE_BYTES, PREVIEW_MAX_RELS } from "../../filePreview/limits";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { SheetFileError } from "../../sheets/xlsxZip";
import {
  DOC_PREVIEW_MAX_EVENTS,
  DOC_PREVIEW_MAX_FIELD_DEPTH,
  DOC_PREVIEW_MAX_INSTR,
  DOC_PREVIEW_MAX_NUMBERINGS,
  DOC_PREVIEW_MAX_ROWSPAN,
  DOC_PREVIEW_MAX_SIDE_EVENTS,
  DOC_PREVIEW_MAX_STYLE_DEPTH,
  DOC_PREVIEW_ZIP,
} from "../limits";
import type { DocPreviewData, Para } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, imageRel, linkRel, p, picture, pngOf, pp, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

setDefaultTimeout(120_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const paras = (data: DocPreviewData): Para[] => data.blocks.filter((b): b is Para => b.k === "p");
const text = (para: Para) => para.runs.map((i) => (i.k === "t" ? i.text : `<${i.k}>`)).join("");
const MIB = 1024 * 1024;

describe("tags", () => {
  test("a body of more tags than a document may spend stops there, whole, and says it was cut", async () => {
    const tags = "<a/>".repeat(DOC_PREVIEW_MAX_EVENTS + 1_000);
    const data = await read(p(r("first")) + `<w:p>${tags}</w:p>` + p(r("late")));
    expect(paras(data).map(text)).toEqual(["first"]);
    expect(data.cut).toBe(true);
  });

  test("below that, the same shape reads to the end", async () => {
    const data = await read(p(r("first")) + `<w:p>${"<a/>".repeat(1_000)}</w:p>` + p(r("late")));
    expect(paras(data).map(text)).toEqual(["first", "late"]);
    expect(data.cut).toBe(false);
  });

  test("a side part of more tags than it may spend costs the document its looks, never its text", async () => {
    const style = (id: string) => `<w:style w:styleId="${id}"><w:name w:val="heading 1"/></w:style>`;
    const styles = style("Early") + "<a/>".repeat(DOC_PREVIEW_MAX_SIDE_EVENTS + 1_000) + style("Late");
    const data = await read(pp('<w:pStyle w:val="Early"/>', r("e")) + pp('<w:pStyle w:val="Late"/>', r("l")), { styles });
    // The part is given up whole: its styles before the cap are lost with it, and the text is all there.
    expect(paras(data).map((x) => x.h)).toEqual([undefined, undefined]);
    expect(paras(data).map(text)).toEqual(["e", "l"]);
    const small = await read(pp('<w:pStyle w:val="Late"/>', r("l")), { styles: "<a/>".repeat(1_000) + style("Late") });
    expect(paras(small)[0].h).toBe(1);
  });
});

describe("what a part may hold", () => {
  test("a style based on a chain of styles longer than the limit takes nothing from past its end", async () => {
    const chain = (n: number) => Array.from({ length: n }, (_, i) => `<w:style w:styleId="s${i}">${i < n - 1 ? `<w:basedOn w:val="s${i + 1}"/>` : "<w:rPr><w:b/></w:rPr>"}</w:style>`).join("");
    const bold = async (n: number) => {
      const data = await read(pp('<w:pStyle w:val="s0"/>', r("x")), { styles: chain(n) });
      const run = paras(data)[0].runs[0];
      return run.k === "t" && run.b === true;
    };
    expect(await bold(DOC_PREVIEW_MAX_STYLE_DEPTH)).toBe(true);
    expect(await bold(DOC_PREVIEW_MAX_STYLE_DEPTH + 10)).toBe(false);
  });

  test("a list defined past the number of numberings a document keeps is plain text", async () => {
    const n = DOC_PREVIEW_MAX_NUMBERINGS + 100;
    const numbering = Array.from({ length: n }, (_, i) => `<w:abstractNum w:abstractNumId="${i}"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>`).join("") + Array.from({ length: n }, (_, i) => `<w:num w:numId="${i + 1}"><w:abstractNumId w:val="${i}"/></w:num>`).join("");
    const item = (id: number) => pp(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr>`, r("x"));
    const data = await read(item(1) + item(n), { numbering });
    expect(paras(data).map((x) => !!x.list)).toEqual([true, false]);
  });

  test("a link whose relationship comes past the number a document keeps has no address", async () => {
    const n = PREVIEW_MAX_RELS + 100;
    const rels = Array.from({ length: n }, (_, i) => linkRel(`l${i}`, "https://example.com/")).join("");
    const link = (id: string) => `<w:hyperlink r:id="${id}">${r("go")}</w:hyperlink>`;
    const data = await read(p(link("l5")) + p(link(`l${n - 1}`)), { rels });
    const hrefs = paras(data).map((x) => (x.runs[0].k === "t" ? x.runs[0].href : "?"));
    expect(hrefs).toEqual(["https://example.com/", undefined]);
  });

  test("a merged cell spans no more rows than a table may", async () => {
    const rows = Array.from({ length: DOC_PREVIEW_MAX_ROWSPAN + 100 }, (_, i) => tr(tc(p(r(`${i}`)), i === 0 ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>")));
    const data = await read(tbl(...rows));
    const table = data.blocks[0];
    expect(table.k).toBe("table");
    if (table.k === "table") expect(table.rows[0].cells[0].rowSpan).toBe(DOC_PREVIEW_MAX_ROWSPAN);
  });

  test("a field instruction is read to a length and no further", async () => {
    const field = (instr: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${instr}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r("go")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const quoted = 'HYPERLINK "https://example.com/"';
    const data = await read(p(field(quoted)) + p(field(" ".repeat(DOC_PREVIEW_MAX_INSTR + 100) + quoted)));
    const hrefs = paras(data).map((x) => (x.runs[0].k === "t" ? x.runs[0].href : "?"));
    expect(hrefs).toEqual(["https://example.com/", undefined]);
  });

  test("fields nested past the limit stay hidden through their results, however far in the text sits", async () => {
    const field = '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>X</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>';
    const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
    const at = async (depth: number) => text(paras(await read(p(field.repeat(depth), r("deep"), end.repeat(depth), r(" after"))))[0]);
    expect(await at(DOC_PREVIEW_MAX_FIELD_DEPTH)).toBe("deep after");
    expect(await at(DOC_PREVIEW_MAX_FIELD_DEPTH + 1)).toBe(" after");
  });
});

describe("images and the zip", () => {
  const imageOf = (claimed: number) => docxOf(p(picture("a")), { rels: imageRel("a", "media/a.png"), parts: { "word/media/a.png": { body: pngOf(5, 5), claimedSize: claimed } } });

  test("an image above the size one image may have is a placeholder, and one below it is drawn", async () => {
    const big = await parseDocPreview(imageOf(PREVIEW_MAX_IMAGE_BYTES + MIB), "a.docx");
    expect(paras(big)[0].runs[0]).toMatchObject({ k: "ph", what: "tooLarge" });
    const ok = await parseDocPreview(imageOf(PREVIEW_MAX_IMAGE_BYTES - MIB), "a.docx");
    expect(paras(ok)[0].runs[0]).toMatchObject({ k: "img" });
  });

  test("parts that are each within the cap, and together past what a document may inflate, refuse the file", async () => {
    const blank = " ".repeat(DOC_PREVIEW_ZIP.entryBytes - 4096);
    expect(blank.length * 2).toBeLessThanOrEqual(DOC_PREVIEW_ZIP.totalBytes);
    expect(blank.length * 3).toBeGreaterThan(DOC_PREVIEW_ZIP.totalBytes);
    const error = (extra: DocxParts, body: string) => parseDocPreview(docxOf(body, extra), "a.docx").then(() => null, (e) => e);
    // Two such parts and a small body are read; a third is the one that goes past.
    expect(await error({ styles: blank, numbering: blank }, p(r("x")))).toBeNull();
    const refused = await error({ styles: blank, numbering: blank }, blank);
    expect(refused).toBeInstanceOf(SheetFileError);
    expect((refused as SheetFileError).code).toBe("too-large");
  });
});
