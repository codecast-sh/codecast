// One walk over the lines decides where code is, and a closing machine tag the
// scanner leaves a mark for is judged by it. These rows are the review's inputs
// for the walk (ZEBRA is never said), then each rule on its own: a mark in
// inline code (B), in a fence (C), the insight box (D) and the words lost (E).
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE as CUT, READ_ALOUD_INPUT_MAX, READ_ALOUD_START_NOTE as START, readAloudChunks, speakableText } from "./readAloud";

const F = "```";
const Z = "ZEBRA";

/** The review's inputs and what is said of each. */
const ROWS: Array<[name: string, text: string, said: string]> = [
  ["1 a box with a fence that has a blank line", `Done.\n\n\`★ Insight ─────────\`\n- The guard works like this:\n${F}ts\nconst a = 1;\n\nconst b = ${Z}1;\n${F}\n\`─────────\`\n\nAll tests pass.`, "Done.\nAll tests pass."],
  ["1 the same with no closing rule", `Done.\n\n\`★ Insight ─────────\`\n- The guard works like this:\n${F}ts\nconst a = 1;\n\nconst b = ${Z}1;\n${F}\n\nAll tests pass.`, "Done.\nAll tests pass."],
  ["1 the same with CRLF", `Done.\r\n\r\n\`★ Insight ─────────\`\r\n- The guard works like this:\r\n${F}ts\r\nconst a = 1;\r\n\r\nconst b = ${Z}1;\r\n${F}\r\n\`─────────\`\r\n\r\nAll tests pass.`, "Done.\nAll tests pass."],
  ["2 a fence that mentions the header", `Format:\n${F}\n★ Insight\npoints\n${F}\nThen this runs.\n\n${F}\nrun ${Z}1\n${F}\nDone.`, "Format:\nThen this runs.\nDone."],
  ["3 a closer inside a box", `${Z}1 is the reasoning.\n\n★ Insight ─────\nWe should stop.</think>\n─────\n\nThe answer is four.`, `${START}\nThe answer is four.`],
  ["3 the closer on its own line", `${Z}1 is the reasoning.\n\n★ Insight ─────\nWe should stop.\n</think>\n─────\n\nThe answer is four.`, `${START}\nThe answer is four.`],
  ["4 a closer on a table row", `${Z}1 is the reasoning.\n\n| a | b |\n|---|---|\n| 1 | 2 |</think>\n\nThe answer is four.`, `${START}\nThe answer is four.`],
  ["5 a closer glued to a closing fence", `Plan ${Z}1.\n${F}sh\nls\n${F}</think>\n\nRun this:\n\n${F}sh\nrun ${Z}2\n${F}\n\nDone.`, `${START}\nRun this:\nDone.`],
  ["6 a fence left open in the reasoning", `Plan ${Z}1.\n${F}\nls\n</think>\nRun this:\n${F}\nrun ${Z}2\n${F}\nDone.`, START],
  ["7 the same in a quote", `Plan ${Z}1.\n> ${F}\n> ls\n</think>\nAnswer.\n\n> ${F}\n> x\n> ${F}`, START],
  ["8 a fence left open at the end", `Plan.\n${F}\n</think>\n${F}\nprose\n${F}\ncode ${Z}1`, START],
  ["8 a string in a fence, then a fence left open", `${F}\n"</think>"\n${F}\nprose here\n${F}\ncode ${Z}1`, "prose here"],
  ["8 a fence that never closes", `${F}\n</think>\nexport ${Z}1`, CUT],
  ["9 an odd backtick before the closer", `${Z}1 calls \`foo\nbar\` first.</think>Use \`baz\` here.`, `${START}\nUse baz here.`],
  ["9 a lone backtick", `${Z}1 the \` char is odd.</think>Use \`baz\` here.`, START],
  ["10 a span that is not only the mark", `Use \`cat </think>\` then \`run ${Z}1\` now.`, START],
  // Ashot's table for ec2bb2081, one row each (the same at speakMessage in the convex test)
  ["A1 the closer glued to the reasoning's closing fence", `The customer ${Z}1 churned.\n\n${F}sh\ncurl -H "X-Trace: ${Z}2" x\n${F}</think>\n\nRun it:\n\n${F}sh\nrun ${Z}3\n${F}\n\nDone.`, `${START}\nRun it:\nDone.`],
  ["A2 a fence never closed, then an answer with code", `The customer ${Z}1 churned.\n\n${F}sh\nls\n</think>\n\nAnswer here.\n\n${F}sh\nrun ${Z}2\n${F}`, START],
  ["A3 an odd backtick on the closer's line", `${Z}1 is the customer, use \`bun test</think>The answer is \`bar\`.`, START],
  ["A4 a table whose last row ends in the closer", `The customer ${Z}1 churned.\n\n| a | b |\n|---|---|\n| 1 | 2 </think> |\n\nAnswer here.`, `${START}\nAnswer here.`],
  ["A5 an insight box holding the closer", `The customer ${Z}1 churned.\n\n★ Insight ─────\nWe stop here </think>\n─────\n\nAnswer here.`, `${START}\nAnswer here.`],
  ["A6 one span over several lines, the closer on its second", `The customer ${Z}1 churned.\n\nRun \`curl -H "X-Trace: ${Z}2"\n  </think> --data x\` link now.`, START],
  ["C a fence with a language inside another one", `${Z}1 plan.\n${F}\n${F}ts\n</think>\n${F}\n\nAnswer here.\n\n${F}sh\nrun ${Z}2\n${F}`, START],
  ["a mark alone in its span is a mention", "Use `</think>` then `run` now.", "Use then run now."],
  ["a string in a fence closed with a command after", `${F}\n"</think>"\n${F}\n\nThen run it.\n\n${F}sh\nrun ${Z}1\n${F}`, "Then run it."],
  ["a bare mark in a fence closed with a command after", `${F}\n</think>\n${F}\n\nThen run it.\n\n${F}sh\nrun ${Z}1\n${F}`, CUT],
];

