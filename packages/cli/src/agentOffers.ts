// The agents' own offers to change what a session runs with, which open over the composer.
import { parseInteractivePrompt } from "./interactivePrompt.js";

// Claude Code's one-time offer to make auto mode the default (2.1.356):
//
//   Make auto mode your default permission mode?
//   Auto mode lets Claude handle permission prompts automatically. …
//   ❯ Yes, set auto mode as my default permission mode
//     No, keep bypass permissions
//   enter to confirm · esc to decline
//
// claudeOnboarding.ts declines it before launch; this finds one already open
// when the daemon starts. The whole question, both options and the footer must
// be the last rows painted: the same words quoted in a conversation, or an
// offer worded for another mode, are not it. Rows are trimmed and compared
// whole, so a blank-heavy pane costs one pass.
export const CLAUDE_KEEP_BYPASS_OPTION = "No, keep bypass permissions";
export function isClaudeAutoDefaultOffer(text: string): boolean {
  const rows = text.split("\n").map((line) => line.trim()).filter(Boolean).map((row) => (row.startsWith("❯") ? row.slice(1).trim() : row));
  return rows.at(-1) === "enter to confirm · esc to decline"
    && rows.at(-2) === CLAUDE_KEEP_BYPASS_OPTION
    && rows.at(-3) === "Yes, set auto mode as my default permission mode"
    && rows.slice(-12, -3).includes("Make auto mode your default permission mode?");
}

/**
 * The row that keeps this session's settings, when the screen is an agent's
 * own offer to change them; null for any other screen. The daemon picks it, so
 * the offer is never a question for a person. Besides the auto mode offer,
 * that is Claude Code's smaller autocompact default (2.1.358):
 *
 *   Autocompact now defaults to 400k tokens
 *   Auto will now compact near 400k tokens instead of 1M. …
 *   ❯ Apply (all models)
 *     Apply (Opus 5.6 only)
 *     Keep 1M
 *
 * It was posted as a card on 2026-12-31 and hid the question jx72yajj2 had for
 * its person. And Codex's menu near or at a usage limit:
 *
 *   Approaching rate limits
 *   Switch to gpt-6-luna for lower credit usage?
 *   › 1. Switch to gpt-6-luna
 *     2. Keep current model
 *     3. Keep current model (never show again)
 *
 * The third row writes the person's Codex config, so it is never the one. Nine
 * runs a limit had stopped asked for a person with it on 2026-12-31.
 */
export function offerKeepOption(text: string): string | null {
  if (isClaudeAutoDefaultOffer(text)) return CLAUDE_KEEP_BYPASS_OPTION;
  const prompt = parseInteractivePrompt(text);
  if (prompt && /^Approaching rate limits Switch to \S+ for lower credit usage\?$/.test(prompt.question)) {
    return prompt.options.find((o) => o.label === "Keep current model")?.label ?? null;
  }
  if (!prompt?.unnumbered || !/^Autocompact now defaults to \S+ tokens$/.test(prompt.question)) return null;
  return prompt.options.find((o) => /^Keep (?:\S+|current settings)$/.test(o.label))?.label ?? null;
}
