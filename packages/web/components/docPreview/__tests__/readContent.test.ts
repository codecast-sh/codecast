// Content the reader used to get wrong in ordinary documents, one test per rule, each with its twin that shows what the rule leaves alone.
// Run: bun test components/docPreview/__tests__/readContent.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { SheetFileError } from "../../sheets/xlsxZip";
import { DOC_PREVIEW_MAX_CELLS, DOC_PREVIEW_MAX_COLS, DOC_PREVIEW_MAX_SIDE_EVENTS, DOC_PREVIEW_ZIP } from "../limits";
import type { Block, DocPreviewData, Inline, Para } from "../model";
import { parseDocPreview } from "../parse";
import { paraStyle } from "../layout";
import { NS, docxOf, docxWithBody, gifFramed, gifOf, imageRel, p, picture, pngOf, pp, r, tbl, tc, tr, webpFramed, webpOf, type DocxParts } from "./docxFixture";

setDefaultTimeout(60_000);
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const paras = (data: DocPreviewData): Para[] => data.blocks.filter((b): b is Para => b.k === "p");
const text = (para: Para) => para.runs.map((i) => (i.k === "t" ? i.text : i.k === "fn" ? `[${i.n}]` : `<${i.k}>`)).join("");
const flat = (data: DocPreviewData) => data.blocks.map((b) => (b.k === "p" ? text(b) : `{${b.k}}`));
const items = (data: DocPreviewData): Inline[] => data.blocks.flatMap((b) => (b.k === "p" ? b.runs : []));
const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (e) {
    return e instanceof SheetFileError ? e.code : "other";
  }
  return "none";
};

describe("alternate content", () => {
  const choice = (requires: string, inner: string) => `<mc:Choice Requires="${requires}">${inner}</mc:Choice>`;
  const alt = (...parts: string[]) => `<mc:AlternateContent>${parts.join("")}</mc:AlternateContent>`;

  test("the first choice that asks for nothing the reader cannot draw is the one read, and no other branch", async () => {
    const data = await read(p(alt(choice("wps", r("one")), choice("wpg", r("two")), `<mc:Fallback>${r("fallback")}</mc:Fallback>`)));
    expect(flat(data)).toEqual(["one"]);
  });

  test("a choice that needs a 3D model gives way to the next choice, and to the fallback picture when none is left", async () => {
    const needs3d = choice("am3d", r("model"));
    expect(flat(await read(p(alt(needs3d, choice("wps", r("second")), `<mc:Fallback>${r("fb")}</mc:Fallback>`))))).toEqual(["second"]);
    const data = await read(p(alt(needs3d, `<mc:Fallback>${picture("rId9", "fallback picture")}</mc:Fallback>`)), {
      rels: imageRel("rId9", "media/a.png"),
      parts: { "word/media/a.png": { body: pngOf(4, 4), method: 0 } },
    });
    expect(items(data).map((i) => i.k)).toEqual(["img"]);
    expect(data.images.length).toBe(1);
  });

  test("a choice in a table cell or between blocks is read the same way", async () => {
    const data = await read(alt(choice("w14", p(r("block one"))), `<mc:Fallback>${p(r("block two"))}</mc:Fallback>`));
    expect(flat(data)).toEqual(["block one"]);
  });
});

