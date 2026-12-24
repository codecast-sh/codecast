import { describe, expect, test } from "bun:test";
import type { Block } from "./model";
import { fitTicks, PIECE, startsFor, ticksOf, weightOf } from "./layout";

const para = (text: string) => ({ k: "p", runs: [{ k: "t", text }] }) as unknown as Block;


describe("startsFor", () => {
  test("parts that fit what is left of a piece are drawn whole", () => {
    expect(startsFor(0, [100, 100, 100])).toEqual(["whole", "whole", "whole"]);
    expect(startsFor(PIECE - 10, [10])).toEqual(["whole"]);
  });

  test("a heavy part that comes first takes the commit, and the parts after it wait", () => {
    expect(startsFor(0, [PIECE * 50, 10, PIECE * 2])).toEqual(["first", "zero", "zero"]);
  });

  test("a part that does not fit what the others left starts from nothing, unless at least half is free", () => {
    expect(startsFor(0, [300, 300, 300])).toEqual(["whole", "zero", "zero"]);
    expect(startsFor(0, [150, 300])).toEqual(["whole", "first"]);
    expect(startsFor(PIECE / 2 + 1, [PIECE])).toEqual(["zero"]);
  });

  test("parts that sit side by side share the budget they are given", () => {
    expect(startsFor(0, [300, 300, 300], 2_000)).toEqual(["whole", "whole", "whole"]);
    expect(startsFor(0, [900, 900, 900], 2_000)).toEqual(["whole", "whole", "zero"]);
    expect(startsFor(0, [900, 5_000, 5], 2_000)).toEqual(["whole", "first", "zero"]);
    // Half of 700 is free after 300, so a heavy part takes the commit there, where a budget of a piece would leave it nothing.
    expect(startsFor(300, [5_000], 700)).toEqual(["first"]);
    expect(startsFor(300, [5_000])).toEqual(["zero"]);
  });

  test("a heavy part still takes the commit when half of it is free", () => {
    expect(startsFor(PIECE / 2, [PIECE * 3])).toEqual(["first"]);
  });
});

describe("what text costs to lay out", () => {
  test("a plain character is a tick, and a hundred of them a unit", () => {
    expect(ticksOf("abc")).toBe(3);
    expect(ticksOf("\u00e9\u20ac")).toBe(2);
    expect(ticksOf("\u5b57\u3042\u30a2\ud55c")).toBe(4);
    expect(ticksOf("\ud83d\ude00")).toBe(2);
  });

  test("a tab, a line break and the other controls cost a line, as a unit", () => {
    expect(ticksOf("\t")).toBe(100);
    expect(ticksOf("\n")).toBe(100);
    expect(ticksOf("a\t")).toBe(101);
    expect(ticksOf("\u0085")).toBe(100);
    expect(ticksOf("\u3002")).toBe(100);
  });

  test("a character the browser shapes or breaks around costs more than a plain one, and less than a line", () => {
    for (const c of ["\u0436", "\u0301", "\u200d", "\u202e", "\ue000", "\u0e01", "\u0627", "\u2192"]) {
      expect(ticksOf(c)).toBeGreaterThan(1);
      expect(ticksOf(c)).toBeLessThan(100);
    }
  });

  test("a paragraph weighs what its text costs: tabs by the line, plain text by the hundred", () => {
    expect(weightOf(para("a".repeat(1_000)))).toBe(3 + 1 + 10);
    expect(weightOf(para("a\t".repeat(1_000)))).toBe(3 + 1 + Math.ceil(101_000 / 100));
    expect(weightOf(para("a\n".repeat(1_000)))).toBe(weightOf(para("a\t".repeat(1_000))));
  });

  test("fitTicks says how much of a text a number of ticks takes, never ending between the halves of a pair", () => {
    expect(fitTicks("abcdef", 6, 4)).toBe(4);
    expect(fitTicks("abcdef", 6, 99)).toBe(6);
    expect(fitTicks("a\t\tb", 4, 150)).toBe(2);
    expect(fitTicks("a\t\tb", 4, 101)).toBe(2);
    expect(fitTicks("a\t\tb", 4, 100)).toBe(1);
    expect(fitTicks("ab\u{e0001}c", 5, 30)).toBe(2);
    expect(fitTicks("ab\ud83d\ude00c", 5, 3)).toBe(2);
  });
});
