// Content that shows nothing is not content that holds nothing: a control whose text a tracked change deleted or a run hides still holds
// text, so the answer its properties keep is not printed beside it. And what the page cannot show is said: a field that ends with no
// result and an instruction a reader would have seen, a note the file does not hold, a header of only an equation.
// Run: bun test components/docPreview/__tests__/readHidden.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { DOC_PREVIEW_MAX_CHARS } from "../limits";
import type { Block, DocPreviewData, Para } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, p, pp, r, tbl, tc, tr, type DocxParts } from "./docxFixture";

setDefaultTimeout(60_000);
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const textOf = (para: Para) => para.runs.map((i) => (i.k === "t" ? i.text : `<${i.k}>`)).join("");
const lines = (blocks: Block[]): string[] =>
  blocks.flatMap((b) => {
    if (b.k === "p") return [textOf(b)];
    if (b.k === "pb") return ["<pb>"];
    if (b.k === "table") return b.rows.map((row) => row.cells.map((c) => lines(c.blocks).join("/")).join("|"));
    if (b.k === "box") return lines(b.blocks);
    return [];
  });
const del = (text: string) => `<w:del w:id="1" w:author="A" w:date="2025-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`;

describe("a control whose content shows nothing but holds text", () => {
  const items = '<w:listItem w:displayText="Silver" w:value="silver"/><w:listItem w:displayText="Gold" w:value="gold"/>';
  const dropdown = (content: string) => `<w:sdt><w:sdtPr><w:dropDownList w:lastValue="gold">${items}</w:dropDownList></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;
  const checkbox = (content: string) =>
    `<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/><w14:checkedState w14:val="2612" w14:font="MS Gothic"/><w14:uncheckedState w14:val="2610" w14:font="MS Gothic"/></w14:checkbox></w:sdtPr><w:sdtContent>${content}</w:sdtContent></w:sdt>`;
  const asked = async (control: string, lead = "Plan: ") => lines((await read(p(r(lead), control))).blocks);

  test("a deleted Gold before a Silver reads Silver, not GoldSilver", async () => {
    expect(await asked(dropdown(del("Gold") + r("Silver")))).toEqual(["Plan: Silver"]);
    // The same when the deleted choice and the new one are two controls side by side.
    expect(await asked(dropdown(del("Gold")) + dropdown(r("Silver")))).toEqual(["Plan: Silver"]);
  });

  test("a control whose only text is deleted shows no answer", async () => {
    expect(await asked(dropdown(del("Gold")))).toEqual(["Plan: "]);
  });

  test("a deleted ticked box is not shown ticked", async () => {
    expect(await asked(checkbox(del("\u2612")), "Agreed: ")).toEqual(["Agreed: "]);
  });

  test("a drop-down hidden with w:vanish shows nothing", async () => {
    expect(await asked(dropdown(r("Gold", "<w:vanish/>")))).toEqual(["Plan: "]);
  });

  test("a page break inside a control comes after the text before the control", async () => {
    const data = await read(p(r("Before "), dropdown(`<w:r><w:br w:type="page"/></w:r>${r("After")}`)));
    expect(lines(data.blocks)).toEqual(["Before ", "<pb>", "After"]);
  });

  test("content that is not text but is there (a symbol, a picture, an object, an equation) is not nothing, hidden or deleted", async () => {
    for (const inner of ["<w:sym w:font=\"Wingdings\" w:char=\"F0FC\"/>", "<w:drawing/>", "<w:pict/>", "<w:object/>", "<w:control/>", "<w:contentPart/>", "<m:oMath/>"]) {
      expect({ inner, hidden: await asked(dropdown(`<w:r><w:rPr><w:vanish/></w:rPr>${inner}</w:r>`)) }).toEqual({ inner, hidden: ["Plan: "] });
    }
    for (const inner of ["<w:sym w:font=\"Wingdings\" w:char=\"F0FC\"/>", "<w:drawing/>", "<w:pict/>", "<w:object/>", "<m:oMath/>"]) {
      const deleted = `<w:del w:id="1" w:author="A" w:date="2025-01-01T00:00:00Z"><w:r>${inner}</w:r></w:del>`;
      expect({ inner, deleted: await asked(dropdown(deleted)) }).toEqual({ inner, deleted: ["Plan: "] });
    }
    // What shows is content as well: a note's mark, an equation in the paragraph, an equation in a run.
    expect(await asked(dropdown('<w:r><w:footnoteReference w:id="2"/></w:r>'))).toEqual(["Plan: <fn>"]);
    expect(await asked(dropdown("<m:oMath/>"))).toEqual(["Plan: <ph>"]);
    // A hidden reference to a note is there too.
    expect(await asked(dropdown('<w:r><w:rPr><w:vanish/></w:rPr><w:footnoteReference w:id="2"/></w:r>'))).toEqual(["Plan: "]);
  });

  test("a control that holds nothing at all still shows its answer, and one with text shows its text", async () => {
    expect(await asked(dropdown(""))).toEqual(["Plan: Gold"]);
    expect(await asked(dropdown("<w:r><w:t> </w:t></w:r>"))).toEqual(["Plan: Gold"]);
    expect(await asked(dropdown(r("Silver")))).toEqual(["Plan: Silver"]);
  });
});

describe("a legacy drop-down that carries its result as text", () => {
  const field = (result: string) =>
    `<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="D"/><w:ddList><w:result w:val="1"/><w:listEntry w:val="Silver"/><w:listEntry w:val="Gold"/></w:ddList></w:ffData></w:fldChar></w:r><w:r><w:instrText> FORMDROPDOWN </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;

  test("an instruction left open at the end of its paragraph shows the answer too", async () => {
    const open = '<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox><w:default w:val="1"/></w:checkBox></w:ffData></w:fldChar></w:r><w:r><w:instrText> FORMCHECKBOX </w:instrText></w:r>';
    expect(lines((await read(p(r("Agreed: "), open))).blocks)).toEqual(["Agreed: \u2612"]);
  });

  test("reads Gold once, whether the entry is in its data or in its result", async () => {
    expect(lines((await read(p(r("Plan: "), field(r("Gold"))))).blocks)).toEqual(["Plan: Gold"]);
    expect(lines((await read(p(r("Plan: "), field("")))).blocks)).toEqual(["Plan: Gold"]);
  });
});

