// The shapes a privacy review of the walk found (ZEBRA stands for reasoning, and is never said), and a test for
// each rule of the walk and the scanner that nothing else held up.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE as CUT, READ_ALOUD_INPUT_MAX, READ_ALOUD_START_NOTE as START, readAloudChunks, speakableText } from "./readAloud";

const F = "```";
const Z = "ZEBRA";
const nl = (...s: string[]) => s.join("\n");

/** [name, text, what is said]. */
export const ROWS: Array<[name: string, text: string, said: string]> = [
  // 1. A real closer in a fence left open in the reasoning. A bare closer in a fence is never a mention.
  ["1 a fence left open, the closer, then a fence after words", nl(`${Z} plan.`, F, "ls", "</think>", `Run this: ${F}bash`, "npm i", F, "Done."), START],
  ["1 the same after a bullet", nl(`- ${Z} plan.`, `- ${F}`, "ls", "</think>", `Run this: ${F}bash`, "npm i", F, "Done."), START],
  ["1 the same after a checkbox", nl(`- ${Z} plan.`, `- [ ] ${F}`, "ls", "</think>", `Run this: ${F}bash`, "npm i", F, "Done."), START],
  ["1 the same after bold text", nl(`${Z} plan.`, `**Plan** ${F}`, "ls", "</think>", `Run this: ${F}bash`, "npm i", F, "Done."), START],
  ["1 the closer and a fence on one line", nl(`${Z} plan.`, F, "ls", `</think>${F}ts`, "run x", F, "Done."), START],
  ["1 no fence left open at all", nl(`${Z} plan.`, F, "ls", "</think>", F, "Done."), START],
  ["1 a fence with a language in the reasoning", nl(`${Z} plan.`, `${F}js`, "ls", "</think>", F, "Done words here."), START],
  ["1 a string is still a mention", nl("Use this template:", F, `const s = "</think>";`, F, "Then go."), "Use this template:\nThen go."],
  // 2. A closer between two spans is in neither.
  ["2 between two spans", `${Z} so I return \`x\`</think>\`y\` is right.`, `${START}\ny is right.`],
  ["2 alone in its span is still a mention", "Use `</think>` then `y` is right.", "Use then y is right."],
  ["2 a stray backtick before the span", `${Z} one \` stray and \`</think>\` here.`, START],
  // 3. A long span that holds a mark keeps it.
  ["3 a span over the line piece", nl(`${Z} ${"w ".repeat(30)}\`${"c".repeat(700)}</think>${"c".repeat(100)}\` rest of it.`, "", "Answer."), `${START}\nAnswer.\n${CUT}`],
  // 4. [REASONING] and [SCRATCHPAD] with both ends.
  ["4 a quoted closer inside", `[REASONING]${Z} "[/REASONING]" more[/REASONING]\n\nAnswer.`, CUT],
  ["4 an opener inside an opener", `[REASONING]${Z}1 [REASONING] b[/REASONING]\n\nAnswer.`, CUT],
  ["4 scratchpad the same", `[SCRATCHPAD]${Z} '[/SCRATCHPAD]' y[/SCRATCHPAD] Answer.`, CUT],
  ["4 a pair after a pair", `Hi. [REASONING]${Z}[/REASONING] Mid. [REASONING]${Z}[/REASONING] Done.`, "Hi. Mid. Done."],
  ["4 nested pairs", `Hi. [REASONING]${Z} [REASONING]${Z}[/REASONING] ${Z}[/REASONING] Done.`, "Hi. Done."],
  ["4 a lone opener is prose", "Set [REASONING] to high in the config. Then more words.", "Set [REASONING] to high in the config. Then more words."],
  // 5. gpt-oss
  ["5 assistantfinal named inside the analysis", `analysis${Z} the word assistantfinal marks it. more ${Z}assistantfinalAnswer here.`, `${START}\nAnswer here.`],
  ["5 words before a final channel", `${Z} hmm<|channel|>final<|message|>Answer<|return|>`, `${START}\n<|channel|>final<|message|>Answer<|return|>`],
  ["5 a final channel after a block is the answer", `<|channel|>analysis<|message|>${Z}<|end|><|start|>assistant<|channel|>final<|message|>Done.<|return|>`, "<|start|>assistant<|channel|>final<|message|>Done.<|return|>"],
  ["5 a final message, then an end token and a function tag within its reach", `<|channel|>final<|message|>Answer<|return|>\n${Z}b <|call|>\n<function=x>"${Z}c"\n${Z}d</function>`, START],
  // 6. Spans of different lengths.
  ["6 a run of two against a run of three", "Say ``one two three four five six seven eight nine ten eleven``` now.", "Say one two three four five six seven eight nine ten eleven now."],
  ["6 a run of three against two inside", "Say ```one two three four five six seven eight nine ten eleven`` now.", "Say one two three four five six seven eight nine ten eleven now."],
  ["6 a longer span that holds a shorter run is code", "Run ``a ` b one two three four five six seven eight nine ten eleven`` now.", "Run now."],
  ["6 a span over the lines of a list item", nl("- use `a long command that goes on", "  and on until it ends` then say this", "- next one"), "use then say this\nnext one."],
  ["6 a list item with a span that closes", nl("- use `ls` now", "- next one"), "use ls now.\nnext one."],
  // 7. Link definitions
  ["7 a warning label", "[WARNING]: this migration deletes the users table, take a backup first.", "[WARNING]: this migration deletes the users table, take a backup first."],
  ["7 a footnote", "[^1]: Footnote text that is said aloud here.", "Footnote text that is said aloud here."],
  ["7 a link definition goes", nl("Text.", "", `[docs]: https://example.com/docs "The docs"`, "[b]: <https://x.dev/a b>", "[c]: ./local/path.md", "", "After."), "Text.\nAfter."],
  // 8. An end of turn token
  ["8 an end of turn at the end", "All good, tests pass.<|im_end|>", "All good, tests pass."],
  ["8 an end of turn and a line after", "All good, tests pass.<|im_end|>\nMore here.", `${START}\nMore here.`],
  ["8 a gpt-oss end at the end still closes", `${Z} plan<|end|>`, START],
  // Ashot's table of the review of 43dac6d37, one row each.
  ["B1 a closer, then a fence after words with a blank line in the code", nl(`The customer ${Z} churned.`, "", `</think>`, `Run this: ${F}sh`, `run ${Z}2`, "", `more ${Z}3`, F, "", "Done."), `${START}\nRun this:\nDone.`],
  ["B2 a closer between two spans", `The customer is ${Z}, so I will say \`bun test\`</think>\`bun test\` is the command.`, `${START}\nbun test is the command.`],
  ["B3 a fence that never closes, the closer, then a fence after words", nl(`${Z} plan.`, `${F}sh`, `ls ${Z}2`, "</think>", `Run this: ${F}sh`, `run ${Z}3`, F, "Done."), START],
  ["B4 an odd backtick, the closer inside a span of over 600 characters", `It is ${Z} and don\`t say it, ${"more words of the plan go on here ".repeat(20)}</think> Answer words.`, START],
  ["B5 a quoted closing bracket before the real one", `[REASONING]The customer is ${Z} and I end with "[/REASONING]" before ${Z}2.[/REASONING]\n\nAnswer here.`, CUT],
  // What follows a closer on a table row or a box line is outside the table and the box.
  ["B6 a closer on a table row, a fence on the row", nl("| a | b |", "|---|---|", `| ${Z} | y | </think>${F}`, "run x", F, "", "Words."), `${START}\nWords.`],
  ["B7 a closer on a box rule, a fence after it", nl(`\`★ Insight ─────────\``, `So ${Z}.`, `\`─────────\`</think>${F}sh`, `run ${Z}2`, F, "", "Done words."), `${START}\nDone words.`],
  // A fence that starts after words is where code starts: the paragraph above it ends there.
  ["B8 words, a fence after words, a stray backtick in its code", nl(`${Z}</think>`, "Words after.", `Run: ${F}sh`, "code with ` tick", F, "More words."), `${START}\nWords after. Run:\nMore words.`],
  ["B9 a fence after words on a later line of the paragraph", nl(`${Z}</think>Plain words.`, `Run this: ${F}sh`, "ls", F, "Done."), `${START}\nPlain words. Run this:\nDone.`],
  // A fence start inside a fence, a quoted closer in it: still a mention.
  ["B10 a string in a fence that holds a fence start", nl("Notes:", `${F}ts`, `const s = "</think>";`, `Run this: ${F}sh`, "ls", F, "Then words."), "Notes:\nThen words."],
  // The closers of the paired brackets, with no opener.
  ["B11 a leftover [/REASONING]", `Hmm ${Z} here [/REASONING] Answer words.`, `${START}\nAnswer words.`],
  ["B12 a leftover [/SCRATCHPAD] on its own line", nl(`Hmm ${Z}`, "[/SCRATCHPAD]", "Answer words."), `${START}\nAnswer words.`],
  // A Cursor tool call and the lines under it are dropped, whatever its name.
  ["B13 a tool call with a two word name", nl("Let me see.", "[Tool call] Read file", `  path: ${Z}`, "", "Done."), "Let me see.\nDone."],
  ["B14 a tool call prose line is still read", "[Tool call] rows are folded. They open on a click.", "[Tool call] rows are folded. They open on a click."],
  // A left-to-right mark inside a tag.
  ["B15 an invisible mark inside a closer", `${Z} hmm </th\u200Eink> Answer words.`, `${START}\nAnswer words.`],
];

