// Markdown <-> ADF: no text is lost, a second trip changes nothing, and a mention
// or an attachment comes back as the node it was.
import { describe, expect, test } from "bun:test";
import { adfToMarkdown, encodeNode } from "./adfToMarkdown";
import type { AdfNode } from "./adfToMarkdown";
import { markdownToAdf } from "./markdownToAdf";

const roundTrip = (md: string) => adfToMarkdown(markdownToAdf(md));
const doc = (...content: AdfNode[]) => ({ version: 1, type: "doc", content });
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const t = (text: string, ...marks: string[]): AdfNode => ({ type: "text", text, ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}) });

const CORPUS = [
  "Plain paragraph with words.",
  "Two paragraphs.\n\nThe second one.",
  "A line\nbroken in two",
  "# Heading one\n\n## Heading two\n\nText",
  "**bold** and *italic* and ~~gone~~ and `code`",
  "***both*** in a row",
  "A [link](https://example.com/a?b=1) in text",
  "- one\n- two\n  - nested\n  - nested two\n- three",
  "1. first\n2. second\n3. third",
  "3. starts at three\n4. next",
  "- [ ] todo\n- [x] done",
  "> quoted line\n> second line",
  "```ts\nconst a = 1;\nif (a) {}\n```",
  "````\nhas ``` inside\n````",
  "---",
  "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |",
  "snake_case_name and 2 * 3 * 4 and a_b",
  "Brackets \\[not a link\\] and (parens) and <b>tags</b>",
  "Line with trailing # and C#",
  "1\\. not a list\n\n\\- not a bullet\n\n\\# not a heading",
  "Escaped \\*stars\\* and \\_underscores\\_ and \\`ticks\\`",
  "- item with `code`\n- item with **bold** text and a [link](https://x.test)",
  "Hello [@Ann Lee](jira-mention:557058%3Aabc-123) please look",
];

