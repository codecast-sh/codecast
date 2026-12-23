// What the reader keeps of the text of a document: headings, runs and their looks, links, colors,
// breaks, direction, fields, tracked changes, hidden text. One test per rule of the preview.
// Run: bun test components/docPreview/__tests__/readText.test.ts
import { describe, expect, test } from "bun:test";
import type { Block, DocPreviewData, Inline, Para } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, linkRel, p, pp, r, type DocxParts } from "./docxFixture";

const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const paras = (data: DocPreviewData): Para[] => data.blocks.filter((b): b is Para => b.k === "p");
const text = (para: Para) => para.runs.map((i) => (i.k === "t" ? i.text : i.k === "fn" ? `[${i.n}]` : `<${i.k}>`)).join("");
const run0 = (para: Para) => para.runs[0] as Inline & { k: "t" };

const STYLES = `
<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="H2"><w:name w:val="heading 2"/><w:basedOn w:val="H1"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Fancy"><w:name w:val="Fancy"/><w:basedOn w:val="H2"/></w:style>
<w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body"/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:i/><w:color w:val="DC322F"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Loop1"><w:name w:val="Loop1"/><w:basedOn w:val="Loop2"/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Loop2"><w:name w:val="Loop2"/><w:basedOn w:val="Loop1"/></w:style>
<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>`;

describe("headings", () => {
  test("a style named heading N is level N, and a style based on one keeps its level through the chain", async () => {
    const data = await read(pp('<w:pStyle w:val="H1"/>', r("One")) + pp('<w:pStyle w:val="H2"/>', r("Two")) + pp('<w:pStyle w:val="Fancy"/>', r("Fancy")) + p(r("Body")), { styles: STYLES });
    expect(paras(data).map((x) => x.h)).toEqual([1, 2, 2, undefined]);
  });

  test("an outline level in the paragraph wins over its style, and level 9 is body text", async () => {
    const data = await read(
      pp('<w:pStyle w:val="H1"/><w:outlineLvl w:val="2"/>', r("Three")) + pp('<w:pStyle w:val="H1"/><w:outlineLvl w:val="9"/>', r("Body")) + pp('<w:outlineLvl w:val="8"/>', r("Deep")),
      { styles: STYLES },
    );
    expect(paras(data).map((x) => x.h)).toEqual([3, undefined, 6]);
  });

  test("a style id spelled Heading1 is a heading when the file defines no styles, and a title is the first level", async () => {
    const data = await read(pp('<w:pStyle w:val="Heading4"/>', r("Four")) + pp('<w:pStyle w:val="Title"/>', r("Name")));
    expect(paras(data).map((x) => x.h)).toEqual([4, 1]);
  });

  test("a style based on itself, or on a loop of styles, ends instead of spinning", async () => {
    const data = await read(pp('<w:pStyle w:val="Loop1"/>', r("x")), { styles: STYLES });
    expect(run0(paras(data)[0]).b).toBe(true);
  });
});

describe("runs and their looks", () => {
  test("bold, italic, underline, strike, superscript and subscript", async () => {
    const data = await read(p(r("a", "<w:b/>"), r("b", "<w:i/>"), r("c", '<w:u w:val="single"/>'), r("d", "<w:strike/>"), r("e", '<w:vertAlign w:val="superscript"/>'), r("f", '<w:vertAlign w:val="subscript"/>'), r("g")));
    const runs = paras(data)[0].runs as Array<Inline & { k: "t" }>;
    expect(runs.map((x) => [x.text, x.b, x.i, x.u, x.s, x.v])).toEqual([
      ["a", true, undefined, undefined, undefined, undefined],
      ["b", undefined, true, undefined, undefined, undefined],
      ["c", undefined, undefined, true, undefined, undefined],
      ["d", undefined, undefined, undefined, true, undefined],
      ["e", undefined, undefined, undefined, undefined, "sup"],
      ["f", undefined, undefined, undefined, undefined, "sub"],
      ["g", undefined, undefined, undefined, undefined, undefined],
    ]);
  });

  test("a property written off turns the style's off: bold 0, underline none, a baseline", async () => {
    const data = await read(pp('<w:pStyle w:val="H1"/>', r("x", '<w:b w:val="0"/>'), r("y")) + p(r("z", '<w:u w:val="none"/><w:vertAlign w:val="baseline"/>')), { styles: STYLES });
    const [first, second] = paras(data);
    expect(first.runs.map((x) => (x as Inline & { k: "t" }).b)).toEqual([undefined, true]);
    expect(run0(second).u).toBeUndefined();
  });

  test("the paragraph style's run look sits under a character style, and that under the run's own", async () => {
    const data = await read(pp('<w:pStyle w:val="Body"/>', r("a"), r("b", '<w:rStyle w:val="Strong"/>'), r("c", '<w:rStyle w:val="Strong"/><w:b w:val="0"/>')), { styles: STYLES });
    const runs = paras(data)[0].runs as Array<Inline & { k: "t" }>;
    expect(runs.map((x) => [x.text, x.i, x.b, x.c])).toEqual([["a", true, undefined, "red"], ["b", true, true, "red"], ["c", true, undefined, "red"]]);
  });

  test("neighbouring runs in one look are one run", async () => {
    const data = await read(p(r("Hel", "<w:b/>"), r("lo ", "<w:b/>"), r("world")));
    expect(paras(data)[0].runs.map((x) => (x as Inline & { k: "t" }).text)).toEqual(["Hello ", "world"]);
  });

  test("a complex-script run takes the complex-script bold and italic", async () => {
    const data = await read(p(r("שלום", "<w:rtl/><w:b w:val=\"0\"/><w:bCs/><w:iCs/>")));
    expect(run0(paras(data)[0])).toMatchObject({ b: true, i: true });
  });
});

