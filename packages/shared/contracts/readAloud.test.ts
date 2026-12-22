import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CHUNK_CHARS, READ_ALOUD_MAX_CHUNKS, hasSpeakableText, readAloudChunks, speakChunks, speakableText } from "./readAloud";

const FENCE = "`".repeat(3);
const fenced = (body: string, lang = "ts") => `${FENCE}${lang}\n${body}\n${FENCE}`;
/** Built from pieces so no fixture holds a literal that looks like a key or a credentialed URL. */
const HASH = ["9fceb02", "d0ae598e95dc970b74767f19372d61af"].join("");

describe("speakableText: prose", () => {
  test("plain text is unchanged", () => {
    expect(speakableText("Done. The tests pass.")).toBe("Done. The tests pass.");
  });

  test("nothing in, nothing out", () => {
    expect(speakableText("")).toBe("");
    expect(speakableText(null)).toBe("");
    expect(speakableText(undefined)).toBe("");
    expect(speakableText("   \n\n  ")).toBe("");
  });

  test("paragraphs stay apart and lines of one paragraph join", () => {
    expect(speakableText("First line\nsecond line.\n\nNext paragraph.")).toBe("First line second line.\nNext paragraph.");
  });

  test("CRLF reads like LF", () => {
    expect(speakableText("One.\r\n\r\nTwo.")).toBe("One.\nTwo.");
  });

  test("emphasis marks go and the words stay", () => {
    expect(speakableText("This is **bold**, *italic*, __also bold__, _also italic_ and ~~gone wrong~~.")).toBe(
      "This is bold, italic, also bold, also italic and gone wrong.",
    );
  });

  test("snake_case and a multiplication sign survive", () => {
    expect(speakableText("Set max_retries to 3 * 4 = 12.")).toBe("Set max_retries to 3 * 4 = 12.");
  });

  test("entities and stray html tags are dropped", () => {
    expect(speakableText("Use <b>bold</b> &amp; <br/> more &lt;3")).toBe("Use bold & more <3");
  });

  test("a comparison is not a tag", () => {
    expect(speakableText("When a < b and c > d, stop.")).toBe("When a < b and c > d, stop.");
  });

  test("emoji and box drawing are not read", () => {
    expect(speakableText("Shipped \u{1F680} ✨ ─── done")).toBe("Shipped done");
  });

  test("terminal colour goes", () => {
    expect(speakableText("\u001b[32mPASS\u001b[0m all")).toBe("PASS all");
  });
});

describe("speakableText: structure", () => {
  test("headings are said with a pause", () => {
    expect(speakableText("# Summary\nAll good.\n## Next steps ##")).toBe("Summary.\nAll good.\nNext steps.");
  });

  test("a heading that ends in a hash keeps it", () => {
    expect(speakableText("# Why C#")).toBe("Why C#.");
  });

  test("setext underlines and rules are dropped", () => {
    expect(speakableText("Title\n=====\nBody\n\n---\n\nEnd")).toBe("Title\nBody\nEnd");
  });

  test("bullets lose their marks and each is a sentence", () => {
    expect(speakableText("- one\n* two\n+ three, done")).toBe("one.\ntwo.\nthree, done.");
  });

  test("numbered items keep their number", () => {
    expect(speakableText("1. install\n2) run")).toBe("1. install.\n2. run.");
  });

  test("task list boxes are dropped", () => {
    expect(speakableText("- [x] build\n- [ ] deploy")).toBe("build.\ndeploy.");
  });

  test("nested items read in order", () => {
    expect(speakableText("- a\n  - b\n    - c")).toBe("a.\nb.\nc.");
  });

  test("a block quote reads without its marker", () => {
    expect(speakableText("> quoted line\n>> deeper")).toBe("quoted line deeper");
  });

  test("link definitions and footnote marks are dropped", () => {
    expect(speakableText("See the docs[^1].\n\n[ref]: https://example.com/docs")).toBe("See the docs.");
  });

  test("html comments are dropped", () => {
    expect(speakableText("Before <!-- hidden\nnote --> after")).toBe("Before after");
  });
});

describe("speakableText: code", () => {
  test("a fenced block is dropped whole", () => {
    expect(speakableText(`Run this:\n${fenced("rm -rf build\nnpm test")}\nThen check.`)).toBe("Run this:\nThen check.");
  });

  test("a tilde fence and a longer fence both close correctly", () => {
    const longFence = "`".repeat(4);
    expect(speakableText(`A\n~~~\ncode\n~~~\nB\n${longFence}md\n${FENCE}\ninner\n${FENCE}\n${longFence}\nC`)).toBe("A\nB\nC");
  });

  test("an unterminated fence swallows the rest", () => {
    expect(speakableText(`Before\n${FENCE}\nconst x = 1;\nmore code`)).toBe("Before");
  });

  test("a message that is only code has nothing to say", () => {
    expect(speakableText(fenced("x"))).toBe("");
    expect(hasSpeakableText(fenced("x"))).toBe(false);
    expect(hasSpeakableText("hi")).toBe(true);
  });

  test("short inline code reads as a word", () => {
    expect(speakableText("Call `parseConfig` first.")).toBe("Call parseConfig first.");
  });

  test("long inline code is dropped", () => {
    expect(speakableText("Run `git log --oneline --decorate --graph --all --since=yesterday` now.")).toBe("Run now.");
  });
});