describe("the walk", () => {
  for (const [name, text, said] of ROWS) {
    test(name, () => {
      const spoken = speakableText(text);
      expect(spoken).toBe(said);
      expect(spoken).not.toContain(Z);
      expect(readAloudChunks(text).chunks.join(" ")).not.toContain(Z);
    });
  }
});

describe("a mark in inline code (rule B)", () => {
  test("is a mention only when it stands alone in its own span, of any length", () => {
    expect(speakableText("Use `</think>` and ``[/THINK]`` here.")).toBe("Use and here.");
    expect(speakableText("Use ` </think> ` here.")).toBe("Use here.");
  });
  test("a span with other words in it, or runs of different length, is a real closer", () => {
    expect(speakableText(`${Z} \`a </think>\` b`)).toBe(START);
    expect(speakableText(`${Z} \`\`</think>\` b`)).toBe(START);
    expect(speakableText(`${Z} \`</think>\`\` b`)).toBe(START);
  });
  test("after a real closer an odd number of backtick runs in the rest of its paragraph hides the rest", () => {
    expect(speakableText(`${Z} </think> Use \`a and ${Z}2.`)).toBe(START);
    expect(speakableText(`${Z} </think> Use \`a\` and b.`)).toBe(`${START}\nUse a and b.`);
    expect(speakableText(`${Z} </think> Use \`a\nmore ${Z}2 \`b\`.\n\nNext.`)).toBe(`${START}\nNext.\n${CUT}`);
  });
  test("what is hidden is said, also when nothing else is left", () => {
    expect(speakableText(`Before. ${Z} </think> Use \`a and ${Z}2.`)).toBe(START);
    expect(speakableText(`${Z} </think>\nOne.\n\n${Z} </think> Use \`a and ${Z}2.\n\nNext.`)).toBe(`${START}\nNext.\n${CUT}`);
  });
});

