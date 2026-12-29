// What the reader leaves out, and whether it says so. People trust this view for contracts and forms, so a document may not read
// wrongly without a word: whatever the reader does not draw is either on a short list of things that carry nothing a reader would
// miss, or it is a placeholder, or the page says "something is left out" with Download beside it.
// Run: bun test components/docPreview/__tests__/readOmitted.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { IGNORED_ELEMENTS } from "../ignored";
import type { Block, DocPreviewData, Para } from "../model";
import { parseDocPreview } from "../parse";
import { googleDocx, libreOfficeDocx, wordDocx } from "./docxApps";
import { NS, docxOf, p, r, tbl, tc, tr, type DocxParts } from "./docxFixture";
import { longDocx, richDocx } from "./sampleDoc";

setDefaultTimeout(60_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`;
const phs = (blocks: Block[]): string[] =>
  blocks.flatMap((b) => {
    if (b.k === "ph") return [b.what];
    if (b.k === "p") return b.runs.flatMap((i) => (i.k === "ph" ? [i.what] : []));
    if (b.k === "box") return phs(b.blocks);
    if (b.k === "table") return b.rows.flatMap((row) => row.cells.flatMap((c) => phs(c.blocks)));
    return [];
  });
const texts = (blocks: Block[]): string[] =>
  blocks.flatMap((b) => {
    if (b.k === "p") return [b.runs.map((i) => (i.k === "t" ? i.text : "")).join("")];
    if (b.k === "box") return texts(b.blocks);
    if (b.k === "table") return b.rows.flatMap((row) => row.cells.flatMap((c) => texts(c.blocks)));
    return [];
  });

describe("what a document holds that the reader cannot draw is announced", () => {
  test("an altChunk (text some converters write as HTML) is a placeholder, between paragraphs and alone", async () => {
    const between = await read(p(r("before")) + '<w:altChunk r:id="rId9"/>' + p(r("after")));
    expect(texts(between.blocks)).toEqual(["before", "after"]);
    expect(phs(between.blocks)).toEqual(["embedded"]);
    expect(between.blocks.map((b) => b.k)).toEqual(["p", "ph", "p"]);
    const alone = await read('<w:altChunk r:id="rId9"/>');
    expect(alone.blocks).toEqual([{ k: "ph", what: "embedded" }]);
  });

  test("an altChunk in a cell and a subDoc in a paragraph are placeholders too", async () => {
    const cell = await read(tbl(tr(tc('<w:altChunk r:id="rId9"/>' + p(r("kept"))))));
    expect(phs(cell.blocks)).toEqual(["embedded"]);
    const sub = await read(`<w:p>${r("see ")}<w:subDoc r:id="rId8"/></w:p>`);
    expect(phs(sub.blocks)).toEqual(["embedded"]);
  });

  test("ink (a handwritten signature) shows the picture the file carries for it", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
    // As Word writes it: the choice and its fallback sit in the run, each holding the drawing itself.
    const pict = '<w:drawing><wp:inline><wp:extent cx="95250" cy="95250"/><wp:docPr id="1" name="Sig" descr="signature"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>';
    const ink = '<w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingInk"><wpi:wpi/></a:graphicData></a:graphic></wp:inline></w:drawing>';
    const body = p(r("Signed: "), `<w:r><mc:AlternateContent><mc:Choice Requires="wpi">${ink}</mc:Choice><mc:Fallback>${pict}</mc:Fallback></mc:AlternateContent></w:r>`);
    const data = await read(body, { rels: rel("rId5", "image", "media/sig.png"), parts: { "word/media/sig.png": { body: png, method: 0 } } });
    const para = data.blocks[0] as Para;
    expect(para.runs.map((i) => i.k)).toEqual(["t", "img"]);
    expect(data.images).toHaveLength(1);
  });

  test("ink with no picture beside it is a placeholder, and a legacy control and a movie are too", async () => {
    const ink = '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingInk"><wpi:wpi/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
    expect(phs((await read(p(r("Signed: "), ink))).blocks)).toEqual(["ink"]);
    expect(phs((await read(p('<w:r><w:contentPart r:id="rId7"/></w:r>'))).blocks)).toEqual(["ink"]);
    expect(phs((await read(p('<w:r><w:control r:id="rId7" w:name="x"/></w:r>'))).blocks)).toEqual(["object"]);
  });
});

describe("an element the reader does not know is never dropped without a word", () => {
  const invented = "<w:inventedElement><w:t>words nobody reads</w:t></w:inventedElement>";
  const foreign = "<x:invented>words</x:invented>";
  const places: Array<[string, string]> = [
    ["the body", p(r("kept")) + invented],
    ["a table", tbl(tr(tc(p(r("kept")))) + invented)],
    ["a row", tbl(tr(invented + tc(p(r("kept")))))],
    ["a cell", tbl(tr(tc(p(r("kept")) + invented)))],
    ["a paragraph", `<w:p>${invented}${r("kept")}</w:p>`],
    ["a run", `<w:p><w:r>${invented}<w:t>kept</w:t></w:r></w:p>`],
    ["a hyperlink", `<w:p><w:hyperlink>${invented}${r("kept")}</w:hyperlink></w:p>`],
    ["a text box", `<w:p><w:r><w:drawing><w:txbxContent>${p(r("kept"))}${invented}</w:txbxContent></w:drawing></w:r></w:p>`],
    ["a text box's table cell", `<w:p><w:r><w:drawing><w:txbxContent>${tbl(tr(tc(p(r("kept")) + invented)))}</w:txbxContent></w:drawing></w:r></w:p>`],
    ["a simple field", `<w:p><w:fldSimple w:instr="MERGEFIELD x">${invented}${r("kept")}</w:fldSimple></w:p>`],
    ["a field between its marks", `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>MERGEFIELD x</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${invented}${r("kept")}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`],
    ["a content control", `<w:sdt><w:sdtContent>${p(r("kept"))}${invented}</w:sdtContent></w:sdt>`],
    ["a tracked insertion", `<w:p><w:ins w:id="1">${invented}${r("kept")}</w:ins></w:p>`],
    ["a note", p(r("see"), '<w:r><w:footnoteReference w:id="2"/></w:r>')],
  ];
  for (const [place, body] of places) {
    test(`an invented element in ${place} sets the notice`, async () => {
      const extra: DocxParts | undefined = place === "a note" ? { footnotes: `<w:footnote w:id="2"><w:p>${r("note")}</w:p>${invented}</w:footnote>` } : undefined;
      const data = await read(body, extra);
      expect(data.left).toContain("other");
      // What the reader does know is still read.
      expect(texts(data.blocks).join(" ") + texts(data.notes.flatMap((n) => n.blocks)).join(" ")).toMatch(/kept|note/);
    });
  }

  test("an element of another namespace is just as unknown", async () => {
    expect((await read(p(r("a")) + foreign)).left).toContain("other");
    expect((await read(`<w:p>${foreign}${r("a")}</w:p>`)).left).toContain("other");
  });

  test("a choice with no branch the reader can take sets the notice", async () => {
    const data = await read(p(r("a")) + `<mc:AlternateContent><mc:Choice Requires="am3d">${p(r("model"))}</mc:Choice></mc:AlternateContent>`);
    expect(data.left).toContain("other");
  });
});

describe("what the reader ignores on purpose does not set the notice", () => {
  test("every element on the list can sit in the body, a cell, a paragraph and a run", async () => {
    for (const name of IGNORED_ELEMENTS) {
      const el = `<${name}/>`;
      const body = [
        p(r("a")) + el,
        tbl(tr(el + tc(p(r("b")) + el)) + el),
        `<w:p>${el}${r("c")}</w:p>`,
        `<w:p><w:r>${el}<w:t>d</w:t></w:r></w:p>`,
      ].join("");
      const data = await read(body);
      expect({ name, left: data.left }).toEqual({ name, left: [] });
    }
  });

  test("so are properties, bookmarks, proofing marks, range marks, and what a tracked change deleted", async () => {
    const body =
      '<w:p><w:pPr><w:pStyle w:val="Normal"/><w:rPr><w:b/></w:rPr></w:pPr><w:bookmarkStart w:id="0" w:name="a"/><w:proofErr w:type="spellStart"/>' +
      '<w:commentRangeStart w:id="1"/><w:r><w:rPr><w:b/></w:rPr><w:lastRenderedPageBreak/><w:t>text</w:t></w:r><w:commentRangeEnd w:id="1"/>' +
      '<w:r><w:commentReference w:id="1"/></w:r><w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del><w:bookmarkEnd w:id="0"/></w:p>' +
      "<w:sectPr><w:pgSz w:w='11906'/></w:sectPr>";
    const data = await read(body);
    expect(data.left).toEqual([]);
    expect(texts(data.blocks)).toEqual(["text"]);
  });

  test("a document of every kind we have reads with no notice at all", async () => {
    for (const [name, bytes] of [
      ["rich", richDocx()],
      ["long", longDocx(12)],
      ["word", wordDocx()],
      ["google docs", googleDocx()],
      ["libreoffice", libreOfficeDocx()],
    ] as const) {
      const data = await parseDocPreview(bytes, `${name}.docx`);
      expect({ name, left: data.left, cut: data.cut }).toEqual({ name, left: [], cut: false });
    }
  });
});

describe("shapes", () => {
  const wsp = (inner = "") => `<w:r><w:drawing><wp:anchor><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr/>${inner}</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;

  test("a shape with no text is announced, one with text is a box and is not", async () => {
    expect((await read(p(r("a"), wsp()))).left).toContain("shapes");
    const boxed = await read(p(r("a"), wsp(`<wps:txbx><w:txbxContent>${p(r("in the box"))}</w:txbxContent></wps:txbx>`)));
    expect(boxed.left).toEqual([]);
    expect(boxed.blocks.map((b) => b.k)).toEqual(["p", "box"]);
  });

  test("a line drawn in old markup is a shape too, a text box in old markup is not, and a picture beside a shape does not hide it", async () => {
    expect((await read(p(r("a"), '<w:r><w:pict><v:line from="0,0" to="100,0"/></w:pict></w:r>'))).left).toContain("shapes");
    const textbox = "<w:r><w:pict><v:rect><v:textbox><w:txbxContent>" + p(r("t")) + "</w:txbxContent></v:textbox></v:rect></w:pict></w:r>";
    expect((await read(p(r("a"), textbox))).left).toEqual([]);
    const grouped = '<w:r><w:drawing><wp:anchor><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:wgp><wps:wsp><wps:spPr/></wps:wsp><pic:pic><pic:blipFill><a:blip r:embed="rIdNone"/></pic:blipFill></pic:pic></wpg:wgp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>';
    const data = await read(p(r("a"), grouped));
    expect(data.left).toContain("shapes");
    expect(phs(data.blocks)).toEqual(["image"]);
  });

  test("a kind of graphic the reader has no name for is announced even beside a picture it drew", async () => {
    const png = '<pic:pic><pic:blipFill><a:blip r:embed="rIdNone"/></pic:blipFill></pic:pic>';
    const odd = `<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://example.org/unknown">${png}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    expect((await read(p(r("a"), odd))).left).toContain("shapes");
    const known = `<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">${png}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    expect((await read(p(r("a"), known))).left).toEqual([]);
  });

  test("a drawing that holds nothing the reader knows is announced, and a group of boxes and pictures is not", async () => {
    const empty = '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData/></a:graphic></wp:inline></w:drawing></w:r>';
    expect((await read(p(r("a"), empty))).left).toContain("shapes");
    const text = (t: string) => `<wps:wsp><wps:txbx><w:txbxContent>${p(r(t))}</w:txbxContent></wps:txbx></wps:wsp>`;
    const group = `<w:r><w:drawing><wp:anchor><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:wgp>${text("one")}${text("two")}<pic:pic><pic:blipFill><a:blip r:embed="rIdNone"/></pic:blipFill></pic:pic></wpg:wgp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
    const data = await read(p(r("a"), group));
    expect(data.left).toEqual([]);
    expect(texts(data.blocks).join(" ")).toContain("one");
  });

  test("a line of the old markup beside a picture is announced, and a text box of it is not", async () => {
    const png = '<w:r><w:pict><v:shape><v:imagedata r:id="rIdNone"/></v:shape><v:line from="0,0" to="1,1"/></w:pict></w:r>';
    expect((await read(p(r("a"), png))).left).toContain("shapes");
    const plain = '<w:r><w:pict><v:shape><v:imagedata r:id="rIdNone"/></v:shape></w:pict></w:r>';
    expect((await read(p(r("a"), plain))).left).toEqual([]);
  });

  test("a drawing with something the reader has no name for is announced", async () => {
    const odd = '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://example.org/unknown"><a:thing/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
    expect((await read(p(r("a"), odd))).left).toContain("shapes");
  });
});

describe("headers, footers and comments", () => {
  const header = (xml: string, type = "header", n = 1) => ({ rels: rel(`rIdH${n}`, type, `${type}${n}.xml`), parts: { [`word/${type}${n}.xml`]: `<w:${type === "header" ? "hdr" : "ftr"} ${NS}>${xml}</w:${type === "header" ? "hdr" : "ftr"}>` } });
  const sect = (type: string, n = 1) => `<w:sectPr><w:${type}Reference w:type="default" r:id="rIdH${n}"/></w:sectPr>`;

  test("a header with words, and a footer with words, are announced by name", async () => {
    const h = await read(p(r("body")) + sect("header"), header(p(r("DRAFT NOT FOR SIGNATURE"))));
    expect(h.left).toEqual(["headers"]);
    const f = await read(p(r("body")) + sect("footer"), header(p(r("Confidential")), "footer"));
    expect(f.left).toEqual(["footers"]);
  });

  test("a header with a picture is announced", async () => {
    const logo = '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="100" cy="100"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdX"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
    expect((await read(p(r("body")), header(logo))).left).toEqual(["headers"]);
  });

  test("an empty header, and one that holds only a page number, are not something missed", async () => {
    expect((await read(p(r("body")), header("<w:p/>"))).left).toEqual([]);
    expect((await read(p(r("body")), header(p("   ")))).left).toEqual([]);
    const number = '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
    expect((await read(p(r("body")), header(number, "footer"))).left).toEqual([]);
    const page = `<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:fldSimple w:instr="NUMPAGES"><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p>`;
    // The words around the number are text, and text is something missed.
    expect((await read(p(r("body")), header(page, "footer"))).left).toEqual(["footers"]);
    const bare = `<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>`;
    expect((await read(p(r("body")), header(bare, "footer"))).left).toEqual([]);
  });

  test("a header with only blanks is not something missed, and a part that is damaged is", async () => {
    expect((await read(p(r("body")), header(p(r("   "))))).left).toEqual([]);
    expect((await read(p(r("body")), header(p(r(""))))).left).toEqual([]);
    const broken = { rels: rel("rIdH1", "header", "header1.xml"), parts: { "word/header1.xml": `<w:hdr ${NS}><w:p><w:r w:x="` } };
    expect((await read(p(r("body")), broken)).left).toEqual(["headers"]);
  });

  test("more header parts than are looked into are announced without being read", async () => {
    const many = Array.from({ length: 30 }, (_, i) => header("<w:p/>", "header", i + 1));
    const data = await read(p(r("body")), { rels: many.map((m) => m.rels).join(""), parts: Object.assign({}, ...many.map((m) => m.parts)) });
    expect(data.left).toEqual(["headers"]);
  });

  test("a header that cannot be read is announced, not assumed empty", async () => {
    const data = await read(p(r("body")), { rels: rel("rIdH1", "header", "header1.xml"), parts: { "word/header1.xml": "<w:hdr><w:p>" } });
    expect(data.left).toContain("headers");
  });

  test("a comments part with a comment is announced, an empty one is not", async () => {
    const comments = (inner: string) => ({ rels: rel("rIdC", "comments", "comments.xml"), parts: { "word/comments.xml": `<w:comments ${NS}>${inner}</w:comments>` } });
    const body = p(r("body"), '<w:r><w:commentReference w:id="0"/></w:r>');
    expect((await read(body, comments(`<w:comment w:id="0" w:author="A">${p(r("Check this"))}</w:comment>`))).left).toEqual(["comments"]);
    expect((await read(p(r("body")), comments(""))).left).toEqual([]);
    // A comment with nothing in it is still a comment somebody made.
    expect((await read(body, comments('<w:comment w:id="0" w:author="A"><w:p/></w:comment>'))).left).toEqual(["comments"]);
  });

  test("headers and comments together are named together, in a fixed order", async () => {
    const h = header(p(r("DRAFT")));
    const data = await read(p(r("body")), {
      rels: h.rels + rel("rIdC", "comments", "comments.xml"),
      parts: { ...h.parts, "word/comments.xml": `<w:comments ${NS}><w:comment w:id="0">${p(r("x"))}</w:comment></w:comments>` },
    });
    expect(data.left).toEqual(["headers", "comments"]);
  });
});
