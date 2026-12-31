// What a check of round 11 found: two ordinary shapes that read worse than before. Each row is a reply as written, and what is said.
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
  // 2. In a list a greater-than sign that compares is text. Any other one is a quote.
  ["2a a comparison", "- >= 80% is fine", ">= 80% is fine."],
  ["2b a price", "- >$100 total", ">$100 total."],
  ["2c a duration", "- >~5ms", ">~5ms."],
  ["2d a quote before a letter is still a quote", "- >Note words", "Note words."],
  ["2e a quote before a space and a double quote", "- >> deeper", "deeper."],
  ["2f under an item", "1. Result\n   >= 80% is fine\n\nDone.", "1. Result.\n>= 80% is fine\nDone."],
  ["2g a table in a quote under an item", "- Plan\n  >| a | b |\n  >|---|---|\n  >| SECRET | 1 |\n\nDone.", "Plan.\nTable with columns a and b.\nDone."],
  ["2h a list in a quote under an item", "- Plan\n  >- one\n  >- two\n\nDone.", "Plan.\none.\ntwo.\nDone."],
  ["2i a fence in a quote under an item", "- Plan\n  >~~~\n  >SECRET\n  >~~~\n\nDone.", "Plan.\nDone."],
  ["2k an unclosed fence in a quote under an item", "- Plan:\n  >```json\n  >{\"key\": \"SECRET\"}\n\nDone.", "Plan:\nDone."],
  ["2l a shell line in one", "- Plan:\n  >```\n  >$ npm i SECRET\n\nDone.", "Plan:\nDone."],
  // 3. A fence that opens on an item's line and closes, or holds a list or a blank line, at the margin is still one block.
  ["3a a blank line in it", "1. Install it: ```bash\nnpm i SECRET\n\nnpm run SECRET\n```\n2. Restart.", "Install it:\n2. Restart."],
  ["3b a list in it", "1. Edit it: ```yaml\nsteps:\n- uses: SECRET\n```\n2. Push it.\n3. Tell the team.", "Edit it:\n2. Push it.\n3. Tell the team."],
  ["3c a diff", "- ```diff\n- old SECRET\n+ new SECRET\n```\n\nDone here.", "Done here."],
];

describe("replies that read worse after round 11", () => {
  for (const [name, text, said] of ROWS12) {
    test(name, () => {
      expect(speakableText(text)).toBe(said);
      expect(speakableText(text)).not.toContain("SECRET");
    });
  }
});