describe("a note with a custom mark", () => {
  const custom = (kind: "footnote" | "endnote", id: number, mark: string) => `<w:r><w:${kind}Reference w:customMarkFollows="1" w:id="${id}"/><w:t>${mark}</w:t></w:r>`;
  const fn = (id: number) => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
  const en = (id: number) => `<w:r><w:endnoteReference w:id="${id}"/></w:r>`;
  const note = (tag: string, id: number, text: string) => `<w:${tag} w:id="${id}"><w:p>${r(text)}</w:p></w:${tag}>`;
  const parts = { footnotes: note("footnote", 2, "by the author") + note("footnote", 3, "first numbered"), endnotes: note("endnote", 2, "author end") + note("endnote", 3, "first end") };
  const marks = (data: DocPreviewData) => data.blocks.flatMap((b) => (b.k === "p" ? b.runs.flatMap((i) => (i.k === "fn" ? [i.label] : [])) : []));

  test("is neither counted nor numbered: a star note and then a normal one read * and 1", async () => {
    const data = await read(p(r("a"), custom("footnote", 2, "*"), r("b"), fn(3)), parts);
    expect(marks(data)).toEqual(["*", "1"]);
    expect(data.notes.map((n) => n.label)).toEqual(["*", "1"]);
    expect(data.notes.map((n) => lines(n.blocks)[0])).toEqual(["by the author", "first numbered"]);
    // The star is the mark, not also a letter of the text.
    expect(lines(data.blocks)).toEqual(["a<fn>b<fn>"]);
  });

  test("the same holds for endnotes, in their own series", async () => {
    const data = await read(p(custom("endnote", 2, "\u2020"), en(3), fn(3)), parts);
    expect(marks(data)).toEqual(["\u2020", "i", "1"]);
    expect(data.notes.map((n) => n.label)).toEqual(["1", "\u2020", "i"]);
  });

  test("a reference with no mark after it is shown with a star", async () => {
    const bare = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/></w:r>`;
    expect(marks(await read(p(bare, fn(3)), parts))).toEqual(["*", "1"]);
    const alone = await read(p(bare), parts);
    expect(marks(alone)).toEqual(["*"]);
    expect(alone.notes.map((n) => n.label)).toEqual(["*"]);
  });

  test("the text after the mark in the same run is text, with its spaces: the sentence of the review reads whole", async () => {
    const run = (text: string) => `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/><w:t xml:space="preserve">${text}</w:t></w:r>`;
    const data = await read(p(run("* The price is 500 dollars.")), parts);
    expect(marks(data)).toEqual(["*"]);
    expect(lines(data.blocks)).toEqual(["<fn> The price is 500 dollars."]);
    // Leading and trailing space of the rest stay; the space before the mark does not.
    const spaced = await read(p(run("  *   The price  ")), parts);
    expect(marks(spaced)).toEqual(["*"]);
    expect(lines(spaced.blocks)).toEqual(["<fn>   The price  "]);
    // A mark alone leaves no text, and the space after it stays for the words that follow in another run.
    expect(lines((await read(p(run("*")), parts)).blocks)).toEqual(["<fn>"]);
    expect(lines((await read(p(run("* "), r("claims")), parts)).blocks)).toEqual(["<fn> claims"]);
  });

  test("a rest that follows in a second text of the same run is text too", async () => {
    const ref = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/><w:t>\u2020</w:t><w:t xml:space="preserve"> and then more</w:t></w:r>`;
    const data = await read(p(ref), parts);
    expect(marks(data)).toEqual(["\u2020"]);
    expect(lines(data.blocks)).toEqual(["<fn> and then more"]);
  });

  test("a mark is the first word of up to ten characters: ten is a mark, eleven is none and the star stays with all the text", async () => {
    const run = (text: string) => `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/><w:t xml:space="preserve">${text}</w:t></w:r>`;
    const ten = await read(p(run("Appendix-9 is here")), parts);
    expect(marks(ten)).toEqual(["Appendix-9"]);
    expect(lines(ten.blocks)).toEqual(["<fn> is here"]);
    expect(marks(await read(p(run("abcdefghij")), parts))).toEqual(["abcdefghij"]);
    const eleven = await read(p(run("Appendix-91 is here")), parts);
    expect(marks(eleven)).toEqual(["*"]);
    expect(lines(eleven.blocks)).toEqual(["<fn>Appendix-91 is here"]);
    expect(lines((await read(p(run("abcdefghijk")), parts)).blocks)).toEqual(["<fn>abcdefghijk"]);
  });

  test("a mark glued to the text keeps its symbols as the mark and all of the text", async () => {
    const run = (text: string) => `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/><w:t>${text}</w:t></w:r>`;
    const data = await read(p(run("*The price is 500 dollars.")), parts);
    expect(marks(data)).toEqual(["*"]);
    expect(lines(data.blocks)).toEqual(["<fn>The price is 500 dollars."]);
    expect(marks(await read(p(run("\u2020\u2021Note")), parts))).toEqual(["\u2020\u2021"]);
    // Symbols with no letter after them are a word of their own: `*(a)` and `#1` are marks.
    expect(marks(await read(p(run("*(a) and text")), parts))).toEqual(["*(a)"]);
    expect(marks(await read(p(run("#1")), parts))).toEqual(["#1"]);
    // A star or a dagger before a figure is the mark, and the figure is text.
    const figure = await read(p(run("*500 dollars")), parts);
    expect(marks(figure)).toEqual(["*"]);
    expect(lines(figure.blocks)).toEqual(["<fn>500 dollars"]);
  });

  test("a raised star or dagger keeps its number, so two notes marked *1 and *2 are told apart", async () => {
    const styles = `<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style><w:style w:type="character" w:styleId="NoteMark"><w:name w:val="Note Mark"/><w:basedOn w:val="FootnoteReference"/></w:style>`;
    const looks = [`<w:vertAlign w:val="superscript"/>`, `<w:rStyle w:val="FootnoteReference"/>`, `<w:rStyle w:val="NoteMark"/>`];
    for (const look of looks) {
      const rPr = `<w:rPr>${look}</w:rPr>`;
      const ref = (id: number) => `<w:footnoteReference w:customMarkFollows="1" w:id="${id}"/>`;
      const own = (id: number, mark: string) => `<w:r>${rPr}${ref(id)}<w:t>${mark}</w:t></w:r>`;
      const next = (id: number, mark: string) => `<w:r>${rPr}${ref(id)}</w:r><w:r>${rPr}<w:t>${mark}</w:t></w:r>`;
      for (const place of [own, next]) {
        for (const [one, two] of [["*1", "*2"], ["\u20201", "\u20202"], ["*1)", "*2)"], ["\u20201.", "\u20202."], ["*1a", "*1b"], ["*1-1", "*1-2"]]) {
          const data = await read(p(r("Price"), place(2, one), r(" and cost"), place(3, two)), { ...parts, styles });
          expect(marks(data)).toEqual([one, two]);
          expect(data.notes.map((n) => n.label)).toEqual([one, two]);
          expect(lines(data.blocks)).toEqual(["Price<fn> and cost<fn>"]);
        }
      }
    }
    // Not raised, the figure may be the sentence's: it stays on the page as text.
    const plain = await read(p(r("Price"), custom("footnote", 2, "*1")), parts);
    expect(marks(plain)).toEqual(["*"]);
    expect(lines(plain.blocks)).toEqual(["Price<fn>1"]);
  });

  test("a symbol in the next run is the mark only when it is a mark's symbol: a check mark there is text", async () => {
    const ref = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/></w:r>`;
    const sym = (font: string, char: string) => `<w:r><w:sym w:font="${font}" w:char="${char}"/></w:r>`;
    const dagger = await read(p(r("a"), ref, sym("Arial", "2020"), r("b")), parts);
    expect(marks(dagger)).toEqual(["\u2020"]);
    expect(lines(dagger.blocks)).toEqual(["a<fn>b"]);
    const check = await read(p(r("a"), ref, sym("Wingdings", "F0FC"), r("b")), parts);
    expect(marks(check)).toEqual(["*"]);
    expect(lines(check.blocks)).toEqual(["a<fn>\u2713b"]);
  });

  test("the characters of the mark and the text are spent from the document once: a document of them stops where one of plain text does", async () => {
    const body = "z".repeat(40_000);
    const marked = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/><w:t xml:space="preserve">* ${body}</w:t></w:r>`;
    const plain = `<w:r><w:t xml:space="preserve">* ${body}</w:t></w:r>`;
    const count = Math.ceil(DOC_PREVIEW_MAX_CHARS / (body.length + 2)) + 5;
    const withMarks = await read(p(marked).repeat(count), parts);
    const without = await read(p(plain).repeat(count));
    expect(without.cut).toBe(true);
    expect(withMarks.cut).toBe(true);
    expect(withMarks.blocks.length).toBe(without.blocks.length);
  });

  test("a mark stored as a symbol is the symbol, with no star after it", async () => {
    const sym = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/><w:sym w:font="Arial" w:char="2020"/></w:r>`;
    const data = await read(p(r("a"), sym, r("b")), parts);
    expect(marks(data)).toEqual(["\u2020"]);
    expect(lines(data.blocks)).toEqual(["a<fn>b"]);
    expect(data.notes.map((n) => n.label)).toEqual(["\u2020"]);
  });

  test("a mark in the next run is the mark, and the text after it in that run stays text", async () => {
    const ref = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/></w:r>`;
    const next = await read(p(r("a"), ref, `<w:r><w:t xml:space="preserve">\u2020 and more</w:t></w:r>`, r("b")), parts);
    expect(marks(next)).toEqual(["\u2020"]);
    expect(lines(next.blocks)).toEqual(["a<fn> and moreb"]);
    expect(next.notes.map((n) => n.label)).toEqual(["\u2020"]);
    // Only the next run is waited for: the one after it is text, and the reference keeps its star.
    const raised = (text: string) => `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>${text}</w:t></w:r>`;
    const far = await read(p(ref, raised("x"), raised("y")), parts);
    expect(marks(far)).toEqual(["x"]);
    expect(lines(far.blocks)).toEqual(["<fn>y"]);
    const none = await read(p(ref, `<w:r><w:rPr><w:b/></w:rPr></w:r>`, r("later")), parts);
    expect(marks(none)).toEqual(["*"]);
    expect(lines(none.blocks)).toEqual(["<fn>later"]);
  });

  test("a mark that never comes: the next run's words go on with the sentence, on the page they are on", async () => {
    const ref = `<w:r><w:footnoteReference w:customMarkFollows="1" w:id="2"/></w:r>`;
    const price = await read(p(r("Price"), ref, `<w:r><w:t xml:space="preserve"> 500 dollars</w:t></w:r>`), parts);
    expect(marks(price)).toEqual(["*"]);
    expect(lines(price.blocks)).toEqual(["Price<fn> 500 dollars"]);
    // A raised word or a symbol after the page break is that page's text too.
    const turned = await read(p(r("Price"), ref, `<w:r><w:br w:type="page"/><w:t>\u2020 500</w:t></w:r>`), parts);
    expect(marks(turned)).toEqual(["*"]);
    expect(lines(turned.blocks).join("|")).toContain("\u2020 500");
  });

  test("the flag is an on and off value: true and on are on", async () => {
    for (const on of ["true", "on"]) {
      const ref = `<w:r><w:footnoteReference w:customMarkFollows="${on}" w:id="2"/><w:t>*</w:t></w:r>`;
      expect({ on, marks: marks(await read(p(ref, fn(3)), parts)) }).toEqual({ on, marks: ["*", "1"] });
    }
  });

  test("a blank mark is shown with a star, and a second mention of the note has the mark of the first", async () => {
    expect(marks(await read(p(custom("footnote", 2, " ")), parts))).toEqual(["*"]);
    expect(marks(await read(p(custom("footnote", 2, "\u2020"), fn(2), fn(3)), parts))).toEqual(["\u2020", "\u2020", "1"]);
  });

  test("a reference that says the custom mark is off counts as usual", async () => {
    const off = `<w:r><w:footnoteReference w:customMarkFollows="0" w:id="2"/></w:r>`;
    expect(marks(await read(p(off, fn(3)), parts))).toEqual(["1", "2"]);
  });
});

