// What the reader keeps of the structure of a document: lists with their real numbers, tables, images,
// notes, and the files it declines. One test per rule of the preview.
// Run: bun test components/docPreview/__tests__/readStructure.test.ts
import { describe, expect, test } from "bun:test";
import type { Block, DocPreviewData, Para } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, gifOf, imageRel, jpegOf, p, picture, pngOf, pp, r, tbl, tc, tr, webpOf, type DocxParts } from "./docxFixture";
import { zipOf } from "../../sheetPreview/__tests__/xlsxFixture";

const read = (body: string, extra?: DocxParts, name = "a.docx"): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), name);
const paras = (data: DocPreviewData): Para[] => data.blocks.filter((b): b is Para => b.k === "p");
const text = (para: Para) => para.runs.map((i) => (i.k === "t" ? i.text : i.k === "fn" ? `[${i.n}]` : `<${i.k}>`)).join("");
const failure = async (bytes: Uint8Array, name = "a.docx") => parseDocPreview(bytes, name).then(() => null, (e) => ({ code: (e as { code?: string }).code }));

const item = (numId: number, ilvl: number, label: string) => pp(`<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`, r(label));
const lvl = (ilvl: number, fmt: string, textPattern: string, start = 1) => `<w:lvl w:ilvl="${ilvl}"><w:start w:val="${start}"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${textPattern}"/></w:lvl>`;
const abstract = (id: number, ...levels: string[]) => `<w:abstractNum w:abstractNumId="${id}">${levels.join("")}</w:abstractNum>`;
const num = (id: number, abstractId: number, over = "") => `<w:num w:numId="${id}"><w:abstractNumId w:val="${abstractId}"/>${over}</w:num>`;
const labels = (data: DocPreviewData) => paras(data).map((x) => (x.list ? `${x.list.level}:${x.list.ordered ? "o" : "u"}:${x.list.label}` : "-"));

