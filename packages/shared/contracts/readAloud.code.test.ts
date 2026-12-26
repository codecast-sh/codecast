// What a voice must never be handed, and what it must not mangle: code in
// every shape a model writes it (nested, quoted, indented, preformatted), the
// CLI's own error rows, and numbers, file names and domains inside sentences.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, readAloudChunks, speakChunks, speakableText } from "./readAloud";

const F = "`".repeat(3);
const SECRET = ["hunter", "2pass"].join("");

describe("code never reaches the voice", () => {
  test("a fence inside a quote", () => {
    expect(speakableText(`> ${F}\n> rm -rf build\n> ${F}\nok`)).toBe("ok");
  });

  test("a fence that ends with its quote does not swallow what follows", () => {
    expect(speakableText(`> ${F}\n> rm -rf build\n\nAfter the quote the prose goes on.`)).toBe("After the quote the prose goes on.");
  });

  test("a fence indented four or more spaces in a nested list", () => {
    const md = `- a\n  - b\n\n      ${F}ts\n      const password = "${SECRET}";\n      ${F}\n\nDone.`;
    const said = speakableText(md);
    expect(said).not.toContain(SECRET);
    expect(said).toContain("Done.");
  });

  test("a fence under a numbered step", () => {
    const said = speakableText(`10. Set it:\n\n    ${F}bash\n    export DB_PASS=${SECRET}; psql -h prod\n    ${F}\n\nDone.`);
    expect(said).not.toContain(SECRET);
    expect(said).toContain("Set it");
    expect(said).toContain("Done.");
  });

  test("a fence that opens on the list item's own line, and the prose after it", () => {
    const said = speakableText(`- ${F}\n  rm -rf build\n  ${F}\n\nAfter this the prose continues.`);
    expect(said).not.toContain("rm -rf");
    expect(said).toBe("After this the prose continues.");
  });

  test("a list item's fence ends with the item when it is never closed", () => {
    const said = speakableText(`- ${F}\n  rm -rf build\n- next item\n\nTail.`);
    expect(said).not.toContain("rm -rf");
    expect(said).toContain("next item");
    expect(said).toContain("Tail.");
  });

  test("an unclosed fence at the top level drops the code to the end of the message", () => {
    const said = speakableText(`Here is the fix.\n\n${F}ts\nconst x = ${SECRET};\n`);
    expect(said).toBe("Here is the fix.");
  });

  test("a tilde fence and a longer closing fence", () => {
    expect(speakableText(`Before.\n\n~~~\nsecret ${SECRET}\n~~~~\n\nAfter.`)).toBe("Before.\nAfter.");
  });

  test("four-space indented code", () => {
    const said = speakableText(`Run:\n\n    curl -X POST https://api.example.dev/v1 -d ${SECRET}\n    echo done\n\nok`);
    expect(said).not.toContain(SECRET);
    expect(said).toBe("Run:\nok");
  });

  test("indented code survives blank lines inside it", () => {
    expect(speakableText(`Run:\n\n    a ${SECRET}\n\n    b\n\nok`)).toBe("Run:\nok");
  });

  test("a tab-indented block is code too", () => {
    expect(speakableText(`Run:\n\n\tls -la ${SECRET}\n\nok`)).toBe("Run:\nok");
  });

  test("a list item's continuation paragraph is prose, not code", () => {
    expect(speakableText("1. First step\n\n    More about the first step.\n\n2. Second step")).toBe("1. First step.\nMore about the first step.\n2. Second step.");
  });

  test("a line wrapped in a paragraph is prose, not code", () => {
    expect(speakableText("This sentence\n    continues on an indented line.")).toBe("This sentence continues on an indented line.");
  });

  test("pre blocks, closed or not", () => {
    expect(speakableText(`<pre>\nraw log ${SECRET}\nline 2\n</pre>\nok`)).toBe("ok");
    expect(speakableText(`ok\n<pre class="log">\nraw log ${SECRET}`)).toBe(`ok\n${READ_ALOUD_CUT_NOTE}`);
  });

  test("task notifications are machine text", () => {
    expect(speakableText("<task-notification>\n<task-id>abc</task-id>\n<summary>Background command done</summary>\n</task-notification>\nok")).toBe("ok");
  });

  test("the CLI's API error rows are state, not a reply", () => {
    const row = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CUabc"}';
    expect(speakableText(row)).toBe("");
    expect(readAloudChunks(row).chunks).toEqual([]);
  });

  test("a reply that merely talks about an error is read", () => {
    expect(speakableText("The build failed with an API error in the deploy step, so I retried it.")).toContain("deploy step");
  });
});