describe("a legacy drop-down whose end marker sits in a tracked deletion", () => {
  const begin = '<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="D"/><w:ddList><w:result w:val="1"/><w:listEntry w:val="Silver"/><w:listEntry w:val="Gold"/></w:ddList></w:ffData></w:fldChar></w:r><w:r><w:instrText> FORMDROPDOWN </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>';
  const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
  const deleted = (inner: string) => `<w:del w:id="1" w:author="A" w:date="2025-01-01T00:00:00Z">${inner}</w:del>`;

  test("still says its answer, where it ends", async () => {
    expect(lines((await read(p(r("Plan: "), begin, deleted(end), r(" end")))).blocks)).toEqual(["Plan: Gold end"]);
  });

  test("with a result that shows, the answer is not said twice, and a result that is itself deleted still holds text, so no answer is said", async () => {
    expect(lines((await read(p(r("Plan: "), begin, r("Gold"), deleted(end)))).blocks)).toEqual(["Plan: Gold"]);
    expect(lines((await read(p(r("Plan: "), begin, deleted(`<w:r><w:delText>Silver</w:delText></w:r>${end}`)))).blocks)).toEqual(["Plan: "]);
  });
});

describe("a field that ends with no result", () => {
  const bare = (instr: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const full = (instr: string, result: string) =>
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r(result)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const left = async (...inner: string[]) => (await read(p(r("x "), ...inner))).left;

  for (const instr of ["EQ \\o\\ac(\u25cb,1)", "EQ \\f(1,2)", "MACROBUTTON NoMacro [Name]", 'SYMBOL 169 \\f "Symbol"', 'FILLIN "Your name"', "GOTOBUTTON _top Back to top", 'QUOTE "words"', 'IF 1 = 1 "yes" "no"']) {
    test(`${instr.split(" ")[0]} with no result is announced`, async () => {
      expect(await left(bare(instr))).toContain("other");
    });
  }

  test("the fields that show nothing on purpose are each silent", async () => {
    for (const code of ["TC", "TCA", "XE", "TA", "RD", "SET", "ASK", "PRIVATE", "BOOKMARK", "FORMTEXT", "FORMCHECKBOX", "FORMDROPDOWN", "SHAPE", "ADDIN", "HYPERLINK"]) {
      expect({ code, left: await left(bare(`${code} x`)) }).toEqual({ code, left: [] });
      expect({ code, left: await left(bare(`${code.toLowerCase()} x`)) }).toEqual({ code, left: [] });
    }
  });

  test("text another field holds in the instruction is not this field's result", async () => {
    const inner = `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${r("3")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const outer = `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> EQ \\f(</w:instrText></w:r>${inner}<w:r><w:instrText>,2) </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(await left(outer)).toContain("other");
  });

  test("the same fields with a result say nothing", async () => {
    expect(await left(full("EQ \\f(1,2)", "1/2"))).toEqual([]);
    expect(await left(full("MACROBUTTON NoMacro [Name]", "[Name]"))).toEqual([]);
  });

  test("fields that show nothing on purpose stay silent", async () => {
    for (const instr of ['TC "Heading" \\f C \\l 1', 'XE "term"', "SET total 5", 'ASK name "Who?" \\d Anon', "FORMTEXT", "FORMCHECKBOX", "BOOKMARK x"]) expect({ instr, left: await left(bare(instr)) }).toEqual({ instr, left: [] });
    expect(await left('<w:bookmarkStart w:id="1" w:name="b"/><w:bookmarkEnd w:id="1"/>')).toEqual([]);
  });

  test("a field written as one element is held to the same rule", async () => {
    expect(await left('<w:fldSimple w:instr=" EQ \\f(1,2) "/>')).toContain("other");
    expect(await left(`<w:fldSimple w:instr=" EQ \\f(1,2) ">${r("1/2")}</w:fldSimple>`)).toEqual([]);
    expect(await left('<w:fldSimple w:instr=" XE &quot;term&quot; "/>')).toEqual([]);
  });

  test("a field whose result a tracked change deleted, or a run hides, held something: nothing is announced", async () => {
    const withResult = (result: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> EQ \\f(1,2) </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(await left(withResult(del("1/2")))).toEqual([]);
    expect(await left(withResult(r("1/2", "<w:vanish/>")))).toEqual([]);
  });

  test("a field that holds a picture, a symbol or a nested field in its result has a result", async () => {
    const nested = `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> EQ \\f(1,2) </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${full("PAGE", "3")}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(await left(nested)).toEqual([]);
    const sym = `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> MACROBUTTON x </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:sym w:font="Wingdings" w:char="F0FC"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(await left(sym)).toEqual([]);
  });

  test("an instruction left open at the end of its paragraph, with nothing shown, is announced", async () => {
    expect(await left('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> EQ \\f(1,2) </w:instrText></w:r>')).toContain("other");
  });
});

describe("a legacy check box in a field nested past what is kept", () => {
  test("is not shown on the field it is inside of", async () => {
    const begin = '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> X </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>';
    const box = '<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox><w:default w:val="1"/></w:checkBox></w:ffData></w:fldChar></w:r><w:r><w:instrText> FORMCHECKBOX </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>';
    const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
    const data = await read(p(begin.repeat(8), box, end.repeat(8)));
    expect(JSON.stringify(data.blocks)).not.toContain("\u2612");
    expect(data.cut).toBe(true);
  });
});

describe("a note the file does not hold", () => {
  const fn = (id: number) => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
  test("is announced, the part missing or the note missing from it", async () => {
    expect((await read(p(r("a"), fn(2)))).left).toContain("other");
    expect((await read(p(r("a"), fn(2)), { footnotes: `<w:footnote w:id="9"><w:p>${r("other")}</w:p></w:footnote>` })).left).toContain("other");
    expect((await read(p(r("a"), fn(2)), { footnotes: `<w:footnote w:id="2"><w:p>${r("here")}</w:p></w:footnote>` })).left).toEqual([]);
  });
});

describe("a header that holds only an equation or a form field", () => {
  const withHeader = (inner: string) =>
    read(p(r("body")), { rels: `<Relationship Id="rIdH" Type="${REL}/header" Target="header1.xml"/>`, parts: { "word/header1.xml": `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:p>${inner}</w:p></w:hdr>` } });

  test("is announced", async () => {
    expect((await withHeader("<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>")).left).toContain("headers");
    expect((await withHeader('<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/></w14:checkbox></w:sdtPr><w:sdtContent/></w:sdt>')).left).toContain("headers");
    expect((await withHeader('<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox/></w:ffData></w:fldChar></w:r>')).left).toContain("headers");
    expect((await withHeader("<m:oMathPara/>")).left).toContain("headers");
    expect((await withHeader('<w:sdt><w:sdtPr><w:dropDownList><w:listItem w:displayText="A" w:value="a"/></w:dropDownList></w:sdtPr><w:sdtContent/></w:sdt>')).left).toContain("headers");
    expect((await withHeader('<w:sdt><w:sdtPr><w:comboBox><w:listItem w:displayText="A" w:value="a"/></w:comboBox></w:sdtPr><w:sdtContent/></w:sdt>')).left).toContain("headers");
  });

  test("a header with nothing in it is not", async () => {
    expect((await withHeader(r(" "))).left).toEqual([]);
  });
});

describe("a paragraph whose mark a tracked change deleted", () => {
  const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const item = (inner: string, mark = "") => pp(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>${mark}`, inner);
  const gone = '<w:rPr><w:del w:id="9" w:author="A" w:date="2025-01-01T00:00:00Z"/></w:rPr>';
  const labels = (data: DocPreviewData) => data.blocks.flatMap((b) => (b.k === "p" && b.list ? [b.list.label] : []));

  test("takes no number, so the items after it go on without a gap", async () => {
    const data = await read(item(r("one")) + item(del("two"), gone) + item(r("three")), { numbering });
    expect(labels(data)).toEqual(["1.", "2."]);
  });

  test("a moved paragraph mark is the same", async () => {
    const moved = '<w:rPr><w:moveFrom w:id="9" w:author="A" w:date="2025-01-01T00:00:00Z"/></w:rPr>';
    const data = await read(item(r("one")) + item(del("two"), moved) + item(r("three")), { numbering });
    expect(labels(data)).toEqual(["1.", "2."]);
  });
});

describe("a document whose only text shows nothing", () => {
  test("is not called empty: a tracked deletion, or text a run hides, is announced", async () => {
    expect((await read(p(del("all of it")))).left).toContain("other");
    expect((await read(p(r("hidden", "<w:vanish/>")))).left).toContain("other");
  });

  test("a document with nothing in it says nothing", async () => {
    const empty = await read(p(r(" ")) + "<w:p/>");
    expect(empty.blocks).toEqual([]);
    expect(empty.left).toEqual([]);
  });

  test("a document with text that shows says nothing about the text that does not", async () => {
    expect((await read(p(r("kept"), del("gone")))).left).toEqual([]);
  });
});

describe("a table", () => {
  test("whose cell holds only deleted text is still a cell", async () => {
    expect(lines((await read(tbl(tr(tc(p(del("gone"))), tc(p(r("kept"))))))).blocks)).toEqual(["|kept"]);
  });
});
