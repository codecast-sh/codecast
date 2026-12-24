import { describe, expect, test } from "bun:test";
import { planTrustPromptStep } from "./daemon.js";
import { classifyTmuxLiveState, extractTmuxLiveRegion } from "./tmuxPaneState.js";

// Verbatim from Claude Code 2.1.357 in a git repository it does not trust yet
// (jx77qg7, 2026-12-23): new wording, no "Quick safety check". Read as Rewind, the
// Escape it got is "No, exit", so one session was resumed and quit 6,481 times.
const REPOSITORY_TRUST_DIALOG = [
  "\u2500".repeat(80),
  " Trust this repository?",
  " /home/ubuntu/src/app",
  " Files here can run code without asking. Learn more",
  " \u276f No, exit",
  "   Yes, I trust this repository",
  " enter to confirm \u00b7 esc to cancel",
];

describe("the repository wording of the trust dialog", () => {
  test("is trust, not rewind", () => {
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(REPOSITORY_TRUST_DIALOG.join("\n")))).toBe("trust");
  });

  test("moves onto the affirmative option", () => {
    expect(planTrustPromptStep(REPOSITORY_TRUST_DIALOG)).toEqual({ action: "move", key: "Down", times: 1 });
  });

  test("the words in a conversation are not the dialog", () => {
    const talk = ["\u25cf Should I trust this repository? Yes, I trust this repository's tests.", "\u2500".repeat(80), "\u276f ", "\u2500".repeat(80), "  ? for shortcuts"].join("\n");
    expect(classifyTmuxLiveState(extractTmuxLiveRegion(talk))).toBe("idle");
  });
});