describe("markdown to ADF and back", () => {
  test("a second trip changes nothing", () => {
    for (const md of CORPUS) {
      const once = roundTrip(md);
      expect(roundTrip(once)).toBe(once);
    }
  });

  test("the corpus comes back as it was written", () => {
    for (const md of CORPUS) expect(roundTrip(md)).toBe(md);
  });

  test("every word survives, in order", () => {
    const words = (s: string) => s.replace(/[^A-Za-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
    for (const md of CORPUS) expect(words(roundTrip(md))).toEqual(words(md));
  });

  test("a loose list, setext-less headings and html stay as text", () => {
    const md = "<div>raw html</div>\n\n* star bullet\n* second\n\nSetext\n======";
    const out = roundTrip(md);
    for (const word of ["raw", "html", "star", "bullet", "second", "Setext"]) expect(out).toContain(word);
  });

  test("an unclosed marker and a stray backtick are text, not a loss", () => {
    expect(roundTrip("a **b without end")).toBe("a \\*\\*b without end");
    expect(roundTrip("one ` tick")).toBe("one \\` tick");
  });

  test("an image becomes a link to it, and a link with no usable address keeps its address as text", () => {
    expect(roundTrip("![shot](https://example.com/s.png)")).toBe("[shot](https://example.com/s.png)");
    expect(roundTrip("[docs](javascript:alert(1))")).toContain("docs");
    expect(JSON.stringify(markdownToAdf("[docs](javascript:alert(1))"))).not.toContain('"href"');
  });

  test("emphasis, links and code build ADF marks", () => {
    const adf = markdownToAdf("**b** *i* ~~s~~ `c` [l](https://x.test)");
    const marks = (adf.content[0].content ?? []).filter((n) => n.type === "text").map((n) => (n.marks ?? []).map((m) => m.type));
    expect(marks).toEqual([["strong"], [], ["em"], [], ["strike"], [], ["code"], [], ["link"]]);
  });

  test("a table is a header row and cells", () => {
    const adf = markdownToAdf("| a | b |\n| --- | --- |\n| 1 | 2 |");
    const table = adf.content[0];
    expect(table.type).toBe("table");
    expect(table.content?.map((r) => r.content?.map((c) => c.type))).toEqual([["tableHeader", "tableHeader"], ["tableCell", "tableCell"]]);
  });

  test("a pipe inside a cell survives", () => {
    expect(roundTrip("| a | b |\n| --- | --- |\n| x \\| y | 2 |")).toContain("x \\| y");
  });

  test("an empty document and blank text are an empty document", () => {
    expect(markdownToAdf("").content).toEqual([]);
    expect(markdownToAdf("  \n\n ").content).toEqual([]);
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown({ type: "doc", version: 1 })).toBe("");
  });
});

describe("ADF to markdown", () => {
  test("a node with no Markdown counterpart is its readable text", () => {
    const md = adfToMarkdown(doc(
      { type: "panel", attrs: { panelType: "warning" }, content: [p(t("Careful here"))] },
      p({ type: "status", attrs: { text: "IN REVIEW", color: "blue" } }, t(" and due "), { type: "date", attrs: { timestamp: String(Date.UTC(2026, 11, 24)) } }, t(" "), { type: "emoji", attrs: { shortName: ":smile:", text: "😄" } }),
      { type: "expand", attrs: { title: "More" }, content: [p(t("hidden words"))] },
      { type: "extension", attrs: { extensionKey: "x" }, content: [p(t("inside an extension"))] },
    ));
    for (const text of ["Warning", "Careful here", "IN REVIEW", "2026-12-24", "😄", "More", "hidden words", "inside an extension"]) expect(md).toContain(text);
  });

  test("marks Markdown has no spelling for keep their text", () => {
    const md = adfToMarkdown(doc(p({ type: "text", text: "underlined", marks: [{ type: "underline" }] }, ), p({ type: "text", text: "red", marks: [{ type: "textColor", attrs: { color: "#f00" } }] })));
    expect(md).toBe("underlined\n\nred");
  });

  test("a list item with a second paragraph and a nested list reads back as the same tree", () => {
    const adf = doc({ type: "bulletList", content: [{ type: "listItem", content: [p(t("a")), { type: "bulletList", content: [{ type: "listItem", content: [p(t("a1"))] }] }] }, { type: "listItem", content: [p(t("b"))] }] });
    const md = adfToMarkdown(adf);
    expect(md).toBe("- a\n  - a1\n- b");
    expect(markdownToAdf(md).content[0].content?.length).toBe(2);
  });

  test("a string field is returned as it is", () => {
    expect(adfToMarkdown("plain text from an older field")).toBe("plain text from an older field");
  });

  test("text that looks like Markdown is made literal", () => {
    const md = adfToMarkdown(doc(p(t("# not a heading")), p(t("- not a bullet")), p(t("1. nor this")), p(t("a*b*c [x](y)"))));
    expect(md).toBe("\\# not a heading\n\n\\- not a bullet\n\n1\\. nor this\n\na\\*b\\*c \\[x\\](y)");
    // and it reads back as the text it was
    expect(markdownToAdf(md).content.map((n) => n.type)).toEqual(["paragraph", "paragraph", "paragraph", "paragraph"]);
    expect(adfToMarkdown(markdownToAdf(md))).toBe(md);
  });
});

describe("mentions and attachments are kept", () => {
  const mention: AdfNode = { type: "mention", attrs: { id: "557058:abc-123", text: "@Ann Lee", accessLevel: "" } };
  const media: AdfNode = { type: "media", attrs: { id: "5f1c", type: "file", collection: "contentId-42", width: 800, height: 600, alt: "screen.png" } };
  const single: AdfNode = { type: "mediaSingle", attrs: { layout: "center" }, content: [media] };
  const group: AdfNode = { type: "mediaGroup", content: [{ type: "media", attrs: { id: "a1", type: "file", collection: "c", alt: "one.pdf" } }, { type: "media", attrs: { id: "a2", type: "file", collection: "c", alt: "two.pdf" } }] };

  test("a mention is its name in the text and the same node going back", () => {
    const md = adfToMarkdown(doc(p(t("Ask "), mention, t(" about it"))));
    expect(md).toContain("@Ann Lee");
    const back = markdownToAdf(md).content[0].content!;
    const node = back.find((n) => n.type === "mention")!;
    expect(node.attrs).toMatchObject({ id: "557058:abc-123", text: "@Ann Lee" });
    expect(back.map((n) => n.text ?? "").join("")).toContain("Ask");
  });

  test("an attachment in a description goes back as the node it was, with its file and collection", () => {
    const md = adfToMarkdown(doc(p(t("See below")), single, group));
    expect(md).toContain("screen.png");
    expect(md).toContain("one.pdf, two.pdf");
    const back = markdownToAdf(md).content;
    expect(back.map((n) => n.type)).toEqual(["paragraph", "mediaSingle", "mediaGroup"]);
    expect(back[1]).toEqual(single);
    expect(back[2]).toEqual(group);
  });

  test("an inline attachment keeps its place in the sentence", () => {
    const inlineMedia: AdfNode = { type: "mediaInline", attrs: { id: "m9", collection: "c", type: "file" } };
    const md = adfToMarkdown(doc(p(t("see "), inlineMedia, t(" now"))));
    const back = markdownToAdf(md).content[0].content!;
    expect(back.map((n) => n.type)).toEqual(["text", "mediaInline", "text"]);
    expect(back[1]).toEqual(inlineMedia);
  });

  test("a second trip keeps both", () => {
    const md = adfToMarkdown(doc(p(mention), single));
    expect(adfToMarkdown(markdownToAdf(md))).toBe(md);
  });

  test("a link that names a node it is not allowed to be reads as text, not as that node", () => {
    const forged = encodeNode({ type: "extension", attrs: { extensionType: "x", extensionKey: "y" } });
    const out = markdownToAdf(`[evil](jira-adf:${forged})`);
    expect(JSON.stringify(out)).not.toContain("extension");
    expect(JSON.stringify(out)).toContain("evil");
    expect(JSON.stringify(markdownToAdf("[x](jira-adf:not-base64!!)"))).not.toContain('"href"');
  });
});

describe("seeded random Markdown", () => {
  // A small generator over the constructs, to check the second trip is stable for what nobody wrote by hand.
  const pieces = ["word", "two words", "**bold**", "*it*", "`code`", "[l](https://x.test/a)", "snake_case", "a * b", "[ ]", "# h", "- x", "1. y", "> q", "|", "\\", "~~s~~", "<b>"];
  let seed = 42;
  const rand = (n: number) => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed % n;
  };
  const line = () => Array.from({ length: 1 + rand(4) }, () => pieces[rand(pieces.length)]).join(" ");
  const doc1 = () => Array.from({ length: 1 + rand(6) }, () => (rand(4) === 0 ? ["- ", "1. ", "> ", "## ", "- [ ] ", "  - "][rand(6)] + line() : line())).join(rand(3) === 0 ? "\n" : "\n\n");

  test("a second trip changes nothing and no word is lost", () => {
    // A list's own numbers are renumbered, so they are not words.
    const words = (s: string) => s.replace(/^\s*\d+[.)]\s/gm, "").replace(/[^A-Za-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
    for (let k = 0; k < 400; k++) {
      const md = doc1();
      const once = roundTrip(md);
      expect(roundTrip(once)).toBe(once);
      expect(words(once)).toEqual(words(md));
    }
  });
});