describe("white space", () => {
  test("only the white space XML names is trimmed from a run that does not preserve it: a no-break and an ideographic space are text", async () => {
    const data = await read(p("<w:r><w:t>\u00a0 a\u3000</w:t></w:r>") + p("<w:r><w:t>\n  b\t</w:t></w:r>"));
    expect(flat(data)).toEqual(["\u00a0 a\u3000", "b"]);
  });

  test("a run of a million spaces and one letter is trimmed in a moment", async () => {
    const t0 = performance.now();
    const data = await read(p(`<w:r><w:t>${" ".repeat(1_000_000)}x${" ".repeat(1_000_000)}</w:t></w:r>`));
    expect(flat(data)).toEqual(["x"]);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});

describe("lists", () => {
  const NUM = `
<w:abstractNum w:abstractNumId="0">
  <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="\u2022"/></w:lvl>
  <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/></w:lvl>
</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const item = (level: number, label: string) => pp(`<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`, r(label));

  test("a numbered sublist starts over at 1 under each new bullet", async () => {
    const data = await read(item(0, "a") + item(1, "x") + item(1, "y") + item(0, "b") + item(1, "z"), { numbering: NUM });
    expect(paras(data).map((x) => x.list?.label)).toEqual(["\u2022", "1.", "2.", "\u2022", "1."]);
  });
});

describe("page breaks", () => {
  test("a break at the start of a heading comes before it and leaves it a heading", async () => {
    const styles = `<w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/></w:style>`;
    const data = await read(p(r("before")) + pp('<w:pStyle w:val="H1"/>', '<w:r><w:br w:type="page"/></w:r>' + r("Chapter")), { styles });
    expect(data.blocks.map((b) => b.k)).toEqual(["p", "pb", "p"]);
    expect((data.blocks[2] as Para).h).toBe(1);
    expect(text(data.blocks[2] as Para)).toBe("Chapter");
  });

  test("a break at the start of a numbered heading comes before it, and the heading keeps its number and its text", async () => {
    const styles = `<w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/></w:style>`;
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const numPr = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>';
    const data = await read(p(r("before")) + pp('<w:pStyle w:val="H1"/>' + numPr, '<w:r><w:br w:type="page"/></w:r>' + r("Second chapter")), { styles, numbering });
    expect(data.blocks.map((b) => b.k)).toEqual(["p", "pb", "p"]);
    expect((data.blocks[2] as Para).h).toBe(1);
    expect(text(data.blocks[2] as Para)).toBe("1. Second chapter");
    // And one that has its text first still ends the paragraph there.
    const after = await read(pp('<w:pStyle w:val="H1"/>' + numPr, r("One") + '<w:r><w:br w:type="page"/></w:r>' + r("two")), { styles, numbering });
    expect(after.blocks.map((b) => b.k)).toEqual(["p", "pb", "p"]);
    expect(text(after.blocks[0] as Para)).toBe("1. One");
  });

  test("a break at the start of a list item comes before it and leaves its number", async () => {
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const data = await read(pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', '<w:r><w:br w:type="page"/></w:r>' + r("item")), { numbering });
    expect(data.blocks.map((b) => b.k)).toEqual(["pb", "p"]);
    expect((data.blocks[1] as Para).list?.label).toBe("1.");
  });

  test("a break after text still ends the paragraph there, and what follows is a paragraph of its own", async () => {
    const data = await read(p(r("one") + '<w:r><w:br w:type="page"/></w:r>' + r("two")));
    expect(data.blocks.map((b) => b.k)).toEqual(["p", "pb", "p"]);
  });
});

describe("parts that are not UTF-8, or not a document", () => {
  const enc16 = (s: string, be = false) => {
    const out = new Uint8Array(2 + s.length * 2);
    out.set(be ? [0xfe, 0xff] : [0xff, 0xfe]);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (be) out.set([c >> 8, c & 255], 2 + i * 2);
      else out.set([c & 255, c >> 8], 2 + i * 2);
    }
    return out;
  };
  const doc = (inner: string) => `<?xml version="1.0"?><w:document ${NS}><w:body>${inner}</w:body></w:document>`;

  test("a part written in UTF-16, either order, is read by its byte order mark", async () => {
    for (const be of [false, true]) {
      const data = await parseDocPreview(docxWithBody({ body: enc16(doc(p(r("w\u00e4re \u4e2d\u6587"))), be), method: 8 }), "a.docx");
      expect(flat(data)).toEqual(["w\u00e4re \u4e2d\u6587"]);
    }
  });

  test("a side part in UTF-16 is read too", async () => {
    const styles = enc16(`<w:styles ${NS}><w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/></w:style></w:styles>`);
    const data = await parseDocPreview(docxOf(pp('<w:pStyle w:val="H1"/>', r("T")), { parts: { "word/styles.xml": styles }, rels: `<Relationship Id="rS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` }), "a.docx");
    expect(paras(data)[0].h).toBe(1);
  });

  test("a main part with no body is not a document that happens to be empty: the file is not a valid .docx", async () => {
    expect(await code(parseDocPreview(docxWithBody(`<w:document ${NS}><w:p><w:r><w:t>x</w:t></w:r></w:p></w:document>`), "a.docx"))).toBe("invalid");
    expect(await code(parseDocPreview(docxWithBody("this is not xml at all"), "a.docx"))).toBe("invalid");
  });

  test("a body with nothing in it is an empty document, which is a document", async () => {
    const data = await read("");
    expect(data.blocks).toEqual([]);
    expect(data.cut).toBe(false);
  });
});

