// The numbers a contract is read by: list and clause numbers (restarts, legal numbering, level overrides), and the numbers of its notes.
// Run: bun test components/docPreview/__tests__/readNumbers.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { DocPreviewData, Para } from "../model";
import { parseDocPreview } from "../parse";
import { docxOf, p, pp, r, type DocxParts } from "./docxFixture";

setDefaultTimeout(60_000);
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const read = (body: string, extra?: DocxParts): Promise<DocPreviewData> => parseDocPreview(docxOf(body, extra), "a.docx");
const paras = (data: DocPreviewData): Para[] => data.blocks.filter((b): b is Para => b.k === "p");
const labels = (data: DocPreviewData) => paras(data).map((para) => para.list?.label ?? (para.runs[0]?.k === "t" ? para.runs[0].text : ""));

/** A level: its format, its text and any flags. Children come in the order the schema gives them. */
const lvl = (i: number, fmt: string, text: string, flags = "", start = 1) =>
  `<w:lvl w:ilvl="${i}"><w:start w:val="${start}"/><w:numFmt w:val="${fmt}"/>${flags.includes("lvlRestart") ? flags.match(/<w:lvlRestart[^>]*>/)![0] : ""}${flags.includes("isLgl") ? "<w:isLgl/>" : ""}<w:lvlText w:val="${text}"/></w:lvl>`;
const list = (levels: string, extraNum = "") => `<w:abstractNum w:abstractNumId="0">${levels}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${extraNum}`;
const item = (level: number, text: string, numId = 1) => pp(`<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`, r(text));
const run = (...levels: number[]) => levels.map((l, i) => item(l, `t${i}`)).join("");

describe("w:lvlRestart", () => {
  const restart = (n: number) => `<w:lvlRestart w:val="${n}"/>`;

  test("a level that never restarts (0) goes on counting under the next article, and the default restarts it", async () => {
    // Article I has items 1 and 2, Article II goes on with 3.
    const never = list(lvl(0, "upperRoman", "Article %1") + lvl(1, "decimal", "%2.", restart(0)));
    expect(labels(await read(run(0, 1, 1, 0, 1), { numbering: never }))).toEqual(["Article I", "1.", "2.", "Article II", "3."]);
    const usual = list(lvl(0, "upperRoman", "Article %1") + lvl(1, "decimal", "%2."));
    expect(labels(await read(run(0, 1, 1, 0, 1), { numbering: usual }))).toEqual(["Article I", "1.", "2.", "Article II", "1."]);
  });

  test("a level that restarts after level 1 (1) is not restarted by level 2", async () => {
    const levels = lvl(0, "decimal", "%1.") + lvl(1, "decimal", "%1.%2") + lvl(2, "decimal", "(%3)", restart(1));
    const got = await read(run(0, 1, 2, 2, 1, 2, 0, 1, 2), { numbering: list(levels) });
    // Level 3 restarts only under a new level 1 item; a new level 2 item does not take it back to 1.
    expect(labels(got)).toEqual(["1.", "1.1", "(1)", "(2)", "1.2", "(3)", "2.", "2.1", "(1)"]);
  });

  test("a level that restarts after level 2 (2) restarts under level 1 and level 2, which is what none says", async () => {
    const levels = lvl(0, "decimal", "%1.") + lvl(1, "decimal", "%1.%2") + lvl(2, "decimal", "(%3)", restart(2));
    expect(labels(await read(run(0, 1, 2, 2, 1, 2), { numbering: list(levels) }))).toEqual(["1.", "1.1", "(1)", "(2)", "1.2", "(1)"]);
  });

  test("a restart value that is not a level, or not a number, is read as none was said", async () => {
    for (const bad of [restart(99), '<w:lvlRestart w:val="x"/>', "<w:lvlRestart/>"]) {
      const levels = lvl(0, "decimal", "%1.") + lvl(1, "decimal", "%2.", bad);
      expect(labels(await read(run(0, 1, 0, 1), { numbering: list(levels) }))).toEqual(["1.", "1.", "2.", "1."]);
    }
  });
});

