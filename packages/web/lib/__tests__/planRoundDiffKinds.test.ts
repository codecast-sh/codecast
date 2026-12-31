import { describe, expect, test } from "bun:test";
import { diffPlanRounds, placeEarlierNote, planUnits } from "../planRoundDiff";

// What a plan block carries besides its words (a link's target, a checkbox, an indent), and what must NOT count: the page draws it
// the same. Every kind a reviewer found read as "No changes" is here, with the label the view puts on the block.

const plan = (...blocks: string[]) => blocks.join("\n\n");
const run = (a: string, b: string) => diffPlanRounds(a, b);
const labelsOf = (a: string, b: string) => run(a, b).diff.units.flatMap((u) => (u.labels ?? []).map((l) => l.name));

/** The two rounds differ, and the block that changed says what kind of change it is. */
function expectLabel(a: string, b: string, label: string) {
  const { diff } = run(a, b);
  expect(diff.same, `${JSON.stringify(a)} -> ${JSON.stringify(b)} read as no changes`).toBe(false);
  expect(labelsOf(a, b)).toContain(label);
}

describe("a change the words do not show is a change, with its label", () => {
  test("a link that points somewhere else", () => {
    expectLabel("see [the docs](https://a.example/x) now", "see [the docs](https://b.example/x) now", "Link");
    const l = run("see [the docs](https://a.example/x) now", "see [the docs](https://b.example/x) now").diff.units[0].labels!.find((x) => x.name === "Link")!;
    expect([l.was, l.now]).toEqual(["https://a.example/x", "https://b.example/x"]);
  });
  test("a link taken off, or put on, the same words", () => {
    expectLabel("see [the docs](https://a.example/x) now", "see the docs now", "Link");
    expectLabel("see the docs now", "see [the docs](https://a.example/x) now", "Link");
  });
  test("a link's title", () => {
    expectLabel('[a](https://x.test "one")', '[a](https://x.test "two")', "Link");
  });
  test("a reference link whose definition moved", () => {
    expectLabel("read [it][r] now\n\n[r]: https://a.example", "read [it][r] now\n\n[r]: https://b.example", "Link");
  });
  test("an image's source and its alt text, on a paragraph that holds nothing else", () => {
    expectLabel("![logo](a.png)", "![logo](b.png)", "Image");
    expectLabel("![logo](a.png)", "![mark](a.png)", "Image");
    expectLabel("![logo][i]\n\n[i]: a.png", "![logo][i]\n\n[i]: b.png", "Image");
  });
  test("a task box ticked or unticked", () => {
    expectLabel("- [x] ship it", "- [ ] ship it", "Checkbox");
    expectLabel("- [ ] ship it", "- [x] ship it", "Checkbox");
    expectLabel("- ship it", "- [ ] ship it", "Checkbox");
  });
  test("a strike or bold taken away, or code turned plain", () => {
    expectLabel("ship **this** now", "ship this now", "Formatting");
    expectLabel("~~old~~ plan", "old plan", "Formatting");
    expectLabel("run `make` now", "run make now", "Formatting");
    expectLabel("ship *this* now", "ship **this** now", "Formatting");
  });
  test("a hard line break kept or lost", () => {
    expectLabel("first line  \nsecond line", "first line second line", "Line break");
    expectLabel("first line\\\nsecond line", "first line\nsecond line", "Line break");
  });
  test("code indented differently, so a line leaves its block", () => {
    const a = "```py\nif ready:\n    deploy()\n```";
    const b = "```py\nif ready:\ndeploy()\n```";
    expectLabel(a, b, "Indentation");
    expect(placeEarlierNote({ quote: "deploy()", block_index: 0 }, run(a, b).was, run(a, b).diff).state).toBe("changed");
  });
  test("two shell lines joined into one", () => {
    expectLabel("```sh\nnpm ci\nnpm test\n```", "```sh\nnpm ci && npm test\n```", "Lines");
    expectLabel("```sh\nnpm ci\nnpm test\n```", "```sh\nnpm ci\n\nnpm test\n```", "Lines");
  });
  test("a code block in another language", () => {
    expectLabel("```js\nrun()\n```", "```ts\nrun()\n```", "Language");
    expectLabel("```\nrun()\n```", "```sh\nrun()\n```", "Language");
  });
  test("spaces inside a code line count", () => {
    expectLabel("```py\nx  = 1\n```", "```py\nx = 1\n```", "Whitespace");
  });
  test("list numbers, numbered to bulleted, and nesting", () => {
    expectLabel("1. one\n2. two", "3. one\n4. two", "Numbering");
    expectLabel("1. one\n2. two", "- one\n- two", "List type");
    expectLabel("- one\n- two", "- one\n  - two", "Nesting");
    expectLabel("- one\n  - two", "- one\n  1. two", "Nesting");
  });
  test("a numbered list that starts over after another one: 1 2 3 4 becomes 1 2 1 2", () => {
    expectLabel("1. a\n2. b\n3. c\n4. d", "1. a\n2. b\n1) c\n2) d", "Numbering");
    const { diff } = run("1. a\n2. b\n3. c\n4. d", "1. a\n2. b\n1) c\n2) d");
    expect(diff.units.map((u) => u.mark)).toEqual(["same", "same", "changed", "changed"]);
    // The first of the two lists reads as it did, and a bulleted list before a numbered one has no number to start over.
    expect(run("1. a\n2. b\n1) c", "1. a\n2. b\n1) c").diff.same).toBe(true);
    expect(run("- a\n\n1. c", "1. c").diff.counts).toEqual({ added: 0, changed: 0, removed: 1 });
  });
  test("table alignment", () => {
    expectLabel("| a | b |\n| - | - |\n| 1 | 2 |", "| a | b |\n| - | :-: |\n| 1 | 2 |", "Alignment");
  });
  test("text outside the blocks the page numbers: a <details> tag and an HTML comment are drawn, so a change there counts", () => {
    const a = plan("intro", "<details>\n<summary>More</summary>", "inside text", "</details>", "closing");
    const b = plan("intro", "<details>\n<summary>Less</summary>", "inside text", "</details>", "closing");
    expectLabel(a, b, "HTML");
    expectLabel(plan("intro", "<!-- keep this off the plan -->", "closing"), plan("intro", "<!-- put this on the plan -->", "closing"), "HTML");
    expectLabel(plan("intro", "closing"), plan("intro", "<!-- new note -->", "closing"), "HTML");
    expectLabel(plan("intro", "<!-- gone -->", "closing"), plan("intro", "closing"), "HTML");
  });
  test("text inside a <details> block is a block like any other", () => {
    const a = plan("<details>\n<summary>More</summary>", "the old steps", "</details>");
    const b = plan("<details>\n<summary>More</summary>", "the new steps", "</details>");
    const { diff } = run(a, b);
    expect(diff.same).toBe(false);
    expect(diff.units.map((u) => u.mark)).toEqual(["changed"]);
  });
  test("a footnote's text, on the block that points at it and on the footnotes at the end", () => {
    const a = "see this[^1] now\n\nlast\n\n[^1]: the old note";
    const b = "see this[^1] now\n\nlast\n\n[^1]: the new note";
    expectLabel(a, b, "Footnote");
    const { diff, now } = run(a, b);
    expect(now.map((u) => u.kind)).toEqual(["para", "para", "block"]);
    expect(diff.units.map((u) => u.mark)).toEqual(["changed", "same", "changed"]);
    expect(diff.units[2].words?.length).toBeGreaterThan(0);
  });
  test("a heading's depth and a block turned into another kind of block", () => {
    expectLabel("# Plan", "## Plan", "Level");
    expectLabel("Plan steps here", "## Plan steps here", "Type");
  });
  test("the label names more than one thing when more than one changed, and sits beside marked words too", () => {
    const { diff } = run("read [the old docs](https://a.example/x) now", "read [the new docs](https://b.example/x) now");
    const u = diff.units[0];
    expect(u.mark).toBe("changed");
    expect(u.words?.length).toBeGreaterThan(0);
    expect(u.labels?.map((l) => l.name)).toEqual(["Link"]);
  });
  test("the same words carrying the same thing in another place", () => {
    expectLabel("**a** b c", "a **b** c", "Formatting");
    expectLabel("a\\\nb c d", "a b c\\\nd", "Line break");
    expectLabel("[here](u) and here", "here and [here](u)", "Link");
    expectLabel("a ![i](u) b", "![i](u) a b", "Image");
    expectLabel("- a\n  - b\n    - c\n  - d", "- a\n  - b\n  - c\n    - d", "Nesting");
    expectLabel("- p\n  - [x] a\n  - a", "- p\n  - a\n  - [x] a", "Checkbox");
  });
  test("what sits inside a list item or a quote", () => {
    const item = (lang: string, last: string) => `- do\n\n  \`\`\`${lang}\n  if x:\n      a()\n  ${last}\n  \`\`\``;
    expectLabel(item("py", "    b()"), item("py", "b()"), "Indentation");
    expectLabel(item("py", "b()"), item("sh", "b()"), "Language");
    expectLabel("> # a", "> a", "Layout");
    expectLabel("> a\n>\n> b", "> a b", "Layout");
    expectLabel("> `a`", "> ```\n> a\n> ```", "Layout");
    expectLabel("[x][r]\n\n> [r]: https://a.example", "[x][r]\n\n> [r]: https://b.example", "Link");
  });
  test("a link inside a footnote, and a footnote that points at itself or at another", () => {
    const a = "a[^1]\n\n[^1]: see [x](https://a.example)";
    const b = "a[^1]\n\n[^1]: see [x](https://b.example)";
    expect(run(a, b).diff.units.map((u) => u.labels?.map((l) => l.name))).toEqual([["Footnote"], ["Link"]]);
    expectLabel("a[^1]\n\n[^1]: loop [^1]", "a[^1]\n\n[^1]: loops [^1]", "Footnote");
    expect(planUnits("a[^1]\n\n[^1]: see [^2]\n\n[^2]: end").map((u) => u.text)).toEqual(["a1", "Footnotes see 2 \u21a9 end \u21a9"]);
  });
  test("a text that is only a comment, and a comment moved past the first block", () => {
    expectLabel("<!-- a -->", "<!-- b -->", "HTML");
    expectLabel("<!-- a -->\n\n---", "---\n\n<!-- a -->", "HTML");
  });
  test("each of several links has its own old and new, up to three, and the rest are counted", () => {
    const links = (host: string, n: number) => Array.from({ length: n }, (_, i) => `[l${i}](https://${host}.example/${i})`).join(" ");
    expect(run(links("a", 2), links("b", 2)).diff.units[0].labels).toEqual([0, 1].map((i) => ({ name: "Link" as const, was: `https://a.example/${i}`, now: `https://b.example/${i}` })));
    const five = run(links("a", 5), links("b", 5)).diff.units[0].labels!;
    expect(five.length).toBe(4);
    expect(five[3]).toEqual({ name: "Link", more: 2 });
  });
  test("a changed block with no marked word and no named reason says it was rewritten", () => {
    const long = (w: string) => `${w} ${"alpha beta gamma delta ".repeat(400)}`;
    const { diff } = run(long("first"), long("second"));
    expect(diff.units[0].mark).toBe("changed");
    expect(diff.units[0].words).toBeUndefined();
    expect(diff.units[0].labels?.map((l) => l.name)).toEqual(["Rewritten"]);
  });
});