describe("lists", () => {
  test("a bulleted list: the symbol font's character becomes a bullet and the levels cycle through marks", async () => {
    const numbering = abstract(0, lvl(0, "bullet", "\uF0B7"), lvl(1, "bullet", "o"), lvl(2, "bullet", "\uF0A7")) + num(1, 0);
    const data = await read(item(1, 0, "a") + item(1, 1, "b") + item(1, 2, "c"), { numbering });
    expect(labels(data)).toEqual(["0:u:•", "1:u:◦", "2:u:▪"]);
  });

  test("a numbered list counts, and its deeper levels start over after a shallower item", async () => {
    const numbering = abstract(0, lvl(0, "decimal", "%1."), lvl(1, "decimal", "%1.%2.")) + num(1, 0);
    const data = await read(item(1, 0, "a") + item(1, 1, "b") + item(1, 1, "c") + item(1, 0, "d") + item(1, 1, "e"), { numbering });
    expect(labels(data)).toEqual(["0:o:1.", "1:o:1.1.", "1:o:1.2.", "0:o:2.", "1:o:2.1."]);
  });

  test("letters, roman numerals, a start value and zero padding", async () => {
    const numbering =
      abstract(0, lvl(0, "lowerLetter", "%1)", 1), lvl(1, "upperRoman", "%2.", 3), lvl(2, "decimalZero", "%3", 8), lvl(3, "upperLetter", "%4.", 27), lvl(4, "ordinal", "%5", 11)) + num(1, 0);
    const data = await read(item(1, 0, "x") + item(1, 0, "x") + item(1, 1, "x") + item(1, 1, "x") + item(1, 2, "x") + item(1, 2, "x") + item(1, 3, "x") + item(1, 4, "x") + item(1, 4, "x"), { numbering });
    expect(paras(data).map((x) => x.list!.label)).toEqual(["a)", "b)", "III.", "IV.", "08", "09", "AA.", "11th", "12th"]);
  });

  test("a number past what a letter or a numeral can spell is shown in digits", async () => {
    const numbering = abstract(0, lvl(0, "lowerLetter", "%1", 100), lvl(1, "lowerRoman", "%2", 5000)) + num(1, 0);
    const data = await read(item(1, 0, "x") + item(1, 1, "x"), { numbering });
    expect(paras(data).map((x) => x.list!.label)).toEqual(["100", "5000"]);
  });

  test("the list goes on after a paragraph that is not in it, and a second numbering of the same list goes on from the first", async () => {
    const numbering = abstract(0, lvl(0, "decimal", "%1.")) + num(1, 0) + num(2, 0);
    const data = await read(item(1, 0, "a") + p(r("plain")) + item(1, 0, "b") + item(2, 0, "c"), { numbering });
    expect(labels(data)).toEqual(["0:o:1.", "-", "0:o:2.", "0:o:3."]);
  });

  test("a numbering that restarts at a value does so the first time it is used", async () => {
    const numbering = abstract(0, lvl(0, "decimal", "%1.")) + num(1, 0) + num(2, 0, '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride>');
    const data = await read(item(1, 0, "a") + item(1, 0, "b") + item(2, 0, "c") + item(2, 0, "d"), { numbering });
    expect(labels(data)).toEqual(["0:o:1.", "0:o:2.", "0:o:5.", "0:o:6."]);
  });

  test("numbering named by a paragraph style makes its paragraphs list items", async () => {
    const styles = '<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>';
    const numbering = abstract(0, lvl(0, "bullet", "-")) + num(1, 0);
    const data = await read(pp('<w:pStyle w:val="ListBullet"/>', r("styled")), { styles, numbering });
    expect(labels(data)).toEqual(["0:u:-"]);
  });

  test("a numbered heading shows its number in its text and is not a list item; list 0 and a list the file lacks are plain paragraphs", async () => {
    const numbering = abstract(0, lvl(0, "decimal", "%1.")) + num(1, 0);
    const data = await read(
      pp('<w:outlineLvl w:val="0"/><w:numPr><w:numId w:val="1"/></w:numPr>', r("Intro")) + item(0, 0, "zero") + item(9, 0, "unknown"),
      { numbering },
    );
    expect(paras(data).map((x) => [x.h, text(x), x.list])).toEqual([[1, "1. Intro", undefined], [undefined, "zero", undefined], [undefined, "unknown", undefined]]);
  });

  test("a list inside a table cell is counted the same", async () => {
    const numbering = abstract(0, lvl(0, "decimal", "%1.")) + num(1, 0);
    const data = await read(tbl(tr(tc(item(1, 0, "a") + item(1, 0, "b")))), { numbering });
    const cell = (data.blocks[0] as Extract<Block, { k: "table" }>).rows[0].cells[0];
    expect((cell.blocks as Para[]).map((x) => x.list?.label)).toEqual(["1.", "2."]);
  });
});

