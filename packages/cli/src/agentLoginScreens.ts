/**
 * The screens an agent draws when it is signed out, each told by its own text.
 * Codex's and Grok's are in tmuxPaneState.ts, beside agentAtLoginScreen.
 */

// cursor-agent's signed-out splash ("Press any key to log in..."). Any key
// starts a browser login nobody at the web can finish, so the pane is held,
// never typed into, until the machine's cursor-agent is logged in again.
export function isCursorLoginScreen(text: string): boolean {
  return /Press any key to log in/i.test(text);
}

// Antigravity's signed-out start (agy 1.6.4, jx72p2qh 2026-12-24):
//
//   Welcome to the Antigravity CLI. You are currently not signed in.
//   Select login method:
//   > 1. Continue with Google
//     2. Use enterprise SSO
//     ↑/↓ Navigate · enter Select
//
// A numbered menu with its cursor on a row, so it read as a question for a
// person. Its footer must be the last thing on the pane: an agent that quotes
// this screen has its own composer painted below.
export function isAntigravityLoginScreen(text: string): boolean {
  return /You are currently not signed in\.\s+Select login method:[^\S\n]*\n[\s\S]{0,600}Navigate · enter Select\s*$/.test(text);
}