describe("a mark in a fence (rule C)", () => {
  test("is a mention only as a string: a quote or a backtick before it, a quote, a backtick or a backslash after it", () => {
    expect(speakableText(`${F}\n"</think>"\n${F}\n\nThen.`)).toBe("Then.");
    expect(speakableText(`> ${F}\n> '</think>'\n> ${F}\n\nThen.`)).toBe("Then.");
    expect(speakableText(`${F}\necho \`</think>\`\n${F}\n\nThen.`)).toBe("Then.");
    expect(speakableText(`${F}\nx = "</think>\\n"\n${F}\n\nThen.`)).toBe("Then.");
    // the same with the fence never closed
    expect(speakableText(`Use this:\n${F}\nx = "</think>"\nmore code`)).toBe("Use this:");
  });
  test("is not when it is bare, however the fences around it pair up: nothing before or after is read", () => {
    expect(speakableText(`${F}\n</think>\n${F}\n\nThen.`)).toBe(CUT);
    expect(speakableText(`> ${F}\n> </think>\n> ${F}\n\nThen.`)).toBe(CUT);
    // a fence run after it, of any word or length
    expect(speakableText(`${Z}1 plan.\n${F}\n</think>\n${F}ts\nrun ${Z}2\n${F}\nDone.`)).toBe(START);
    expect(speakableText(`${Z}1 plan.\n${F}\n</think>\n${"`".repeat(5)}\nrun ${Z}2\n${F}\nDone.`)).toBe(START);
    expect(speakableText(`${Z}1 plan.\n${F}\n</think>\n~~~\nrun ${Z}2\n${F}\nDone.`)).toBe(START);
    // shallower than the fence
    expect(speakableText(`${Z}1 plan.\n> ${F}\n> a\n</think>\nrun ${Z}2\n> ${F}\nDone.`)).toBe(START);
    // an open fence elsewhere in the message
    expect(speakableText(`${Z}1 plan.\n${F}\n</think>\n${F}\nSaid.\n${F}\nrun ${Z}2`)).toBe(START);
    expect(speakableText(`${F}\nrun ${Z}1\n${F}\nSaid.\n${F}\n</think>\n${F}\n${F}\nrun ${Z}2`)).toBe(START);
  });
  test("a mark in a fence that never closes: nothing before or after is read", () => {
    expect(speakableText(`Before ${Z}1.\n${F}\nls\n</think>\nAfter ${Z}2.`)).toBe(START);
  });
  test("is not read at all on a line that opens a fence: what follows may be code or words", () => {
    expect(speakableText(`Plan ${Z}1.\n${F}ts</think>\nrun ${Z}2\n${F}\nDone.`)).toBe(START);
    // the same where the fence is never closed, and where an answer with code follows
    expect(speakableText(`Plan ${Z}1.\n${F}sh</think>\nrun ${Z}2\n\nDone here, really.`)).toBe(START);
    expect(speakableText(`Plan ${Z}1.\n${F}</think>\nrun ${Z}2\n${F}\n\nAnswer sentence here.\n\n${F}\nrun ${Z}3\n${F}`)).toBe(START);
  });
  test("a closing line with marks after it closes the fence and the mark is outside", () => {
    expect(speakableText(`Plan ${Z}1.\n${F}\nls\n${F}</think>\nAnswer.`)).toBe(`${START}\nAnswer.`);
    expect(speakableText(`Plan ${Z}1.\n~~~\nls\n~~~</think>\nAnswer.`)).toBe(`${START}\nAnswer.`);
  });
});

describe("an insight box (rule D)", () => {
  const R = "─".repeat(9);
  test("its header carries the rule, so a sentence that mentions it is prose", () => {
    expect(speakableText(`Say \`★ Insight\` in a box.\n\nNext.`)).toBe("Say Insight in a box.\nNext.");
    expect(speakableText(`★ Insight\nBody words.\n\nNext.`)).toBe("Insight Body words.\nNext.");
  });
  test("ends at its closing rule or at the first blank line", () => {
    expect(speakableText(`★ Insight ${R}\nOne.\n${R}\nAfter.`)).toBe("After.");
    expect(speakableText(`★ Insight ${R}\nOne.\n\nAfter.`)).toBe("After.");
  });
  test("neither a rule nor a blank line inside a fence in the box ends it", () => {
    expect(speakableText(`★ Insight ${R}\n${F}\nrun ${Z}\n\n${R}\nmore ${Z}\n${F}\nTail ${Z}.\n${R}\n\nAfter.`)).toBe("After.");
    expect(speakableText(`★ Insight ${R}\n${F}\na\n\nb\n${F}\nTail.\n\nAfter.`)).toBe("After.");
  });
  test("a fence in the box that has a header in it is still a fence", () => {
    expect(speakableText(`Before.\n${F}\n★ Insight ${R}\nrun ${Z}\n${F}\nAfter.`)).toBe("Before.\nAfter.");
  });
  test("a mark in a box acts as anywhere else", () => {
    expect(speakableText(`${Z} x\n\n★ Insight ${R}\n\`</think>\` here.\n${R}\n\nAfter.`)).toBe(`${Z} x\nAfter.`);
    expect(speakableText(`${Z} x\n\n★ Insight ${R}\nstop</think>\n${R}\n\nAfter.`)).toBe(`${START}\nAfter.`);
  });
});

describe("words lost are said (rule E)", () => {
  test("a block with a label no reader can tell from a real one", () => {
    expect(speakableText("[Thinking] is the label we show.")).toBe(CUT);
    expect(speakableText("analysisResult was undefined, so I guarded it.")).toBe(CUT);
  });
  test("code that never closes and then reads as prose", () => {
    expect(speakableText(`Intro.\n\n${F}ts\nconst a = 1;\nThe rest is prose.`)).toBe(`Intro.\n${CUT}`);
    expect(speakableText(`Intro.\n\n${F}ts\nconst a = 1;\nconst b = 2;`)).toBe("Intro.");
  });
  test("code only says nothing", () => {
    expect(speakableText(`${F}\nls\n${F}`)).toBe("");
  });
});

describe("the smaller rules", () => {
  test("a Cursor tool call is the label and one name, then the end of the line", () => {
    expect(speakableText("[Tool call] rows are folded.\n  They open on a click.\n\nDone.")).toBe("[Tool call] rows are folded. They open on a click.\nDone.");
    expect(speakableText(`Hi.\n[Tool call] Shell\n  command: ${Z}\n\nDone.`)).toBe("Hi.\nDone.");
  });
  test("a sign between letters is not a tag", () => {
    expect(speakableText("x<y and y>z hold")).toBe("x<y and y>z hold");
    expect(speakableText('A <a href="x">link</a> and<br/> <br /> done.')).toBe("A link and done.");
  });
  test("[REASONING] and [SCRATCHPAD] are blocks with both ends, prose alone", () => {
    expect(speakableText(`A [REASONING] ${Z} [/REASONING] b. C [SCRATCHPAD] ${Z} [/SCRATCHPAD] d.`)).toBe("A b. C d.");
    expect(speakableText("Use [REASONING] as a label in the config.")).toBe("Use [REASONING] as a label in the config.");
    // A closer with no opener is a leftover, as </think> is: what is before it is not said.
    expect(speakableText("Use it as a label, and [/SCRATCHPAD] too.")).toBe(`${START}\ntoo.`);
  });
});

describe("lines that are cut", () => {
  test("a line longer than the limit cut inside a span, and an unmatched backtick before a piece boundary", () => {
    const long = `${"word ".repeat(200)}\`${"code ".repeat(40)}\``;
    expect(speakableText(`${Z} </think> ${long} ${"x ".repeat(READ_ALOUD_INPUT_MAX / 8)}`)).not.toContain(Z);
    const said = speakableText(`${Z} reasoning. </think> ${"a ".repeat(290)}\`${Z}2 ${"b ".repeat(200)}\` end.`);
    expect(said).not.toContain(Z);
  });
});