describe("a side part that cannot be read costs the document its looks, never the document", () => {
  const STYLES_REL = `<Relationship Id="rS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  const FOOT_REL = `<Relationship Id="rF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>`;
  const styleDoc = pp('<w:pStyle w:val="H1"/>', r("Title")) + p(r("body"));

  test("styles that inflate past the cap cost the headings, and the document says it is cut", async () => {
    const styles = { body: `<w:styles ${NS}>${" ".repeat(DOC_PREVIEW_ZIP.entryBytes + 1)}</w:styles>`, method: 8 as const };
    const data = await parseDocPreview(docxOf(styleDoc, { rels: `<Relationship Id="rS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`, parts: { "word/styles.xml": styles } }), "a.docx");
    expect(flat(data)).toEqual(["Title", "body"]);
    expect(data.cut).toBe(true);
  });

  test("a styles part that is damaged, a numbering part past its caps and a damaged notes part are the same", async () => {
    const dmg = await read(styleDoc, { rels: STYLES_REL, parts: { "word/styles.xml": `<w:styles ${NS}><w:style w:styleId="H1" ` } });
    expect(flat(dmg)).toEqual(["Title", "body"]);
    expect(dmg.cut).toBe(true);
    const numbering = `<w:abstractNum w:abstractNumId="0">${"<a/>".repeat(DOC_PREVIEW_MAX_SIDE_EVENTS + 10)}</w:abstractNum>`;
    const num = await read(p(r("x")), { numbering });
    expect(flat(num)).toEqual(["x"]);
    expect(num.cut).toBe(true);
    const notes = await read(p(r("see") + '<w:r><w:footnoteReference w:id="2"/></w:r>'), { rels: FOOT_REL, parts: { "word/footnotes.xml": `<w:footnotes ${NS}><w:footnote w:id="2" ` } });
    expect(flat(notes)).toEqual(["see[1]"]);
    expect(notes.cut).toBe(true);
  });

  test("a document whose side parts are fine is not marked cut", async () => {
    const data = await read(styleDoc, { styles: `<w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/></w:style>` });
    expect(data.cut).toBe(false);
  });
});

