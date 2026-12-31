import { describe, expect, test } from "bun:test";
import { matchTag } from "../MomentView";

describe("matchTag", () => {
  test("lifts the match a message is about out of its body", () => {
    expect(matchTag("[About the match with Bertram Oldcastle (match 1a1b1c1d)]\nHi Magnus, ...")).toEqual({ match: "Bertram Oldcastle", id: "1a1b1c1d", tie: "about", rest: "Hi Magnus, ..." });
  });
  test("leaves a message about no match as it is", () => {
    expect(matchTag("Hi Magnus")).toEqual({ match: null, id: null, tie: null, rest: "Hi Magnus" });
  });
  test("tells a thread that only inherits the link, and the introduction thread, from the message that set it", () => {
    expect(matchTag("[On a thread linked on 2026-10-01 to the match with Ana Ruiz (match 4d4e4f40); this message only inherits the link]\nThanks")).toMatchObject({ match: "Ana Ruiz", tie: "thread", rest: "Thanks" });
    expect(matchTag("[On the introduction thread of the match with Ana Ruiz (match 4d4e4f40), introduced 2026-10-02]\nGreat to meet")).toMatchObject({ match: "Ana Ruiz", tie: "intro", rest: "Great to meet" });
  });
});