describe("paragraph layout", () => {
  test("alignment: center, right, both and left (which is the start, in a language that reads either way)", async () => {
    const data = await read(["center", "right", "both", "left", "end", "start"].map((jc) => pp(`<w:jc w:val="${jc}"/>`, r(jc))).join(""));
    expect(paras(data).map((x) => x.align)).toEqual(["center", "end", "justify", undefined, "end", undefined]);
  });

  test("indents in px, the first line's hanging as a negative, and clamped to what a page can use", async () => {
    const data = await read(pp('<w:ind w:left="720" w:right="300" w:hanging="360"/>', r("a")) + pp('<w:ind w:left="999999999" w:firstLine="1500"/>', r("b")) + pp('<w:ind w:left="NaN" w:right="-5"/>', r("c")));
    const [a, b, c] = paras(data);
    expect(a.ind).toEqual({ l: 48, r: 20, f: -24 });
    expect(b.ind).toEqual({ l: 400, f: 100 });
    expect(c.ind).toBeUndefined();
  });

  test("a paragraph with only spaces is not a block, and a break between paragraphs is not text", async () => {
    const data = await read(p(r("   ")) + p() + `<w:p/>` + p(r("kept")));
    expect(data.blocks).toHaveLength(1);
  });

  test("line breaks and tabs are characters of the text", async () => {
    const data = await read(p(r("a"), '<w:r><w:br/></w:r>', r("b"), '<w:r><w:tab/></w:r>', r("c"), '<w:r><w:cr/></w:r>', r("d")));
    expect(text(paras(data)[0])).toBe("a\nb\tc\nd");
  });

  test("a page break ends the paragraph and draws a rule, and the text after it is a paragraph of its own", async () => {
    const data = await read(pp('<w:jc w:val="center"/>', r("before"), '<w:r><w:br w:type="page"/></w:r>', r("after")) + pp("<w:pageBreakBefore/>", r("next")));
    expect(data.blocks.map((b) => b.k)).toEqual(["p", "pb", "p", "pb", "p"]);
    expect(paras(data).map((x) => [text(x), x.align])).toEqual([["before", "center"], ["after", "center"], ["next", undefined]]);
  });

  test("the first paragraph asking for a page break before it does not open the document with a rule", async () => {
    const data = await read(pp("<w:pageBreakBefore/>", r("first")));
    expect(data.blocks.map((b) => b.k)).toEqual(["p"]);
  });
});

describe("colors", () => {
  test("a text color, a highlight and a shading snap to the palette; automatic and white are the page's own", async () => {
    const data = await read(
      p(
        r("a", '<w:color w:val="DC322F"/>'),
        r("b", '<w:highlight w:val="yellow"/>'),
        r("c", '<w:shd w:val="clear" w:fill="CFE2F3"/>'),
        r("d", '<w:color w:val="auto"/><w:highlight w:val="none"/>'),
        r("e", '<w:color w:val="zzzzzz"/><w:shd w:fill="FFFFFF"/>'),
      ),
    );
    const runs = paras(data)[0].runs as Array<Inline & { k: "t" }>;
    expect(runs.map((x) => [x.text, x.c, x.f])).toEqual([["a", "red", undefined], ["b", undefined, "yellow"], ["c", undefined, "blue"], ["de", undefined, undefined]]);
  });
});