describe("fields", () => {
  const mark = (type: string) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
  const instr = (s: string) => `<w:r><w:instrText>${s}</w:instrText></w:r>`;

  test("a field with an instruction that never ends hides nothing after its paragraph", async () => {
    const data = await read(p(r("a") + mark("begin") + instr(" TOC ") + r("lost")) + p(r("next paragraph")));
    expect(flat(data)).toEqual(["a", "next paragraph"]);
  });

  test("a field that ends inside a deletion ends, and the text after it shows", async () => {
    const data = await read(p(mark("begin") + instr(" PAGE ") + mark("separate") + r("3") + `<w:del>${mark("end")}</w:del>` + r(" after")));
    expect(flat(data)).toEqual(["3 after"]);
    const open = await read(p(`<w:del>${mark("begin")}${instr(" X ")}</w:del>` + mark("separate") + r("shown") + mark("end")));
    expect(flat(open)).toEqual(["shown"]);
  });

  test("the field marks inside a deletion count, so a deleted end closes its field and a deleted begin opens none to close", async () => {
    const link = `${mark("begin")}${instr(' HYPERLINK "https://example.com/" ')}${mark("separate")}`;
    const hrefs = (data: DocPreviewData) => Object.fromEntries(items(data).flatMap((i) => (i.k === "t" ? [[i.text, i.href]] : [])));
    // The end of the field is deleted: what follows is outside the link.
    const ended = await read(p(link + r("linked") + `<w:del>${mark("end")}</w:del>` + r(" free")));
    expect(hrefs(ended)).toEqual({ linked: "https://example.com/", " free": undefined });
    // A field begun and ended in deleted text must not close the link around it.
    const inner = await read(p(link + r("a") + `<w:del>${mark("begin")}${instr(" X ")}</w:del>` + mark("separate") + r("b") + mark("end") + r("c") + mark("end") + r(" free")));
    expect(hrefs(inner)).toEqual({ abc: "https://example.com/", " free": undefined });
  });

  test("a result runs across paragraphs, as Word's does", async () => {
    const data = await read(p(mark("begin") + instr(" X ") + mark("separate") + r("one")) + p(r("two") + mark("end")) + p(r("three")));
    expect(flat(data)).toEqual(["one", "two", "three"]);
  });
});

describe("indents", () => {
  const styleOf = (para: Para) => paraStyle(para) ?? {};

  test("an indent is a share of the width at most, never a fixed width", () => {
    const style = styleOf({ k: "p", runs: [], ind: { l: 300, r: 300, f: 100 } });
    expect(style.marginInlineStart).toBe("min(300px, 40%)");
    expect(style.marginInlineEnd).toBe("min(300px, 20%)");
    expect(style.textIndent).toBe("min(100px, 20%)");
  });

  test("a hanging first line hangs by the same share, so it never starts off the page", () => {
    expect(styleOf({ k: "p", runs: [], ind: { l: 300, f: -300 } }).textIndent).toBe("calc(-1 * min(300px, 40%))");
  });

  test("the reader never lets a first line hang further than the left indent", async () => {
    const data = await read(pp('<w:ind w:left="720" w:hanging="2880"/>', r("hung")));
    expect(paras(data)[0].ind).toEqual({ l: 48, f: -48 });
    const none = await read(pp('<w:ind w:hanging="2880"/>', r("hung")));
    expect(paras(none)[0].ind).toBeUndefined();
  });
});

describe("symbols", () => {
  test("a symbol of Wingdings or Symbol is the character it stands for, and any other a neutral mark", async () => {
    const sym = (font: string, ch: string) => `<w:r><w:sym w:font="${font}" w:char="${ch}"/></w:r>`;
    const data = await read(p(sym("Wingdings", "F0FC") + sym("Symbol", "F0B1") + sym("Wingdings", "F0FF") + sym("Arial", "00E9") + sym("Webdings", "F021")));
    expect(flat(data)).toEqual(["\u2713\u00b1\u25aa\u00e9\u25aa"]);
  });

  test("a symbol with no character is a neutral mark, not a hole in the text", async () => {
    expect(flat(await read(p(`<w:r><w:t>a</w:t><w:sym w:font="Wingdings"/><w:t>b</w:t></w:r>`)))).toEqual(["a\u25aab"]);
  });
});

describe("what a document says before any style does", () => {
  test("the default paragraph style and the document's defaults apply to a paragraph that names no style", async () => {
    const styles = `
<w:docDefaults><w:rPrDefault><w:rPr><w:i/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:jc w:val="center"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Plain"><w:name w:val="Plain"/></w:style>`;
    const data = await read(p(r("normal")) + pp('<w:pStyle w:val="Plain"/>', r("plain")), { styles });
    const [a, b] = paras(data);
    expect(a.align).toBe("center");
    expect(a.runs[0]).toMatchObject({ b: true, i: true });
    // A style that does not build on Normal gets the document's defaults but not Normal's own looks.
    expect(b.align).toBe("center");
    expect(b.runs[0]).toMatchObject({ i: true });
    expect((b.runs[0] as { b?: true }).b).toBeUndefined();
  });

  test("a document with no styles is plain", async () => {
    const data = await read(p(r("x")));
    expect(paras(data)[0].align).toBeUndefined();
  });
});

