// What a check of round 11 found: four ordinary shapes that read worse than before. Each row is a reply as written, and what is said.
import { describe, expect, test } from "bun:test";
import { speakableText } from "./readAloud";

const F = "```";
const nl = (...s: string[]) => s.join("\n");

/** [name, text, what is said]. */
export const ROWS12: Array<[name: string, text: string, said: string]> = [
  // 1. The indent a line had before its quote marks went is what decides whether it is still in the list item.
  ["1a a paragraph after a quote in a numbered item", "1. Back up the database.\n\n    > **Note:** this takes about ten minutes.\n\n    Then run the migration.\n\n2. Restart the server.", "1. Back up the database.\nNote: this takes about ten minutes.\nThen run the migration.\n2. Restart the server."],
  ["1b the same in a nested bullet", "- Deploy\n  - Back up the database.\n\n    > This takes about ten minutes.\n\n    Then run the migration.\n  - Restart the server.", "Deploy.\nBack up the database.\nThis takes about ten minutes.\nThen run the migration.\nRestart the server."],
  ["1c a quote in an item is not an indented code block", "1. Run:\n\n    > Wait for the prompt.\n\nDone.", "1. Run:\nWait for the prompt.\nDone."],
  // 2. A closer is looked for inside the list item that holds the opener.
  ["2a a run that ends an item does not pair with the next item's fence", nl("- Strips a trailing " + F, "- Then runs the build:", `    ${F}`, "    SECRET", `    ${F}`, "- Deploys when green"), "Strips a trailing.\nThen runs the build:\nDeploys when green."],
  ["2b the same with two spaces", nl("- Strips a trailing " + F, "- Then runs the build:", `  ${F}`, "  SECRET", `  ${F}`, "- Deploys when green"), "Strips a trailing.\nThen runs the build:\nDeploys when green."],
  ["2c a blank line and an unindented line end the item", nl("- Strips a trailing " + F, "", "Then this:", "", F, "SECRET", F, "", "Done."), "Strips a trailing.\nThen this:\nDone."],
  ["2d a fence after a colon closes in its own item", nl(`- Run this: ${F}sh`, "  npm i SECRET", `  ${F}`, "- Then this."), "Run this:\nThen this."],
  ["2e a fence in an item that never closes does not take the next item's closer", nl("- " + F + "sh", "  SECRET", "- Then run the build:", `  ${F}`, "  SECRET", `  ${F}`, "- Done."), "Then run the build:\nDone."],
  // 3. After a list marker a greater-than sign is a quote only before a space, another sign of its kind, the end or a word.
  ["3a a comparison", "- >= 80% is fine", ">= 80% is fine."],
  ["3b a price", "- >$100 total", ">$100 total."],
  ["3c a duration", "- >~5ms", ">~5ms."],
  ["3d a quote before a letter is still a quote", "- >Note words", "Note words."],
  ["3e a quote before a space and a double quote", "- >> deeper", "deeper."],
  ["3f under an item", "1. Result\n   >= 80% is fine\n\nDone.", "1. Result.\n>= 80% is fine\nDone."],
  ["3g a table in a quote under an item", "- Plan\n  >| a | b |\n  >|---|---|\n  >| SECRET | 1 |\n\nDone.", "Plan.\nTable with columns a and b.\nDone."],
  ["3h a list in a quote under an item", "- Plan\n  >- one\n  >- two\n\nDone.", "Plan.\none.\ntwo.\nDone."],
  ["3i a fence in a quote under an item", "- Plan\n  >~~~\n  >SECRET\n  >~~~\n\nDone.", "Plan.\nDone."],
  ["3j a numbered list in a quote under an item", "1. Plan\n   >9. first\n   >10. second\n\nDone.", "1. Plan.\n9. first.\n10. second.\nDone."],
  ["3k a minus before a digit is text", "- >-5 is text", ">-5 is text."],
  // 4. A run and a sentence mark end a line of words: no span starts there.
  ["4a a run before a full stop", "10. The reply starts with ```.\n    The parser skips ahead to the next ``` it can find.", "10. The reply starts with.\nThe parser skips ahead to the next it can find."],
  ["4b a run before a comma", "- It starts with ```, and ends with one.\n- Done.", "It starts with, and ends with one.\nDone."],
  ["4c a run before a full stop ends the paragraph above it", "Use `a` here.\nIt starts with ```.\nThen `</think>` is a mention.", "Use a here. It starts with. Then is a mention."],
];

describe("replies that read worse after round 11", () => {
  for (const [name, text, said] of ROWS12) {
    test(name, () => {
      expect(speakableText(text)).toBe(said);
      expect(speakableText(text)).not.toContain("SECRET");
    });
  }
});
