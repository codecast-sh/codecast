// Claude Code's bypass-permissions warning in a terminal, for delivery tests:
// arrows move the highlight, Enter on "Yes, I accept" opens the composer and on
// "No, exit" quits. With `question`, a menu is open below the answered warning.
import { renameSync, writeFileSync } from "node:fs";
import { CLAUDE_BYPASS_WARNING_PANE } from "./trustDialogFrames.js";

const [statePath, shape] = process.argv.slice(2);
const state = { screen: shape === "question" ? "question" : "warning", delivered: [] as string[] };
const rule = "─".repeat(80);
let highlight = 0;
let composer = "";

function warning(): string {
  const [no, yes] = shape === "numbered" ? ["1. No, exit", "2. Yes, I accept"] : ["No, exit", "Yes, I accept"];
  const rows = [no, yes].map((label, i) => `  ${i === highlight ? "❯" : " "} ${label}`).join("\n");
  return CLAUDE_BYPASS_WARNING_PANE.replace("  ❯ No, exit\n    Yes, I accept", () => rows);
}

function render() {
  writeFileSync(`${statePath}.tmp`, JSON.stringify(state));
  renameSync(`${statePath}.tmp`, statePath);
  const pane = state.screen === "warning" ? warning()
    : state.screen === "question" ? `${warning()}\n${rule}\nShip the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel`
    : `${rule}\n❯ ${composer}\n${rule}\n  ? for shortcuts`;
  process.stdout.write(`\x1b[2J\x1b[H${pane.replace(/\n/g, "\r\n")}`);
}

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdout.write("\x1b[?2004h");
let input = "";
process.stdin.on("data", (chunk: string) => {
  input += chunk;
  // A paste arrives whole between its markers, its newlines part of the message.
  if (input.lastIndexOf("\x1b[200~") > input.lastIndexOf("\x1b[201~")) return;
  for (const [key, pasted] of input.matchAll(/\x1b\[200~([\s\S]*?)\x1b\[201~|\x1b\[[AB]|[\s\S]/g)) {
    if (pasted !== undefined) composer += state.screen === "composer" ? pasted : "";
    else if (key === "\x1b[A" || key === "\x1b[B") highlight = key === "\x1b[B" ? 1 : 0;
    else if (key === "\r") {
      if (state.screen === "warning") {
        if (highlight === 0) process.exit(1);
        state.screen = "composer";
      } else if (composer) { state.delivered.push(composer); composer = ""; }
    } else if (key === "\x0b" || key === "\x15") composer = "";
    // Ctrl-J is a newline in the composer, not a submit.
    else if (state.screen === "composer" && key === "\n") composer += key;
    else if (state.screen === "composer" && key.length === 1 && key >= " ") composer += key;
  }
  input = "";
  render();
});
render();