describe("numbering that points at another numbering", () => {
  test("a list that only names a numbering style takes the levels of the definition that is that style", async () => {
    const numbering = `
<w:abstractNum w:abstractNumId="0"><w:styleLink w:val="Outline"/><w:lvl w:ilvl="0"><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1)"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:numStyleLink w:val="Outline"/></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>`;
    const data = await read(pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', r("a")) + pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', r("b")), { numbering });
    expect(paras(data).map((x) => x.list?.label)).toEqual(["I)", "II)"]);
  });

  test("an override may hold a whole level of its own, and still start at a number of its own", async () => {
    const numbering = `
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/><w:lvl w:ilvl="0"><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="(%1)"/></w:lvl></w:lvlOverride></w:num>`;
    const data = await read(pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', r("a")) + pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', r("b")), { numbering });
    expect(paras(data).map((x) => x.list?.label)).toEqual(["(e)", "(f)"]);
  });
});

describe("how a part spells its names", () => {
  const WNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

  test("a part with another prefix for the same namespace reads the same (python-docx's ns0, a default namespace)", async () => {
    const ns0 = `<ns0:document xmlns:ns0="${WNS}"><ns0:body><ns0:p><ns0:r><ns0:t>spelled differently</ns0:t></ns0:r></ns0:p></ns0:body></ns0:document>`;
    expect(flat(await parseDocPreview(docxWithBody(ns0), "a.docx"))).toEqual(["spelled differently"]);
    const plain = `<document xmlns="${WNS}"><body><p><r><t>no prefix at all</t></r></p></body></document>`;
    expect(flat(await parseDocPreview(docxWithBody(plain), "a.docx"))).toEqual(["no prefix at all"]);
  });

  test("a strict document is read by its own namespaces", async () => {
    const strict = `<w:document xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main"><w:body><w:p><w:r><w:t>strict</w:t></w:r></w:p></w:body></w:document>`;
    expect(flat(await parseDocPreview(docxWithBody(strict), "a.docx"))).toEqual(["strict"]);
  });

  test("a prefix the reader does not know, bound to a namespace it does not know, is not mistaken for a document body", async () => {
    const other = `<x:document xmlns:x="urn:example:other"><x:body><x:p><x:r><x:t>no</x:t></x:r></x:p></x:body></x:document>`;
    expect(await code(parseDocPreview(docxWithBody(other), "a.docx"))).toBe("invalid");
  });
});