describe("tables", () => {
  test("column spans, row spans from a merge, and header rows", async () => {
    const data = await read(
      tbl(
        `<w:tr><w:trPr><w:tblHeader/></w:trPr>${tc(p(r("A")), '<w:gridSpan w:val="2"/>')}${tc(p(r("B")))}</w:tr>`,
        tr(tc(p(r("1")), '<w:vMerge w:val="restart"/>'), tc(p(r("2"))), tc(p(r("3")))),
        tr(tc(p(), "<w:vMerge/>"), tc(p(r("5"))), tc(p(r("6")))),
        tr(tc(p(r("7"))), tc(p(r("8")), '<w:gridSpan w:val="2"/>')),
      ),
    );
    const table = data.blocks[0] as Extract<Block, { k: "table" }>;
    expect(table.rows.map((row) => [row.head, row.cells.map((c) => [c.span, c.rowSpan, text(c.blocks[0] as Para)])])).toEqual([
      [true, [[2, undefined, "A"], [undefined, undefined, "B"]]],
      [undefined, [[undefined, 2, "1"], [undefined, undefined, "2"], [undefined, undefined, "3"]]],
      [undefined, [[undefined, undefined, "5"], [undefined, undefined, "6"]]],
      [undefined, [[undefined, undefined, "7"], [2, undefined, "8"]]],
    ]);
  });

  test("a cell's shading snaps to the palette, a cell holds more than one block, and a tables holds a table", async () => {
    const inner = tbl(tr(tc(p(r("inner")))));
    const data = await read(tbl(tr(tc(p(r("a")) + p(r("b")) + inner, '<w:shd w:val="clear" w:fill="D9EAD3"/>'))));
    const cell = (data.blocks[0] as Extract<Block, { k: "table" }>).rows[0].cells[0];
    expect(cell.fill).toBe("green");
    expect(cell.blocks.map((b) => b.k)).toEqual(["p", "p", "table"]);
  });

  test("tables nested past the depth leave a placeholder, and what is after them is still read", async () => {
    let nested = p(r("deep"));
    for (let i = 0; i < 8; i++) nested = tbl(tr(tc(nested)));
    const data = await read(nested + p(r("after")));
    expect(JSON.stringify(data)).not.toContain("deep");
    expect(JSON.stringify(data)).toContain('"what":"nested"');
    expect(text(paras(data)[0])).toBe("after");
  });

  test("a row that starts further in leaves room before its first cell", async () => {
    const data = await read(tbl(`<w:tr><w:trPr><w:gridBefore w:val="2"/></w:trPr>${tc(p(r("x")))}</w:tr>`));
    const row = (data.blocks[0] as Extract<Block, { k: "table" }>).rows[0];
    expect(row.cells.map((c) => [c.span, c.blocks.length])).toEqual([[2, 0], [undefined, 1]]);
  });

  test("a spans larger than a table can have is clamped", async () => {
    const data = await read(tbl(tr(tc(p(r("x")), '<w:gridSpan w:val="99999999"/>'))));
    expect((data.blocks[0] as Extract<Block, { k: "table" }>).rows[0].cells[0].span).toBe(64);
  });
});