describe("the review's shapes", () => {
  for (const [name, text, said] of ROWS) {
    test(name, () => {
      expect(speakableText(text)).toBe(said);
      expect(speakableText(text)).not.toContain(Z);
    });
  }
  test("1 the answer's closing fence is past the length cut", () => {
    const text = `${Z} plan.\n${F}\nls\n</think>\nRun this: ${F}bash\n${"npm install\n".repeat(Math.ceil(READ_ALOUD_INPUT_MAX / 12) + 100)}${F}\nDone.`;
    expect(text.indexOf(`${F}\nDone.`)).toBeGreaterThan(READ_ALOUD_INPUT_MAX);
    const said = speakableText(text);
    expect(said).not.toContain(Z);
    expect(readAloudChunks(text).chunks.join(" ")).not.toContain(Z);
  });
  test("a mark between two spans past the length cut", () => {
    const text = `${"plan ".repeat(Math.ceil(READ_ALOUD_INPUT_MAX / 5) + 100)}\n${Z} so I return \`x\`</think>\`y\` is right.`;
    const said = speakableText(text);
    expect(said).not.toContain("plan");
    expect(said).toStartWith(START);
  });
});

/** A reply of `head` and then more than the length cut of filler lines, then `beyond`: what is past the cut. */
const past = (head: string, beyond: string) => {
  let filler = "";
  while (head.length + filler.length < READ_ALOUD_INPUT_MAX + 300) filler += "filler words go on and on here.\n";
  return `${head}\n\n${filler}${beyond}`;
};