describe("a row a tracked change deleted", () => {
  const dead = (...cells: string[]) => `<w:tr><w:trPr><w:del w:id="1"/></w:trPr>${cells.join("")}</w:tr>`;
  const restart = '<w:vMerge w:val="restart"/>';
  const cellsOf = (data: DocPreviewData) => (data.blocks[0] as Extract<Block, { k: "table" }>).rows.map((row) => row.cells.map((c) => `${text(c.blocks[0] as Para)}${c.rowSpan ? `^${c.rowSpan}` : ""}`));

  test("does not lengthen the merge above it, so the rows after it keep their columns", async () => {
    const data = await read(tbl(tr(tc(p(r("A")), restart), tc(p(r("1")))) + dead(tc(p(r("gone")), "<w:vMerge/>"), tc(p(r("2")))) + tr(tc(p(r("B"))), tc(p(r("3"))))));
    expect(cellsOf(data)).toEqual([["A", "1"], ["B", "3"]]);
  });

  test("shows nothing of what it held, and a merge it began is not one the next row continues", async () => {
    const data = await read(tbl(tr(tc(p(r("X")), restart), tc(p(r("x")))) + dead(tc(p(r("gone")), restart), tc(p(r("y")))) + tr(tc(p(r("kept")), "<w:vMerge/>"), tc(p(r("z"))))));
    expect(cellsOf(data)).toEqual([["X", "x"], ["kept", "z"]]);
    expect(JSON.stringify(data)).not.toContain("gone");
  });

  test("lets a merge go on through it", async () => {
    const data = await read(tbl(tr(tc(p(r("A")), restart), tc(p(r("1")))) + dead(tc(p(r("gone")), "<w:vMerge/>"), tc(p(r("2")))) + tr(tc(p(), "<w:vMerge/>"), tc(p(r("3"))))));
    expect(cellsOf(data)).toEqual([["A^2", "1"], ["3"]]);
  });

  test("spends its cells as the others do, so a table of deleted rows is cut", async () => {
    const wide = dead(...Array.from({ length: DOC_PREVIEW_MAX_COLS }, () => tc(p())));
    const data = await read(tbl(tr(tc(p(r("kept")))) + wide.repeat(Math.ceil(DOC_PREVIEW_MAX_CELLS / DOC_PREVIEW_MAX_COLS) + 50)));
    expect(data.cut).toBe(true);
  });

  test("keeps the field marks in it, so a field that ends there ends", async () => {
    const link = '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://example.com/" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>';
    const data = await read(p(link + r("linked")) + `<w:tbl><w:tblPr/><w:tblGrid/>${dead(tc(p('<w:r><w:fldChar w:fldCharType="end"/></w:r>')))}</w:tbl>` + p(r("free")));
    const free = items(data).find((i) => i.k === "t" && i.text === "free");
    expect(free).toBeDefined();
    expect((free as { href?: string }).href).toBeUndefined();
  });
});

describe("a part that spells one namespace two ways", () => {
  const MAIN = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

  test("reads both spellings of its names and of its attributes, and never replaces the prefix it binds right", async () => {
    const body = `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>first</w:t></w:r></w:p><ns0:p><ns0:pPr><ns0:jc ns0:val="center"/></ns0:pPr><ns0:r><ns0:t>second</ns0:t></ns0:r></ns0:p><w:p><w:pPr><w:jc ns0:val="center"/></w:pPr><w:r><w:t>mixed</w:t></w:r></w:p>`;
    const xml = `<w:document xmlns:w="${MAIN}" xmlns:ns0="${MAIN}"><w:body>${body}</w:body></w:document>`;
    const data = await parseDocPreview(docxWithBody(xml), "a.docx");
    expect(paras(data).map((x) => [text(x), x.align])).toEqual([["first", "center"], ["second", "center"], ["mixed", "center"]]);
  });
});

