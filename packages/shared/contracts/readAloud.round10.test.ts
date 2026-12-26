// The shapes a fresh review of the walk found. ZEBRA stands for reasoning, and is never said.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE as CUT, READ_ALOUD_START_NOTE as START, speakableText } from "./readAloud";

const F = "```";
const Z = "ZEBRA";
const nl = (...s: string[]) => s.join("\n");
const spaced = (n: number, w: string) => (w + " ").repeat(n).trim();

/** [name, text, what is said]. */
export const ROWS10: Array<[name: string, text: string, said: string]> = [
  // 1. A closer glued to a fence or a quote on both sides is a real closer. Only a string holds a mark.
  ["1 a closer after a fence, an answer in a span", nl(`${Z} churned.`, F, "ls", `${F}</think>\`bun test\` passes now.`), START],
  ["1 a closer after a fence, an answer in a fence", nl(`${Z} churned.`, F, "ls", `${F}</think>${F}ts`, "code()", F, "", "Done here."), START],
  ["1 an answer that opens an insight box", nl(`${Z} churned.`, F, "ls", `${F}</think>\`★ Insight ─────────\``, "So.", "`─────────`", "", "Done here."), START],
  ["1 in a list item", nl(`- ${Z} churned.`, `- ${F}`, "  ls", `  ${F}</think>\`bun test\` passes now.`), START],
  ["1 the entity form", nl(`${Z} churned.`, F, "ls", `${F}&lt;/think&gt;\`bun test\` passes now.`), START],
  ["1 the angle form", nl(`${Z} churned.`, F, "ls", `${F}◁/think▷\`bun test\` passes now.`), START],
  ["1 a tool result closer", nl(`${Z} churned.`, F, "ls", `${F}</tool_result>\`bun test\` passes now.`), START],
  ["1 in an open fence, between two spans", nl(Z, F, `so \`run()\`</think>\`run()\` does it`), START],
  ["1 in an open fence, between two quotes", nl(Z, F, `"Hi there!"</think>"Hi there!"`), START],
  ["1 a longer run opens the answer, a note is said", nl(`${F}sh`, "ls", `${F}</think>\`\`\`\`sh`, "code()", "````", "", "Done here it is."), CUT],
  // Ashot's two lines of the review of a1479d340, word for word, in a fence the reasoning left open.
  ["1 a closer between two quoted phrases", nl(Z, F, `They said "no."</think>"Yes" is the answer.`), START],
  ["1 a closer between two backtick phrases", nl(Z, F, "`bun test .`</think>`bun test`"), START],
  ["1 the first quote closes an earlier string", nl(Z, F, `They said "no "</think>" Yes" is the answer.`), START],
  ["1 a real string after another", nl("Use this:", F, `x = "a" + "</think>";`, F, "Then go."), "Use this:\nThen go."],
  ["1 a list of strings", nl("Use this:", F, `["a", "</think>"]`, F, "Then go."), "Use this:\nThen go."],
  ["1 a string with an escape", nl("Use this:", F, `x = '</think>\\n'`, F, "Then go."), "Use this:\nThen go."],
  ["1 a quote after a word opens no string", nl(Z, F, `the word don'</think>' here`, F, "After words here."), START],
  ["1 a string closed by its quote and a word is no string", nl(Z, F, `x = "</think>"rest`, F, "After words here."), START],
  ["1 a string stays a mention", nl("Use this:", F, `x = "</think>";`, F, "After words here."), "Use this:\nAfter words here."],
  ["1 on a quoted line, the answer fence is at depth zero", nl(`${Z} a`, "> x", `> </think>${F}ts`, `run ${Z}b`, F, "", "Said words.", "", F, `run ${Z}c`, F), `${START}\nSaid words.`],
  // 2. A double backtick span holds a single one.
  ["2 a span of two holds one", `${Z} uses \`\`a \` b\`\` and \`x\`</think>\`y\` with \`\`c \` d\`\` ok.`, START],
  ["2 an apostrophe like backtick in words", `${Z} don\`t say \`x\`</think>\`y\` isn\`t ok.`, START],
  ["2 a run that closes the span an earlier run opened", `${Z} \` a \`\` b \` </think>\` c ok words.`, START],
  ["2 a mark alone in its span is still a mention", "Use `</think>` then `y` is right.", "Use then y is right."],
  // 3. Code from a fence is never spoken.
  ["3 a fence after words that never closes", nl(`Run this: ${F}bash`, "npm install X", "rm -rf x"), `Run this:\n${CUT}`],
  ["3 a quote in a list indented four", nl("1. Do this:", "", `    > ${F}sh`, "    > npm i X", `    > ${F}`, "", "After words here."), "1. Do this:\nAfter words here."],
  ["3 a quote after a bullet", nl(`- > ${F}sh`, "  > npm i X", `  > ${F}`, "", "After words here."), "After words here."],
  ["3 a long indented code line is code in every piece", nl("Intro words.", "", `    ${spaced(200, "code")}`, "    more code", "", "After words."), "Intro words.\nAfter words."],
  ["3 a fence after words, with a title", nl(`Here it is: ${F}ts title="a.ts"`, "const x = 1;", F, "After words here."), "Here it is:\nAfter words here."],
  ["3 a closing run with prose after it is no fence", "Say ``one two three four five six seven eight nine ten eleven``` now.", "Say one two three four five six seven eight nine ten eleven now."],
  // 4. Prose lost is said so.
  ["4 a fence left open holds a fence start with words", nl("One.", "", `${F}sh`, "ls", "", "Prose A is important.", "", `${F}sh`, "pwd", F, "", "Prose B follows."), `One.\nProse B follows.\n${CUT}`],
  ["4 a longer fence holds a shorter one: no note", nl("One.", "", "````sh", "ls", "", `${F}sh`, "pwd", F, "", "Prose A here.", "````", "", "Prose B follows."), "One.\nProse B follows."],
  ["4 a closer cut off by the end", nl("</think", "", "Answer one words. Then <b>x</b>."), CUT],
];

describe("the second review's shapes", () => {
  for (const [name, text, said] of ROWS10) {
    test(name, () => {
      expect(speakableText(text)).toBe(said);
      expect(speakableText(text)).not.toContain(Z);
    });
  }
  test("5 words before a fence in an insight box are not said", () => {
    const text = nl("Done.", "", "`★ Insight ─────────`", `Run this: ${F}sh`, "ls", F, "`─────────`", "", "All pass.");
    expect(speakableText(text)).toBe("Done.\nAll pass.");
  });
});