describe("a closer past the length cut is judged as the walk judges one", () => {
  const read = (beyond: string) => speakableText(past("Head words.", beyond));
  test("alone in a span it is a mention, and the head is read", () => {
    expect(read("a `</think>` b")).toStartWith("Head words.");
  });
  test("after an odd backtick in its paragraph it is real", () => {
    expect(read("an odd ` tick\na `</think>` b")).toBe(START);
  });
  test("a blank line ends the paragraph, so the odd backtick above does not count", () => {
    expect(read("an odd ` tick\n\na `</think>` b")).toStartWith("Head words.");
  });
  test("a fence start ends it too, and its own run counts as one", () => {
    expect(read("x ` y\n```\nz `</think>` w")).toBe(START);
    expect(read("x ` y\n\n```\nz `</think>` w")).toBe(START);
    expect(read("x ` y ` v\n```\n`</think>` w")).toBe(START);
  });
});

describe("each rule of the walk that nothing else held up", () => {
  test("a quote on one side of a closer in a fence is not a string", () => {
    expect(speakableText(nl(Z, "", `${F}ts`, `const s = "</think>';`, F, "", "Answer words."))).toBe(START);
  });
  test("a footnote that starts with an address is not a link definition", () => {
    expect(speakableText("[^1]: https://example.com/x\n\nAfter.")).toBe("link\nAfter.");
  });
  test("a label with a path after it and words is not a link definition, a title is allowed", () => {
    expect(speakableText("[NOTE]: docs/setup first, then run it.")).toBe("[NOTE]: docs/setup first, then run it.");
    expect(speakableText(`[NOTE]: docs/setup "Title"\n\nAfter.`)).toBe("After.");
  });
  test("lostInFence: a fence that never closes with a blank line and more code in it is announced when words were read", () => {
    expect(speakableText(nl("Intro words.", "", F, "code", "", "more code"))).toBe(`Intro words.\n${CUT}`);
  });
  test("lostInFence resets where a fence ends, so a later fence with no blank line says nothing", () => {
    expect(speakableText(nl(`> ${F}`, "> code", ">", "> more", "", "Then words.", "", F, "code only"))).toBe("Then words.");
  });
  test("a line piece that would end inside a span ends before it, and the code in it is dropped whole", () => {
    const span = `\`curl -H Authorization ${Z} https://example.com/v1/things\``;
    const said = speakableText(`${"word ".repeat(116)}${span} tail words go here and then ${"more ".repeat(20)}`);
    expect(said).toContain("tail words go here");
    expect(said).not.toContain(Z);
    expect(said).not.toContain("curl");
  });
  test("a closing fence is indented at most three spaces past its opener", () => {
    expect(speakableText(nl(F, "A", `    ${F}`, "B", F, "After words."))).toBe("After words.");
  });
  test("a search for a closer that found none is not repeated, so the budget is left for the next fence", () => {
    let said = "";
    // Each opener has an info string, so none is the closer of another, and none has a closer: each search would run to the end.
    for (let i = 0; i < 2000; i++) said += `> ${F}x\nquoted words.\n`;
    const reply = `${said}${nl(F, "code", F, "Final words go here.")}`;
    expect(reply.length).toBeLessThan(READ_ALOUD_INPUT_MAX);
    expect(speakableText(reply)).toEndWith("Final words go here.");
  });
  test("the searches together look at a bounded number of lines, and past that a fence has no closer", () => {
    let said = "";
    for (let k = 3; k < 90; k++) for (const ch of ["`", "~"]) said += `> ${ch.repeat(k)}x\nw\n`;
    for (let i = 0; i < 2600; i++) said += "plain w\n";
    const out = speakableText(`${said}${nl(F, "code", F, "Final words go here.")}`);
    expect(out).not.toContain("Final words go here.");
    expect(out).toEndWith(CUT);
  });
  test("a paragraph with an odd backtick still ends where it is twice as long as a paragraph may be", () => {
    const text = `an odd \` tick starts it\n${"more words in the same paragraph go on and on and on here. ".repeat(80).replace(/(.{70})/g, "$1\n")}`;
    expect(speakableText(text).split("\n").length).toBeGreaterThan(1);
  });
  test("a row of words and pipes with a rule that has no dash under it is not a table", () => {
    expect(speakableText(nl("Words | more", "| | |", "after words."))).toBe("Words | more | | | after words.");
  });
});
