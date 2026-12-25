// What a check of round 10 found: ordinary replies that lost words. Each row is a reply as written, and what is said.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE as CUT, READ_ALOUD_START_NOTE as START, speakableText } from "./readAloud";

const F = "```";
const nl = (...s: string[]) => s.join("\n");

/** [name, text, what is said]. */
export const ROWS11: Array<[name: string, text: string, said: string]> = [
  // 1. A quote on a list item's line leaves the item an item.
  ["a1 a numbered item that is a quote", "10. > Why is it slow?\n\n    The cache was cold. I fixed it.\n\nDone.", "10. Why is it slow?\nThe cache was cold. I fixed it.\nDone."],
  ["a2 a bullet that is a quote", "- > Why is it slow?\n\n    The cache was cold. I fixed it.\n\nDone.", "Why is it slow?\nThe cache was cold. I fixed it.\nDone."],
  ["a3 a quote after a bullet, a fence that never closes", nl("- > ```sh", "  > run SECRET", "", "Done here."), "Done here."],
  ["d1 a greater-than sign before a number is text", "- >90% cached\n- >5x faster", ">90% cached.\n>5x faster."],
  ["d2 the same under a numbered item", "1. Result:\n   - >5x faster\n   - >2% worse", "1. Result:\n>5x faster.\n>2% worse."],
  ["d3 the same on a line under an item", "1. Result\n   >5x faster than before.\n\nDone.", "1. Result.\n>5x faster than before.\nDone."],
  // 2. A fence after words with no closer ahead is a fence only when it reads like one.
  ["b1 backticks in a list of sentences", "The parser now does:\n- Strips a leading ```json\n- Strips a trailing ```\n- Deploys when green", "The parser now does:\nStrips a leading json.\nStrips a trailing.\nDeploys when green."],
  ["b2 a language word with a full stop", "The model wraps its output in ```json.\n\nI strip it before parsing.", "The model wraps its output in json.\nI strip it before parsing."],
  ["b3 in a quote", "> Wrap it in ```json\n> Then parse this here.\n\nAfter words.", "Wrap it in json Then parse this here.\nAfter words."],
  ["b4 words with a colon, then code that never ends", "Here it is: ```ts\nconst x = 1;", `Here it is:\n${CUT}`],
  ["b4b the same with no colon: a limit, it is a sentence with backticks in it", "Then ```sh\nnpm i X", "Then sh npm i X"],
  ["b5 an item that holds code, and the next item", nl(`- Run this: ${F}sh`, "  npm i X", "- Then this.", "", "Done here."), `Run this:\nThen this.\nDone here.\n${CUT}`],
  ["b6 a fence closed after a colon is a fence", nl("Run this:", F + "sh", "npm i X", F, "Done."), "Run this:\nDone."],
  ["b7 a numbered item with two digits closes its fence at its text", nl(`10. Run this: ${F}sh`, "    npm i X", `    ${F}`, "11. Then this.", "", "Done here."), "Run this:\n11. Then this.\nDone here."],
  ["b8 an info word with a full stop after a colon", nl(`Output: ${F}json.`, "", "I strip it."), "Output: json.\nI strip it."],
  ["b9 a language word after a space is an info word", nl(`Run this: ${F} ts`, "npm i X", F, "Done."), "Run this:\nDone."],
  // 3. The note for a fence inside a fence needs a fence start at the outer fence's own margin.
  ["c1 a fence in a comment", nl(`${F}ts`, "/**", ` * ${F}ts`, " * add()", ` * ${F}`, " */", F, "Done."), "Done."],
  ["c2 a fence nested deeper", nl("````md", `  ${F}ts`, "  deeper words", `  ${F}`, "````", "Done."), "Done."],
  ["c3 a real fence start with words still says so", nl("One.", "", `${F}sh`, "ls", "", "Prose A is important.", "", `${F}sh`, "pwd", F, "", "Prose B follows."), `One.\nProse B follows.\n${CUT}`],
  ["c4 a fence start indented past the outer one is a line of code", nl(`${F}sh`, "cat <<EOF", `    ${F}ts some words here`, "EOF", F, "Done."), "Done."],
  // 4. Code is not spoken.
  ["e1 an indented quote mark under a list item is code", "1. Run:\n\n        >>> SECRET(1)\n\nDone.", "1. Run:\nDone."],
  ["e2 a fence that opens after a closer on a quoted line ends in the quote", "> hmm\n> </think>```\n> npm\n> ```\n\nThen:\n\n```\nCODE\n```\n\nMore.", `${START}\nThen:\nMore.`],
  // 5. A plural after a mention.
  ["g1 a closer in a span, then an s", "The parser drops stray `</think>`s now. It works.", "The parser drops stray s now. It works."],
  // 6. A string that starts in one piece of a long line and ends in the next.
  ["f1 a long line with a closer between two phrases", `Intro ZEBRA.\n${F}\nls\nHe said "${"word ".repeat(150)}end. "</think>" Yes", is it.`, START],
];

describe("replies that lost words after round 10", () => {
  for (const [name, text, said] of ROWS11) {
    test(name, () => {
      expect(speakableText(text)).toBe(said);
      expect(speakableText(text)).not.toContain("ZEBRA");
      expect(speakableText(text)).not.toContain("SECRET");
      expect(speakableText(text)).not.toContain("CODE");
    });
  }
});
