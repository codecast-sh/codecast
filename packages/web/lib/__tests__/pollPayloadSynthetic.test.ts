import { describe, expect, test } from "bun:test";
import { SYNTHETIC_POLL_OPTION } from "../pollPayload";

// Claude Code ends the question menu with a free-text row: "Type something." in older builds, "Type something else" in 2.1.357
// and 2.1.358. Antigravity ends it with "Write-in...". The card has its own box for words, so the row is not drawn (and never counted as an option).
describe("the free-text row of the question menu", () => {
  test.each(["Type something", "Type something.", "Type something else", "type something else", "Chat about this", "Write-in..."])("%s is not an option of the card", (label) => {
    expect(SYNTHETIC_POLL_OPTION.test(label)).toBe(true);
  });

  test.each(["Type something else entirely", "Something else", "Other", "Write-in candidates"])("%s is a real option", (label) => {
    expect(SYNTHETIC_POLL_OPTION.test(label)).toBe(false);
  });
});
