import { describe, expect, it } from "bun:test";
import { onAuthPrincipalChange } from "../principalBoundary";
import { primeAroundWindow, primedAroundWindow } from "../../hooks/inboxWarm";

// A jump window primed ahead of a jump holds one account's messages. An account
// switch in place (no reload) must leave none of it for the next account's jump
// to paint from.
describe("an account switch", () => {
  it("drops every primed jump window", async () => {
    const CONV = "c".repeat(32);
    primeAroundWindow(CONV, 1_000, async () => ({ messages: [{ content: "Account A's private message" }] }));
    expect(primedAroundWindow(CONV, 1_000)).toBeDefined();

    // No previous principal: the disk purge needs a browser; the in-memory reset is the same.
    onAuthPrincipalChange({ previous: null, next: null } as any);

    expect(primedAroundWindow(CONV, 1_000)).toBeUndefined();
  });
});