describe("a rewrite the page draws the same stays the same", () => {
  const same = (a: string, b: string) => {
    const { diff } = run(a, b);
    expect(diff.same, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(true);
  };
  test("table padding and dashes", () => {
    same("|a|b|\n|-|-|\n|1|2|", "| a    | b  |\n| ------ | --- |\n| 1    | 2  |");
  });
  test("a soft wrap moved inside a paragraph", () => {
    same("one two three four five six seven", "one two three\nfour five six seven");
    same("one two three four five six seven", "one two three four five\nsix seven");
  });
  test("the bullet character and the emphasis character", () => {
    same("- one\n- two", "* one\n* two");
    same("- one\n- two", "+ one\n+ two");
    same("an _x_ and __y__", "an *x* and **y**");
  });
  test("a numbered list's closing mark, a fence's character, a setext heading", () => {
    same("1. one\n2. two", "1) one\n2) two");
    same("```sh\nrun\n```", "~~~sh\nrun\n~~~");
    same("Title\n=====\n\nbody", "# Title\n\nbody");
  });
  test("line ends: a plan saved with CRLF (or a bare CR) is the plan saved with LF, in a code block, a title and a list", () => {
    same("```sh\nnpm ci\nnpm test\n```", "```sh\r\nnpm ci\r\nnpm test\r\n```");
    same("# Title\n\nbody text\nsecond line\n\n- a\n- b\n\n```ts\nlet x = 1\n\nlet y = 2\n```", "# Title\r\n\r\nbody text\r\nsecond line\r\n\r\n- a\r\n- b\r\n\r\n```ts\r\nlet x = 1\r\n\r\nlet y = 2\r\n```");
    same("one\n\n```sh\nrun\nagain\n```", "one\r\r```sh\rrun\ragain\r```");
  });
  test("a rule written another way", () => {
    same(plan("a", "---", "b"), plan("a", "***", "b"));
  });
  test("a link written inline, by reference or as an autolink, to the same place", () => {
    same("see [x](https://a.example \"T\") now", "see [x][r] now\n\n[r]: https://a.example \"T\"");
    same("see <https://a.example> now", "see [https://a.example](https://a.example) now");
  });
  test("an entity and the character it stands for", () => {
    same("fish &amp; chips", "fish & chips");
  });
  test("a definition no block uses", () => {
    same("plain text", "plain text\n\n[unused]: https://a.example");
  });
  test("a task box that stays as it was", () => {
    same("- [x] ship\n- [ ] test", "* [x] ship\n* [ ] test");
  });
});

describe("blocks that hold no words", () => {
  test("a rule replaced by an image is a removed block and a new block, never one changed block", () => {
    const { diff } = run(plan("a", "---", "b"), plan("a", "![pic](p.png)", "b"));
    expect(diff.counts).toEqual({ added: 1, changed: 0, removed: 1 });
  });
  test("an image alone swapped for another reads as changed, with its label", () => {
    const { diff } = run(plan("a", "![one](1.png)", "b"), plan("a", "![two](2.png)", "b"));
    expect(diff.counts).toEqual({ added: 0, changed: 1, removed: 0 });
    expect(diff.units[1].labels?.map((l) => l.name)).toEqual(["Image"]);
  });
  test("an image that is added, and one that is removed, are counted", () => {
    expect(run(plan("a", "b"), plan("a", "![pic](p.png)", "b")).diff.counts).toEqual({ added: 1, changed: 0, removed: 0 });
    expect(run(plan("a", "![pic](p.png)", "b"), plan("a", "b")).diff.counts).toEqual({ added: 0, changed: 0, removed: 1 });
  });
  test("a rule that moved is not lost", () => {
    const { diff } = run(plan("a", "---", "b", "c"), plan("a", "b", "---", "c"));
    expect(diff.same).toBe(false);
  });
  test("the blocks the page draws are the blocks the model counts: an HTML comment and a footnote section", () => {
    expect(planUnits(plan("a", "<!-- note -->", "b")).map((u) => u.kind)).toEqual(["para", "para"]);
    expect(planUnits("a[^1]\n\n[^1]: note").map((u) => u.kind)).toEqual(["para", "block"]);
    expect(planUnits("a\n\n[^1]: never used").map((u) => u.kind)).toEqual(["para"]);
  });
});

describe("placing many earlier notes", () => {
  test("past the work budget a note is looked for on its own block only, and a note on its own block is still placed", async () => {
    const { changesView, PLACE_WORK_BUDGET } = await import("../planChanges");
    const blocks = 400;
    const mk = (tag: string) => Array.from({ length: blocks }, (_, i) => `Paragraph ${i} ${tag} says the work goes on as planned`).join("\n\n");
    const afford = Math.floor(PLACE_WORK_BUDGET / blocks);
    const note = (i: number, quote: string, at: number) => ({ _id: `n${i}`, plan_id: "p", round: 1, quote, body: "b", block_index: at, created_at: i, sent_at: 1 });
    const sent = Array.from({ length: afford + 5 }, (_, i) => note(i, `Paragraph ${i + 1} old says the work goes on as planned`, i));
    const view = changesView(mk("old"), mk("new"), 1, sent);
    // A note whose quote moved off its block: found by the full search while the budget lasts, "lost" after it.
    expect(view.notes[0].place.state).not.toBe("lost");
    expect(view.notes[afford + 1].place.state).toBe("lost");
    // A note on the block it quotes is placed whatever the budget.
    const own = changesView(mk("old"), mk("new"), 1, [...sent, note(afford + 10, "Paragraph 300 old says the work goes on as planned", 300)]);
    expect(own.notes.at(-1)!.place.state).toBe("changed");
  });
});