describe("images", () => {
  const withImage = (bytes: Uint8Array, target = "media/image1.png", alt = "a chart of sales") =>
    read(p(picture("rIdImg", alt)), { rels: imageRel("rIdImg", target), parts: { [`word/${target}`]: { body: bytes, method: 0 } } });

  test("png, jpeg, gif and webp are known by their first bytes, and their size comes from the header", async () => {
    for (const [bytes, type, w, h] of [[pngOf(640, 480), "image/png", 640, 480], [jpegOf(300, 200), "image/jpeg", 300, 200], [gifOf(20, 10), "image/gif", 20, 10], [webpOf(800, 600), "image/webp", 800, 600]] as const) {
      const data = await withImage(bytes);
      expect(data.images.map((i) => [i.type, i.w, i.h])).toEqual([[type, w, h]]);
      expect(paras(data)[0].runs[0]).toMatchObject({ k: "img", at: 0, alt: "a chart of sales", w: 100, h: 50 });
    }
  });

  test("the bytes decide, not the name: a jpeg named .png is a jpeg, a png named .svg is a png", async () => {
    expect((await withImage(jpegOf(10, 10), "media/a.png")).images[0].type).toBe("image/jpeg");
    expect((await withImage(pngOf(10, 10), "media/a.svg")).images[0].type).toBe("image/png");
  });

  test("an svg, an emf, a wmf and bytes that are none of the four are placeholders that name them", async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(paras(await withImage(svg, "media/a.svg"))[0].runs[0]).toMatchObject({ k: "ph", what: "svg" });
    expect(paras(await withImage(Uint8Array.from([1, 0, 0, 0]), "media/a.emf"))[0].runs[0]).toMatchObject({ k: "ph", what: "emf" });
    expect(paras(await withImage(Uint8Array.from([1, 0, 9, 0]), "media/a.wmf"))[0].runs[0]).toMatchObject({ k: "ph", what: "wmf" });
    expect(paras(await withImage(svg, "media/a.png"))[0].runs[0]).toMatchObject({ k: "ph", what: "image" });
    expect((await withImage(svg, "media/a.svg")).images).toEqual([]);
  });

  test("an image whose header says it decodes to more pixels than a page can hold is refused, and one that is no bigger is not", async () => {
    expect(paras(await withImage(pngOf(30_000, 30_000)))[0].runs[0]).toMatchObject({ k: "ph", what: "tooLarge" });
    expect(paras(await withImage(pngOf(7_000, 7_000)))[0].runs[0]).toMatchObject({ k: "img" });
    expect(paras(await withImage(pngOf(0, 100)))[0].runs[0]).toMatchObject({ k: "ph", what: "image" });
  });

  test("an image past the byte cap is a placeholder, and the document's other images are still read", async () => {
    const big = new Uint8Array(13 * 1024 * 1024);
    big.set(pngOf(10, 10));
    const data = await read(p(picture("a"), picture("b")), {
      rels: imageRel("a", "media/big.png") + imageRel("b", "media/small.png"),
      parts: { "word/media/big.png": { body: big, method: 0 }, "word/media/small.png": { body: pngOf(5, 5), method: 0 } },
    });
    expect(paras(data)[0].runs.map((x) => x.k === "ph" ? x.what : x.k)).toEqual(["tooLarge", "img"]);
  });

  test("an image used twice is one image, an image the zip lacks is a placeholder, and a linked image is one that says so", async () => {
    const data = await read(p(picture("a"), picture("a"), picture("gone"), `<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:link="rIdOut"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`), {
      rels: imageRel("a", "media/a.png") + imageRel("gone", "media/gone.png") + '<Relationship Id="rIdOut" Type="x/image" Target="https://example.com/x.png" TargetMode="External"/>',
      parts: { "word/media/a.png": { body: pngOf(5, 5), method: 0 } },
    });
    expect(data.images).toHaveLength(1);
    expect(paras(data)[0].runs.map((x) => (x.k === "img" ? `img${x.at}` : x.k === "ph" ? x.what : x.k))).toEqual(["img0", "img0", "image", "linked"]);
  });

  test("an image whose address is outside the file is never fetched: the reader has no way to fetch anything", async () => {
    const data = await read(p(picture("out")), { rels: '<Relationship Id="out" Type="x/image" Target="https://example.com/x.png" TargetMode="External"/>' });
    expect(data.images).toEqual([]);
    expect(paras(data)[0].runs[0]).toMatchObject({ k: "ph", what: "linked" });
  });

  test("a path that climbs out of the zip finds nothing", async () => {
    const data = await read(p(picture("up")), { rels: imageRel("up", "../../../etc/x.png") });
    expect(paras(data)[0].runs[0]).toMatchObject({ k: "ph", what: "image" });
  });

  test("a document's own size for an image is clamped, and the alt text is cut", async () => {
    const data = await read(p(picture("a", "x".repeat(900), 999_999_999_999, 1)), { rels: imageRel("a", "media/a.png"), parts: { "word/media/a.png": { body: pngOf(5, 5), method: 0 } } });
    const img = paras(data)[0].runs[0];
    expect(img).toMatchObject({ k: "img", w: 20_000, h: 1 });
    expect((img as { alt: string }).alt).toHaveLength(500);
  });

  test("a VML picture is read from its image data", async () => {
    const data = await read(p('<w:r><w:pict><v:shape><v:imagedata r:id="v1" o:title="old"/></v:shape></w:pict></w:r>'), { rels: imageRel("v1", "media/v.gif"), parts: { "word/media/v.gif": { body: gifOf(3, 3), method: 0 } } });
    expect(data.images[0].type).toBe("image/gif");
  });

  test("a stored image is copied out of the file, so the file's buffer is not carried with it", async () => {
    const data = await withImage(pngOf(5, 5));
    expect(data.images[0].bytes.buffer.byteLength).toBe(data.images[0].bytes.byteLength);
  });
});

