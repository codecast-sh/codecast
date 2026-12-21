import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseInteractivePrompt } from "./interactivePrompt.js";

// Real captures (Claude Code 2.1.348): resuming a session under another
// account. Enter on the first screen exits, so a generic "Continue" that
// sends Enter ended the session.
const claudePane = (name: string) => fs.readFileSync(path.join(import.meta.dir, "__fixtures__", "claude-panes", name), "utf8");

test.each([
  ["resume-other-account.txt", "This session belongs to another account", ["Exit Claude Code", "Change login", "Copy to your current account and continue"]],
  ["resume-other-account-copy.txt", "Copy this session to your current account?", ["Continue", "Go Back"]],
])("%s lists its own options, not Continue and Cancel", (file, question, labels) => {
  for (const structural of [false, true]) {
    const prompt = parseInteractivePrompt(claudePane(file), structural);
    expect(prompt?.question).toBe(question);
    expect(prompt?.options.map((o) => o.label)).toEqual(labels);
    expect(prompt?.unnumbered).toBe(true);
    expect(prompt?.isConfirmation).toBeUndefined();
  }
});

test("a limit list with no key hint still parses, so its park is seen", () => {
  const pane = ["▔".repeat(80), "   What do you want to do?", "", "   ❯ Stop and wait for limit to reset", "     Switch to usage credits"].join("\n");
  expect(parseInteractivePrompt(pane)?.options.map((o) => o.label)).toEqual(["Stop and wait for limit to reset", "Switch to usage credits"]);
});