describe("w:isLgl", () => {
  test("legal numbering shows the numbers of the levels above it in decimal", async () => {
    const levels = lvl(0, "upperRoman", "%1.") + lvl(1, "decimal", "%1.%2", "<w:isLgl/>");
    expect(labels(await read(run(0, 1, 1, 0, 1), { numbering: list(levels) }))).toEqual(["I.", "1.1", "1.2", "II.", "2.1"]);
    const plain = lvl(0, "upperRoman", "%1.") + lvl(1, "decimal", "%1.%2");
    expect(labels(await read(run(0, 1), { numbering: list(plain) }))).toEqual(["I.", "I.1"]);
  });

  test("letters are numbers as well, and a bullet is left as it is", async () => {
    const levels = lvl(0, "upperLetter", "%1)") + lvl(1, "lowerRoman", "%1.%2", "<w:isLgl/>") + lvl(2, "bullet", "o");
    expect(labels(await read(run(0, 1, 1, 2), { numbering: list(levels) }))).toEqual(["A)", "1.1", "1.2", "\u25e6"]);
  });

  test("a level's own format stays when it is the one that is legal", async () => {
    const levels = lvl(0, "decimal", "%1.") + lvl(1, "lowerLetter", "%1.%2", "<w:isLgl/>");
    // isLgl turns every number in the text decimal, the level's own included.
    expect(labels(await read(run(0, 1, 1), { numbering: list(levels) }))).toEqual(["1.", "1.1", "1.2"]);
  });
});

describe("a restart and legal numbering together, and in a level override", () => {
  test("both flags on one level are both read", async () => {
    const levels = lvl(0, "upperRoman", "%1.") + lvl(1, "decimal", "%1.%2", '<w:lvlRestart w:val="0"/><w:isLgl/>');
    expect(labels(await read(run(0, 1, 1, 0, 1), { numbering: list(levels) }))).toEqual(["I.", "1.1", "1.2", "II.", "2.3"]);
  });

  test("a numbering instance that overrides a level brings its flags with it", async () => {
    const abstract = lvl(0, "upperRoman", "Article %1") + lvl(1, "decimal", "%2.");
    const over = `<w:num w:numId="2"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="1"><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlRestart w:val="0"/><w:isLgl/><w:lvlText w:val="%1.%2"/></w:lvl></w:lvlOverride></w:num>`;
    const numbering = list(abstract, over);
    const body = [item(0, "a", 2), item(1, "b", 2), item(1, "c", 2), item(0, "d", 2), item(1, "e", 2)].join("");
    expect(labels(await read(body, { numbering }))).toEqual(["Article I", "1.1", "1.2", "Article II", "2.3"]);
    // The instance without the override counts as it always did.
    const plain = [item(0, "a"), item(1, "b"), item(1, "c"), item(0, "d"), item(1, "e")].join("");
    expect(labels(await read(plain, { numbering }))).toEqual(["Article I", "1.", "2.", "Article II", "1."]);
  });
});

describe("footnotes and endnotes have a series each", () => {
  const fn = (id: number) => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
  const en = (id: number) => `<w:r><w:endnoteReference w:id="${id}"/></w:r>`;
  const note = (tag: string, id: number, text: string) => `<w:${tag} w:id="${id}"><w:p>${r(text)}</w:p></w:${tag}>`;
  const parts = {
    footnotes: note("footnote", 2, "first foot") + note("footnote", 3, "second foot"),
    endnotes: note("endnote", 2, "first end"),
  };
  const marks = (data: DocPreviewData) => paras(data).flatMap((para) => para.runs.flatMap((i) => (i.k === "fn" ? [i.label] : [])));

  test("footnotes count 1, 2 and endnotes count i, ii, as Word starts them", async () => {
    const data = await read(p(r("a"), fn(2), r("b"), en(2), r("c"), fn(3)), parts);
    expect(marks(data)).toEqual(["1", "i", "2"]);
    expect(data.notes.map((n) => n.label)).toEqual(["1", "2", "i"]);
    // Each note is the one its mark points at.
    expect(data.notes.map((n) => (n.blocks[0] as Para).runs.map((i) => (i.k === "t" ? i.text : "")).join(""))).toEqual(["first foot", "second foot", "first end"]);
  });

  test("a second mention of a note has the number of the first, and the notes' ids stay apart", async () => {
    const data = await read(p(fn(2), fn(3), fn(2), en(2)), parts);
    expect(marks(data)).toEqual(["1", "2", "1", "i"]);
    expect(new Set(data.notes.map((n) => n.n)).size).toBe(data.notes.length);
  });

  test("the file's own format is used: endnotes in decimal, footnotes in letters", async () => {
    const settings = '<w:settings><w:footnotePr><w:numFmt w:val="lowerLetter"/></w:footnotePr><w:endnotePr><w:numFmt w:val="decimal"/></w:endnotePr></w:settings>';
    const data = await read(p(fn(2), fn(3), en(2)), { ...parts, rels: `<Relationship Id="rIdS" Type="${REL}/settings" Target="settings.xml"/>`, parts: { "word/settings.xml": settings } });
    expect(marks(data)).toEqual(["a", "b", "1"]);
  });
});