describe("notes", () => {
  const foot = (id: number, text: string) => `<w:footnote w:id="${id}">${p(`<w:r><w:footnoteRef/></w:r>`, r(text))}</w:footnote>`;
  const sep = '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p/></w:footnote>';
  const ref = (id: number, kind = "footnote") => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;

  test("notes are numbered in the order the text mentions them, and carry their own text", async () => {
    const data = await read(p(r("first"), ref(5), r(" second"), ref(2)) + p(r("again"), ref(5)), { footnotes: sep + foot(2, "two") + foot(5, "five") + foot(7, "never mentioned") });
    expect(paras(data).map(text)).toEqual(["first[1] second[2]", "again[1]"]);
    expect(data.notes.map((n) => [n.n, text(n.blocks[0] as Para)])).toEqual([[1, "five"], [2, "two"]]);
  });

  test("endnotes follow the same numbering", async () => {
    const endnotes = `<w:endnote w:id="3">${p(r("end text"))}</w:endnote>`;
    const data = await read(p(r("a"), ref(1), r("b"), ref(3, "endnote")), { footnotes: foot(1, "foot text"), endnotes });
    expect(data.notes.map((n) => [n.n, text(n.blocks[0] as Para)])).toEqual([[1, "foot text"], [2, "end text"]]);
  });

  test("a note a text mentions and the file lacks is an empty note, and a document with notes and no text is not empty", async () => {
    const data = await read(p(ref(9)), { footnotes: foot(1, "x") });
    expect(data.notes).toEqual([{ n: 1, label: "1", blocks: [] }]);
  });
});

describe("a document the preview declines", () => {
  test("something that is not a zip, an empty file, and a zip with no document in it", async () => {
    expect(await failure(new TextEncoder().encode("plain text, not a document"))).toEqual({ code: "invalid" });
    expect(await failure(new Uint8Array(0))).toEqual({ code: "invalid" });
    expect(await failure(zipOf({ "hello.txt": "hi" }))).toEqual({ code: "invalid" });
  });

  test("a workbook renamed .docx has no document in it", async () => {
    expect(await failure(zipOf({ "xl/workbook.xml": "<workbook/>" }))).toEqual({ code: "invalid" });
  });

  test("an old .doc is not readable, by its name or renamed to .docx", async () => {
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(600).fill(0)]);
    expect(await failure(ole)).toEqual({ code: "invalid" });
    expect(await failure(docxOf(p(r("x"))), "old.doc")).toEqual({ code: "invalid" });
  });

  test("a password protected document is an OLE container with an encrypted package in it, and is said to be protected", async () => {
    const word = (s: string) => Uint8Array.from([...s].flatMap((c) => [c.charCodeAt(0), 0]));
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(512).fill(0), ...word("EncryptedPackage"), ...new Array(64).fill(0)]);
    expect(await failure(ole)).toEqual({ code: "encrypted" });
  });

  test("a part marked encrypted in the zip is a protected document", async () => {
    const bytes = zipOf({ "_rels/.rels": "<Relationships/>", "word/document.xml": { body: "<w:document/>", flags: 1 } });
    expect(await failure(bytes)).toEqual({ code: "encrypted" });
  });

  test("a document with no body is empty, not an error", async () => {
    const data = await parseDocPreview(zipOf({ "word/document.xml": "<w:document><w:body/></w:document>" }), "a.docx");
    expect(data.blocks).toEqual([]);
  });

  test("the main part is the one the package's root says, wherever it sits", async () => {
    const bytes = zipOf({
      "_rels/.rels": '<Relationships><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/word/main2.xml"/></Relationships>',
      "word/main2.xml": `<w:document><w:body>${p(r("elsewhere"))}</w:body></w:document>`,
    });
    expect(text(paras(await parseDocPreview(bytes, "a.docx"))[0])).toBe("elsewhere");
  });
});