describe("sentences keep their numbers, files and domains", () => {
  test("a decimal, a file name and a domain stay whole", () => {
    const [chunk] = readAloudChunks("Upgraded to version 3.5 and edited foo.ts on codecast.sh, p95 is 1.25 s. See .env too.").chunks;
    expect(chunk).toContain("3.5");
    expect(chunk).toContain("foo.ts");
    expect(chunk).toContain("codecast.sh");
    expect(chunk).toContain("1.25 s");
    expect(chunk).toContain("See .env too");
    expect(chunk).not.toContain("3. 5");
    expect(chunk).not.toContain("foo. ts");
  });

  test("a sentence still ends at a full stop, a question and an exclamation", () => {
    const { chunks } = speakChunks("One. Two? Three! Four.", 8);
    expect(chunks).toEqual(["One.", "Two?", "Three!", "Four."]);
  });

  test("the CJK marks still end a sentence with no space after them", () => {
    const { chunks } = speakChunks("第一句。第二句！第三句？", 4);
    expect(chunks).toEqual(["第一句。", "第二句！", "第三句？"]);
  });
});

describe("cutting a long run", () => {
  test("never between the two halves of a surrogate pair", () => {
    const { chunks } = speakChunks(`a${"\u{20000}".repeat(1000)}`);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c).not.toMatch(/[\ud800-\udbff]$/);
      expect(c).not.toMatch(/^[\udc00-\udfff]/);
    }
  });

  test("text with no spaces is cut at a mark when it has one", () => {
    const sentence = `${"字".repeat(40)}，`;
    const { chunks } = speakChunks(sentence.repeat(10), 100);
    for (const c of chunks) expect(c.endsWith("，")).toBe(true);
  });
});

describe("a reply that was cut says so", () => {
  const long = Array.from({ length: 300 }, (_, i) => `This is sentence ${i} of a very long reply.`).join(" ");

  test("the last chunk ends with the note, inside the chunk size", () => {
    const { chunks, truncated } = speakChunks(long, 200, 3);
    expect(truncated).toBe(true);
    expect(chunks[2]!.endsWith(READ_ALOUD_CUT_NOTE)).toBe(true);
    expect(chunks[0]!.endsWith(READ_ALOUD_CUT_NOTE)).toBe(false);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
  });

  test("a reply that fits has no note", () => {
    const { chunks, truncated } = speakChunks("Short reply.");
    expect(truncated).toBe(false);
    expect(chunks.join(" ")).not.toContain(READ_ALOUD_CUT_NOTE);
  });
});

describe("a fence that opens after words on its line", () => {
  const F = "`".repeat(3);
  test.each([
    ["words and a language", `Here it is: ${F}ts\nconst leak = 1;\n${F}\nAfter.`, "Here it is:\nAfter."],
    ["bold words", `**Fix:** ${F}\nconst leak = 1;\n${F}\nAfter.`, "Fix:\nAfter."],
    ["a task box", `- [ ] ${F}\nconst leak = 1;\n${F}\nAfter.`, "After."],
    ["a bullet sign", `• ${F}\nconst leak = 1;\n${F}\nAfter.`, "After."],
    ["a letter", `a. ${F}\nconst leak = 1;\n${F}\nAfter.`, "After."],
    ["a list item with words", `- Run this: ${F}sh\nleak\n${F}\nAfter.`, "Run this:\nAfter."],
    ["words in a paragraph", `First line\nthen the command: ${F}\nleak\n${F}\nAfter.`, "First line then the command:\nAfter."],
  ])("%s", (_name, text, said) => {
    expect(speakableText(text)).toBe(said);
  });

  test("with no closer ahead it is an open fence: only the words are read, and an inline triple stays inline", () => {
    const open = speakableText(`Here it is: ${F}ts\nconst x = 1;`);
    expect(open).toContain("Here it is:");
    expect(open).not.toContain("const x");
    expect(speakableText(`Run ${F}npm i${F}`)).toBe("Run npm i");
  });
});