describe("numbering styles that point nowhere", () => {
  test("are looked for once, however many paragraphs ask", async () => {
    const { Numbering } = await import("../numbering");
    const { Scanner } = await import("../../filePreview/xml");
    const filler = Array.from({ length: 300 }, (_, i) => `<w:abstractNum w:abstractNumId="${i + 1}"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>`).join("");
    const xml = `<w:numbering ${NS}><w:abstractNum w:abstractNumId="0"><w:numStyleLink w:val="Nowhere"/></w:abstractNum>${filler}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
    const numbering = Numbering.read(new Scanner(xml, { left: 1_000_000 }));
    let scans = 0;
    const abstracts = (numbering as unknown as { abstracts: Map<number, unknown> }).abstracts;
    const iterator = abstracts[Symbol.iterator].bind(abstracts);
    abstracts[Symbol.iterator] = () => (scans++, iterator());
    let resolutions = 0;
    const target = numbering as unknown as { resolveDefinition: (id: number) => unknown };
    const resolve = target.resolveDefinition.bind(numbering);
    target.resolveDefinition = (id) => (resolutions++, resolve(id));
    for (let i = 0; i < 2_000; i++) numbering.next(1, 0);
    expect(scans).toBeLessThanOrEqual(1);
    // A definition that resolves to nothing is remembered too.
    expect(resolutions).toBe(1);
  });
});

describe("small things", () => {
  test("a row a tracked change deleted is not a row", async () => {
    const data = await read(tbl(tr(tc(p(r("kept")))) + `<w:tr><w:trPr><w:del w:id="1"/></w:trPr>${tc(p(r("gone")))}</w:tr>`));
    const table = data.blocks[0] as Extract<Block, { k: "table" }>;
    expect(table.rows.length).toBe(1);
    expect(JSON.stringify(data)).not.toContain("gone");
  });

  test("text in a CDATA section is text, and a comment inside the text is not", async () => {
    const data = await read(p("<w:r><w:t><![CDATA[a < b & c]]></w:t></w:r>") + p("<w:r><w:t>one<!-- hidden -->two</w:t></w:r>"));
    expect(flat(data)).toEqual(["a < b & c", "onetwo"]);
  });

  test("an image whose relationship target is percent-encoded is found in the zip by its decoded name", async () => {
    const data = await read(p(picture("rId9")), { rels: imageRel("rId9", "media/my%20picture.png"), parts: { "word/media/my picture.png": { body: pngOf(3, 3), method: 0 } } });
    expect(data.images.length).toBe(1);
    expect(items(data)[0].k).toBe("img");
  });

  test("a target that is not valid percent-encoding is looked up as written", async () => {
    const data = await read(p(picture("rId9")), { rels: imageRel("rId9", "media/100%.png"), parts: { "word/media/100%.png": { body: pngOf(3, 3), method: 0 } } });
    expect(data.images.length).toBe(1);
  });
});

describe("the pixels of an image the browser will decode", () => {
  const with_ = async (bytes: Uint8Array, name: string) => {
    const data = await read(p(picture("rId9")), { rels: imageRel("rId9", `media/${name}`), parts: { [`word/media/${name}`]: { body: bytes, method: 0 } } });
    return { data, what: items(data).map((i) => (i.k === "ph" ? i.what : i.k)) };
  };

  test("a GIF is as large as its largest frame, whatever its screen says", async () => {
    expect((await with_(gifFramed(10, 10, 20_000, 20_000), "a.gif")).what).toEqual(["tooLarge"]);
    expect((await with_(gifOf(20_000, 20_000), "a.gif")).what).toEqual(["tooLarge"]);
    const ok = await with_(gifFramed(10, 10, 30, 20), "a.gif");
    expect(ok.what).toEqual(["img"]);
    expect(ok.data.images[0]).toMatchObject({ w: 30, h: 20 });
  });

  test("a frame is as far out as its offset and its size reach: a 1 by 1 frame at the far corner is a 20,000 by 20,000 picture", async () => {
    expect((await with_(gifFramed(10, 10, 1, 1, [19_999, 19_999]), "a.gif")).what).toEqual(["tooLarge"]);
    expect((await with_(gifFramed(10, 10, 1, 1, [100, 100]), "a.gif")).what).toEqual(["img"]);
    expect((await with_(webpFramed(10, 10, 1, 1, [16_000, 16_000]), "a.webp")).what).toEqual(["tooLarge"]);
    expect((await with_(webpFramed(10, 10, 1, 1, [100, 100]), "a.webp")).what).toEqual(["img"]);
  });

  test("a frame behind any number of empty blocks is found: the walk goes to the end of the bytes", async () => {
    expect((await with_(gifFramed(10, 10, 20_000, 20_000, [0, 0], 5_000), "a.gif")).what).toEqual(["tooLarge"]);
    expect((await with_(webpFramed(10, 10, 16_000, 16_000, [0, 0], 5_000), "a.webp")).what).toEqual(["tooLarge"]);
  });

  test("an animated WebP is as large as its largest frame, whatever its canvas says", async () => {
    expect((await with_(webpFramed(10, 10, 16_000, 16_000), "a.webp")).what).toEqual(["tooLarge"]);
    expect((await with_(webpOf(16_000, 16_000), "a.webp")).what).toEqual(["tooLarge"]);
    const ok = await with_(webpFramed(40, 40, 30, 20), "a.webp");
    expect(ok.what).toEqual(["img"]);
    expect(ok.data.images[0]).toMatchObject({ w: 40, h: 40 });
  });
});
