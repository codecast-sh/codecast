// Documents built in code for tests, the screenshots and the measurements: a rich one that has one of
// everything the preview draws, and a long ordinary one.
import { deflateSync } from "node:zlib";
import { docxOf, imageRel, linkRel, p, pp, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

/** A PNG a browser decodes: a diagonal gradient, so a screenshot shows the image is drawn. */
export function gradientPng(w: number, h: number): Uint8Array {
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = Math.round((x / w) * 220) + 20;
      raw[row + 2 + x * 3] = Math.round((y / h) * 160) + 40;
      raw[row + 3 + x * 3] = 200 - Math.round(((x + y) / (w + h)) * 120);
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const body = new Uint8Array(4 + data.length);
    body.set([...type].map((c) => c.charCodeAt(0)));
    body.set(data, 4);
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(body, 4);
    view.setUint32(8 + data.length, Bun.hash.crc32(body) >>> 0);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, w);
  view.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))];
  const png = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}

const STYLES = `
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>`;

const lvl = (ilvl: number, fmt: string, text: string) => `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/></w:lvl>`;
const NUMBERING =
  `<w:abstractNum w:abstractNumId="0">${lvl(0, "bullet", "\uF0B7")}${lvl(1, "bullet", "o")}</w:abstractNum>` +
  `<w:abstractNum w:abstractNumId="1">${lvl(0, "decimal", "%1.")}${lvl(1, "lowerLetter", "%2)")}</w:abstractNum>` +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>';

const style = (id: string, ...runs: string[]) => pp(`<w:pStyle w:val="${id}"/>`, ...runs);
const item = (numId: number, ilvl: number, ...runs: string[]) => pp(`<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`, ...runs);
const note = (id: number, text: string) => `<w:footnote w:id="${id}">${p("<w:r><w:footnoteRef/></w:r>", r(` ${text}`))}</w:footnote>`;

/** A document with one of everything the preview draws. */
export function richDocx(): Uint8Array {
  const body = [
    style("Title", r("Quarterly review")),
    p(r("Prepared for the product team. ", "<w:i/>"), r("Draft", "<w:b/><w:color w:val=\"DC322F\"/>")),
    style("Heading1", r("Summary")),
    p(
      r("Revenue grew "),
      r("twelve percent", "<w:b/>"),
      r(", driven by "),
      r("renewals", "<w:i/>"),
      r(" and a "),
      r("new tier", '<w:u w:val="single"/>'),
      r(". Costs for the "),
      r("old plan", "<w:strike/>"),
      r(" fell. See "),
      '<w:hyperlink r:id="rIdLink"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>the dashboard</w:t></w:r></w:hyperlink>',
      r(" or the "),
      r("highlighted", '<w:highlight w:val="yellow"/>'),
      r(" figure, H"),
      r("2", '<w:vertAlign w:val="subscript"/>'),
      r("O and x"),
      r("2", '<w:vertAlign w:val="superscript"/>'),
      r(" for the maths."),
      '<w:r><w:footnoteReference w:id="1"/></w:r>',
    ),
    style("Heading2", r("Goals for next quarter")),
    item(1, 0, r("Ship the document preview")),
    item(1, 1, r("Word files, read on the device")),
    item(1, 1, r("Nothing is fetched")),
    item(1, 0, r("Keep the main bundle small")),
    item(2, 0, r("Measure the long documents")),
    item(2, 1, r("Two hundred pages")),
    item(2, 1, r("A table of ten thousand cells")),
    item(2, 0, r("Write it down")),
    style("Heading2", r("Numbers")),
    tbl(
      `<w:tr><w:trPr><w:tblHeader/></w:trPr>${tc(p(r("Region", "<w:b/>")))}${tc(p(r("Q1", "<w:b/>")))}${tc(p(r("Q2", "<w:b/>")))}${tc(p(r("Change", "<w:b/>")))}</w:tr>`,
      tr(tc(p(r("North"))), tc(p(r("1,204"))), tc(p(r("1,380"))), tc(p(r("+14.6%")), '<w:shd w:val="clear" w:fill="D9EAD3"/>')),
      tr(tc(p(r("South"))), tc(p(r("980"))), tc(p(r("1,015"))), tc(p(r("+3.6%")), '<w:shd w:val="clear" w:fill="D9EAD3"/>')),
      tr(tc(p(r("Overseas")), '<w:vMerge w:val="restart"/>'), tc(p(r("410"))), tc(p(r("388"))), tc(p(r("-5.4%")), '<w:shd w:val="clear" w:fill="F4CCCC"/>')),
      tr(tc(p(), "<w:vMerge/>"), tc(p(r("Total, all regions")), '<w:gridSpan w:val="3"/>')),
    ),
    p(),
    style("Heading3", r("A picture")),
    p('<w:r><w:drawing><wp:inline><wp:extent cx="3810000" cy="1905000"/><wp:docPr id="1" name="Chart" descr="A gradient standing in for a chart"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdPng"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'),
    style("Heading3", r("Other scripts")),
    pp('<w:bidi/><w:jc w:val="left"/>', r("هذا فقرة بالعربية تُقرأ من اليمين إلى اليسار، مع بعض الأرقام 123 داخل النص.")),
    pp("<w:bidi/>", r("זוהי פסקה בעברית שנכתבת מימין לשמאל.")),
    p(r("日本語の文章もそのまま表示されます。中文段落也一样,按原样显示。한국어 문장도 마찬가지입니다.")),
    p(r("Combining marks: e\u0301 a\u0308 \u0928\u092E\u0938\u094D\u0924\u0947, and an emoji 😀.")),
    p(r("An equation sits here: "), "<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>", r(", and a text box follows.")),
    '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>' +
      p(r("Note in a box: the numbers above are estimates.", "<w:i/>")) +
      "</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:t>fallback</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>",
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
    style("Heading1", r("Appendix")),
    p(r("The second page begins here."), '<w:r><w:footnoteReference w:id="2"/></w:r>'),
  ].join("");
  const extra: DocxParts = {
    styles: STYLES + '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="268BD2"/><w:u w:val="single"/></w:rPr></w:style>',
    numbering: NUMBERING,
    footnotes: `<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>${note(1, "Figures are in thousands of euros.")}${note(2, "Appendix tables are in the data room.")}`,
    rels: linkRel("rIdLink", "https://example.com/dashboard") + imageRel("rIdPng", "media/chart.png"),
    parts: { "word/media/chart.png": { body: gradientPng(240, 120), method: 0 } },
  };
  return docxOf(body, extra);
}

/** An ordinary document of about `pages` pages: headings, paragraphs of mixed runs, bulleted lists, a table every few pages. */
export function longDocx(pages: number): Uint8Array {
  const sentence = "The committee reviewed the proposal and noted that the schedule depends on two open questions about funding. ";
  const out: string[] = [];
  for (let page = 0; page < pages; page++) {
    out.push(style("Heading1", r(`Section ${page + 1}`)));
    for (let k = 0; k < 6; k++) out.push(p(r(sentence.repeat(3)), r("Important. ", "<w:b/>"), r(sentence, "<w:i/>"), r(sentence)));
    out.push(item(1, 0, r("An item with a few words")), item(1, 0, r("Another item")), item(1, 1, r("A nested item")));
    if (page % 4 === 0) out.push(tbl(...Array.from({ length: 6 }, (_, row) => tr(...Array.from({ length: 5 }, (_, col) => tc(p(r(`r${row}c${col}`))))))));
  }
  return docxOf(out.join(""), { styles: STYLES, numbering: NUMBERING });
}
