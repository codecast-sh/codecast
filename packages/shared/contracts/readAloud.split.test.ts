// A long line is read in pieces, and a long paragraph in parts. A cut must never
// fall inside an inline code span: each part is read on its own, half a span has
// no pair for its backtick, and the words of the code would be read as prose.
import { describe, expect, test } from "bun:test";
import { speakableText } from "./readAloud";

const CODE = "curl -H TOKENWORD https://internal.example/path --data CODEWORDS";

describe("inline code in a line that is cut", () => {
  test("a span that crosses the cut of a long list item is not read", () => {
    const item = `- ${"word ".repeat(118)}\`${CODE}\` and the end.`;
    const said = speakableText(item);
    expect(said).not.toContain("TOKENWORD");
    expect(said).not.toContain("CODEWORDS");
    expect(said).toContain("and the end.");
  });

  test("the same at every offset of the cut", () => {
    for (let pad = 100; pad < 130; pad++) {
      const said = speakableText(`${"word ".repeat(pad)}\`${CODE}\` end.`);
      expect(said).not.toContain("TOKENWORD");
      expect(said).not.toContain("CODEWORDS");
    }
  });

  test("a span longer than a piece is code, and none of it is read", () => {
    const said = speakableText(`Before. \`${`${CODE} `.repeat(30)}\` After.`);
    expect(said).not.toContain("TOKENWORD");
    expect(said).not.toContain("CODEWORDS");
    expect(said).toContain("After.");
  });

  test("double backticks, and a span with a short one before it", () => {
    const said = speakableText(`${"word ".repeat(115)}\`ok\` \`\`${CODE}\`\` end.`);
    expect(said).not.toContain("TOKENWORD");
    expect(said).toContain("end.");
  });

  test("a short span that fits in a piece is still read", () => {
    expect(speakableText(`${"word ".repeat(118)}\`short\` end.`)).toContain("short end.");
  });

  test("a backtick with no pair is only a backtick, and the words after it are read", () => {
    const said = speakableText(`${"word ".repeat(130)}\` after the lone tick, and more words to read.`);
    expect(said).toContain("after the lone tick");
  });
});

describe("a code span across the lines of one long paragraph", () => {
  test("a flush for length waits for the span to close", () => {
    const line = "word ".repeat(59).trim();
    const text = [...Array.from({ length: 6 }, () => line), `${"word ".repeat(40)}\`${"secret words of code ".repeat(5)}`, `${CODE}\` and then more prose.`].join("\n");
    const said = speakableText(text);
    expect(said).not.toContain("secret words of code");
    expect(said).not.toContain("TOKENWORD");
    expect(said).toContain("and then more prose.");
  });

  test("a paragraph that never closes its span is still flushed, not held to the end", () => {
    const line = `${"word ".repeat(59)}\``;
    const said = speakableText(Array.from({ length: 30 }, () => line).join("\n"));
    expect(said.length).toBeGreaterThan(0);
  });
});
