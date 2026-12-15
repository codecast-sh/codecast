import { describe, expect, test } from "bun:test";
import { newSessionPrompt, withoutNewSessionPreamble } from "./priorityNewSession";
import { promptTitle } from "./assistant";

describe("a priority's New session preamble", () => {
  test("is read past to the person's words, for any priority id", () => {
    for (const id of ["pri-270", "pri-3", "pri-1a2b"]) {
      expect(withoutNewSessionPreamble(`${newSessionPrompt({ short_id: id })}Fix the badge`)).toBe("Fix the badge");
    }
    expect(withoutNewSessionPreamble(newSessionPrompt({ short_id: "pri-270" }))).toBe("");
  });

  test("leaves any other text as it is", () => {
    expect(withoutNewSessionPreamble("This is new work under review.\nFix the badge")).toBe("This is new work under review.\nFix the badge");
    expect(withoutNewSessionPreamble("Fix the badge")).toBe("Fix the badge");
  });

  test("never names the session", () => {
    expect(promptTitle(`${newSessionPrompt({ short_id: "pri-270" })}Make the inbox badge count stashed sessions. Then the phone.`)).toBe("Make the inbox badge count stashed sessions");
    expect(promptTitle(newSessionPrompt({ short_id: "pri-270" }))).toBe("");
  });
});