describe("speakableText: tables", () => {
  test("a table is said as its columns", () => {
    const md = "Results:\n\n| Name | Status | Time |\n| --- | :---: | ---: |\n| a | ok | 1s |\n| b | fail | 2s |\n\nDone.";
    expect(speakableText(md)).toBe("Results:\nTable with columns Name, Status and Time.\nDone.");
  });

  test("a one column table", () => {
    expect(speakableText("| Name |\n|---|\n| a |")).toBe("Table with columns Name.");
  });

  test("a table without outer pipes", () => {
    expect(speakableText("a | b\n--|--\n1 | 2")).toBe("Table with columns a and b.");
  });

  test("a pipe in prose is not a table", () => {
    expect(speakableText("Use a | b to pipe.")).toBe("Use a | b to pipe.");
  });
});

describe("speakableText: links and ids", () => {
  test("a link reads as its text", () => {
    expect(speakableText("See [the guide](https://example.com/very/long/path?x=1) for more.")).toBe("See the guide for more.");
  });

  test("a link with parentheses in its address", () => {
    expect(speakableText("[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) page")).toBe("wiki page");
  });

  test("an image reads as its alt text", () => {
    expect(speakableText("![a chart of latency](https://cdn.example.com/x.png) shows it.")).toBe("a chart of latency shows it.");
  });

  test("a reference link reads as its text", () => {
    expect(speakableText("Read [this][ref] now.")).toBe("Read this now.");
  });

  test("a bare host reads as the host, a long address as link", () => {
    expect(speakableText("Visit https://example.com/ today.")).toBe("Visit example.com today.");
    expect(speakableText("Open https://example.com/a/very/long/path?token=abc123 now.")).toBe("Open link now.");
  });

  test("punctuation after a url stays", () => {
    expect(speakableText("Go to <https://example.com/a/b>, then stop.")).toBe("Go to link, then stop.");
  });

  test("a link whose text is a url reads once", () => {
    expect(speakableText("[https://example.com/a/b](https://example.com/a/b)")).toBe("link");
  });

  test("uuids and hashes are dropped", () => {
    expect(speakableText("Row 3f2b8c1a-9d4e-4f6a-8b7c-1234567890ab was fixed in " + HASH + ".")).toBe("Row was fixed in.");
    expect(speakableText(`Commit ${HASH.slice(0, 7)} landed.`)).toBe("Commit landed.");
  });

  test("a long id with letters and digits is dropped, a long plain word is not", () => {
    expect(speakableText("Task k17abc9defghi2jklmn3opqrstu4 failed.")).toBe("Task failed.");
    expect(speakableText("It was internationalization.")).toBe("It was internationalization.");
  });

  test("a number or date is kept", () => {
    expect(speakableText("In 2026-12-22 we saw 1234567 requests.")).toBe("In 2026-12-22 we saw 1234567 requests.");
    expect(speakableText("Version 1.2.3 is out.")).toBe("Version 1.2.3 is out.");
  });

  test("a path reads as its file name", () => {
    expect(speakableText("Edit packages/web/lib/foo.ts and /etc/hosts.")).toBe("Edit foo.ts and hosts.");
  });

  test("and/or and client/server stay words", () => {
    expect(speakableText("Use and/or between client/server.")).toBe("Use and/or between client/server.");
  });
});

describe("speakableText: what a machine wrote", () => {
  test("reminders, thinking and tool call blocks are dropped with their contents", () => {
    const md = "Hi.<system-reminder>do not say this</system-reminder> <thinking>nor this</thinking>There.\n<function_results>output</function_results>";
    expect(speakableText(md)).toBe("Hi.\nThere.");
  });

  test("an insight box is dropped", () => {
    expect(speakableText("Intro.\n`★ Insight ─────`\nbody inside\n`──────`\nOutro.")).toBe("Intro.\nOutro.");
  });
});

describe("speakChunks", () => {
  test("short text is one chunk", () => {
    expect(speakChunks("One. Two.\nThree.")).toEqual({ chunks: ["One. Two. Three."], truncated: false });
  });

  test("nothing in, no chunks", () => {
    expect(speakChunks("")).toEqual({ chunks: [], truncated: false });
  });

  test("sentences pack up to the size and never split mid sentence", () => {
    const text = Array.from({ length: 6 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
    const { chunks } = speakChunks(text, 70);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(70);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join(" ")).toBe(text);
    for (const c of chunks) expect(c.endsWith(".")).toBe(true);
  });

  test("a sentence longer than a chunk is cut at spaces", () => {
    const text = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const { chunks } = speakChunks(text, 100);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    expect(chunks.join(" ")).toBe(text);
  });

  test("a word longer than a chunk is cut hard", () => {
    const { chunks } = speakChunks("x".repeat(250), 100);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
  });

  test("more than the cap is cut and says so", () => {
    const text = Array.from({ length: 200 }, (_, i) => `This is sentence ${i} of a very long reply.`).join(" ");
    const { chunks, truncated } = speakChunks(text, 100, 3);
    expect(chunks.length).toBe(3);
    expect(truncated).toBe(true);
  });

  test("the defaults hold what the server will pay for", () => {
    const { chunks, truncated } = readAloudChunks("word ".repeat(10_000));
    expect(chunks.length).toBe(READ_ALOUD_MAX_CHUNKS);
    expect(truncated).toBe(true);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(READ_ALOUD_CHUNK_CHARS);
  });

  test("a message of code gives no chunks", () => {
    expect(readAloudChunks(fenced("code"))).toEqual({ chunks: [], truncated: false });
  });
});