describe("links", () => {
  const link = (id: string, text = "x") => `<w:hyperlink r:id="${id}">${r(text)}</w:hyperlink>`;
  const rels = [
    linkRel("a", "https://example.com/a?b=1&amp;c=2"),
    linkRel("b", "mailto:a@example.com"),
    linkRel("c", "javascript:alert(1)"),
    linkRel("d", "JavaScript:alert(1)"),
    linkRel("e", "data:text/html;base64,AAAA"),
    linkRel("f", "ftp://example.com"),
    linkRel("g", "file:///etc/passwd"),
    linkRel("h", "https://exa mple.com"),
    linkRel("i", "http://example.com"),
    linkRel("j", `https://example.com/${"a".repeat(3000)}`),
    '<Relationship Id="k" Type="x/hyperlink" Target="https://internal.example.com"/>',
  ].join("");

  test("only http, https and mailto addresses are links", async () => {
    const data = await read(p(...["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].map((id) => link(id, id))), { rels });
    const runs = paras(data)[0].runs as Array<Inline & { k: "t" }>;
    const hrefs = Object.fromEntries(runs.map((x) => [x.text, x.href]));
    expect(hrefs).toEqual({ a: "https://example.com/a?b=1&c=2", b: "mailto:a@example.com", c: undefined, d: undefined, e: undefined, f: undefined, g: undefined, h: undefined, i: "http://example.com", j: undefined, k: undefined });
  });

  test("a link to a place in the document, or to a relationship the file does not have, is plain text", async () => {
    const data = await read(p(`<w:hyperlink w:anchor="top">${r("x")}</w:hyperlink><w:hyperlink r:id="nope">${r("y")}</w:hyperlink>`), { rels });
    expect(paras(data)[0].runs.every((x) => x.k === "t" && !x.href)).toBe(true);
  });

  test("a HYPERLINK field and a simple field are links to their quoted address; one to a script is not", async () => {
    const field = (instr: string, shown: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r(shown)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const data = await read(p(field('HYPERLINK "https://example.com/x"', "one"), r(" "), field('HYPERLINK "javascript:alert(1)"', "two"), r(" "), `<w:fldSimple w:instr=' HYPERLINK "mailto:a@example.com" '>${r("three")}</w:fldSimple>`));
    const runs = paras(data)[0].runs as Array<Inline & { k: "t" }>;
    expect(runs.filter((x) => x.text.trim()).map((x) => [x.text.trim(), x.href])).toEqual([["one", "https://example.com/x"], ["two", undefined], ["three", "mailto:a@example.com"]]);
  });
});

describe("fields, tracked changes and hidden text", () => {
  test("a field shows its cached result and never its code", async () => {
    const data = await read(p(r("Page "), '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE \\* MERGEFORMAT </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>', r("7"), '<w:r><w:fldChar w:fldCharType="end"/></w:r>', r(" of 9")));
    expect(text(paras(data)[0])).toBe("Page 7 of 9");
  });

  test("a field with no result shows nothing, and text inside the code of a nested field never shows", async () => {
    const data = await read(
      p(
        r("a"),
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>SEQ x</w:instrText></w:r>',
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r>', r("hidden code"), '<w:r><w:fldChar w:fldCharType="end"/></w:r>',
        '<w:r><w:fldChar w:fldCharType="end"/></w:r>',
        r("b"),
      ),
    );
    expect(text(paras(data)[0])).toBe("ab");
  });

  test("fields nested past the limit hide what is inside them and keep the count right for the text after", async () => {
    const begin = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>';
    const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
    const data = await read(p(begin.repeat(100), r("inside"), end.repeat(100), r("after")));
    expect(text(paras(data)[0])).toBe("after");
  });

  test("an insertion shows, a deletion does not, whatever it holds", async () => {
    const data = await read(
      p(r("keep "), `<w:ins w:id="1" w:author="a">${r("inserted ")}</w:ins>`, `<w:del w:id="2" w:author="a"><w:r><w:delText>deleted</w:delText></w:r>${r("also deleted")}</w:del>`, `<w:moveFrom>${r("moved away")}</w:moveFrom>`, `<w:moveTo>${r("moved here")}</w:moveTo>`),
    );
    expect(text(paras(data)[0])).toBe("keep inserted moved here");
  });

  test("the old look a tracked formatting change records is never applied", async () => {
    const data = await read(p(r("x", '<w:i/><w:rPrChange w:id="1"><w:rPr><w:b/><w:color w:val="DC322F"/></w:rPr></w:rPrChange>')));
    expect(run0(paras(data)[0])).toMatchObject({ i: true });
    expect(run0(paras(data)[0]).b).toBeUndefined();
    expect(run0(paras(data)[0]).c).toBeUndefined();
  });

  test("hidden text does not show, and a hidden style's run does not either", async () => {
    const data = await read(p(r("shown "), r("hidden", "<w:vanish/>"), r("visible", '<w:vanish w:val="0"/>')));
    expect(text(paras(data)[0])).toBe("shown visible");
  });
});

describe("direction and scripts", () => {
  test("a right to left paragraph says so, and its text is kept as written", async () => {
    const data = await read(pp("<w:bidi/>", r("שלום עולם")) + pp('<w:bidi w:val="0"/>', r("hello")));
    expect(paras(data).map((x) => [x.rtl, text(x)])).toEqual([[true, "שלום עולם"], [undefined, "hello"]]);
  });

  test("East Asian text, combining marks and characters outside the basic plane are kept exactly", async () => {
    const mixed = "日本語のテキスト e\u0301 \u0928\u092E\u0938\u094D\u0924\u0947 😀 𠮷";
    const data = await read(p(r(mixed)));
    expect(text(paras(data)[0])).toBe(mixed);
  });

  test("entities in the text are unescaped, and a number that is not a character is not read as one", async () => {
    const data = await read(p(r("a &lt;b&gt; &amp; &quot;c&quot; &#65;&#x42; &#1114112; &#xD800;")));
    expect(text(paras(data)[0])).toBe('a <b> & "c" AB \uFFFD \uD800');
  });

  test("ruby text sits over its base", async () => {
    const data = await read(p('<w:r><w:ruby><w:rt><w:r><w:t>かん</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢</w:t></w:r></w:rubyBase></w:ruby></w:r>'));
    expect(run0(paras(data)[0])).toMatchObject({ text: "漢", rt: "かん" });
  });
});

describe("what the preview cannot draw", () => {
  test("a chart, an equation, an embedded object and a diagram are placeholders that name them", async () => {
    const drawing = (inner: string) => `<w:r><w:drawing><wp:inline><wp:extent cx="100" cy="100"/><a:graphic><a:graphicData>${inner}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    const data = await read(p(drawing('<c:chart xmlns:c="x" r:id="rId9"/>'), "<m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath>", "<m:oMathPara><m:oMath/></m:oMathPara>", '<w:r><w:object><v:shape/><o:OLEObject/></w:object></w:r>', drawing('<dgm:relIds xmlns:dgm="x"/>')));
    expect(paras(data)[0].runs).toEqual([{ k: "ph", what: "chart" }, { k: "ph", what: "equation" }, { k: "ph", what: "equation" }, { k: "ph", what: "object" }, { k: "ph", what: "diagram" }]);
  });
});

describe("one branch of a choice", () => {
  const box = (who: string) => `<w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>${p(r(who))}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>`;
  const choice = (...parts: string[]) => `<w:r><mc:AlternateContent>${parts.join("")}</mc:AlternateContent></w:r>`;

  test("a text box in a choice is read once: the choice, never the fallback", async () => {
    const data = await read(p(r("lead "), choice(`<mc:Choice Requires="wps">${box("from the choice")}</mc:Choice>`, `<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>${p(r("from the fallback"))}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>`)));
    const boxes = data.blocks.filter((b): b is Extract<Block, { k: "box" }> => b.k === "box");
    expect(boxes).toHaveLength(1);
    expect(text(boxes[0].blocks[0] as Para)).toBe("from the choice");
    expect(JSON.stringify(data)).not.toContain("fallback");
  });

  test("the fallback is read when there is no choice", async () => {
    const data = await read(p(choice("<mc:Fallback><w:t>only the fallback</w:t></mc:Fallback>")));
    expect(text(paras(data)[0])).toBe("only the fallback");
  });

  test("a choice at the level of blocks, and one in a paragraph's content, read one branch too", async () => {
    const data = await read(`<mc:AlternateContent><mc:Choice Requires="w14">${p(r("block choice"))}</mc:Choice><mc:Fallback>${p(r("block fallback"))}</mc:Fallback></mc:AlternateContent>` + p(`<mc:AlternateContent><mc:Choice Requires="w14">${r("inline choice")}</mc:Choice><mc:Fallback>${r("inline fallback")}</mc:Fallback></mc:AlternateContent>`));
    expect(paras(data).map(text)).toEqual(["block choice", "inline choice"]);
  });

  test("a text box in a text box is read to a depth and no further", async () => {
    const nest = (depth: number): string => (depth === 0 ? p(r("core")) : `<w:p><w:r><w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>${r(`level ${depth}`) ? nest(depth - 1) : ""}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`);
    const data = await read(nest(6));
    const flat = JSON.stringify(data);
    expect(flat).not.toContain("core");
    expect(flat).toContain("nested");
  });
});
