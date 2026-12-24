import { describe, expect, test } from "bun:test";
import type { Block } from "./model";
import { fitTicks, PIECE, startsFor, ticksOf, wordAfter, WORD_CHARS, weightOf } from "./layout";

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
  });

  test("the letters of the scripts the page lays out from its words cost a little over a plain one, whatever the script", () => {
    // Cyrillic, Greek, Latin Extended, Armenian and the punctuation of ordinary text: 2. Hebrew: 6. The CJK punctuation: 2.
    for (const c of ["\u0436", "\u03b1", "\u0142", "\u0561", "\u201c", "\u2014", "\u2022", "\u2026", "\u2192", "\u3002", "\u1ea1"]) expect(ticksOf(c)).toBe(2);
    expect(ticksOf("\u05d0")).toBe(6);
  });

  test("the scripts drawn through a fallback font cost 20 a letter and 100 more to start a word, and a mark, a joiner, a bidi control, a private-use character 80", () => {
    for (const c of ["\u0627", "\u0e01", "\u0915"]) {
      expect(ticksOf(c)).toBe(120);
      expect(ticksOf(c + c + c)).toBe(160);
      expect(ticksOf(`${c} ${c}`)).toBe(241);
    }
    // Each costs 80 by itself, with no start of a word added (a private-use character is not a letter of a fallback script).
    for (const c of ["\u0301", "\u200d", "\u202e", "\ue000", "\u0378", "\ufeff"]) expect(ticksOf(c)).toBe(80);
    expect(ticksOf("\u{e0001}")).toBe(81);
    expect(ticksOf("\u05b0")).toBe(80);
  });

  test("a word keeps the prices of its characters up to a limit, and each costly one past it costs 80; a space, a hyphen, an ideograph or a control ends the word", () => {
    const word = (n: number) => "\u0436".repeat(n);
    expect(ticksOf(word(WORD_CHARS))).toBe(WORD_CHARS * 2);
    expect(ticksOf(word(WORD_CHARS + 10))).toBe(WORD_CHARS * 2 + 10 * 80);
    for (const end of [" ", "-", "\u5b57", "\u3042", "\n"]) expect(ticksOf((word(WORD_CHARS) + end).repeat(10))).toBe(10 * (WORD_CHARS * 2 + (end === "\n" ? 100 : 1)));
    // Plain letters are in the word too, and so a costly character among them is dear once the word is long.
    expect(ticksOf("a".repeat(WORD_CHARS) + "\u0436")).toBe(WORD_CHARS + 80);
    // 64 characters at their prices (32 plain, 32 at 2), then 68 plain and 68 at 80.
    expect(ticksOf("a\u0436".repeat(100))).toBe(32 + 32 * 2 + 68 + 68 * 80);
    expect(ticksOf("\u0627".repeat(WORD_CHARS + 10))).toBe(100 + WORD_CHARS * 20 + 10 * 80);
    expect(ticksOf("\u201c".repeat(WORD_CHARS + 10))).toBe(WORD_CHARS * 2 + 10 * 80);
  });

  test("a word goes on from the text before it, and the end of a text says where its word is", () => {
    expect(wordAfter("ab ")).toBe(0);
    expect(wordAfter("ab\u0436\u0436")).toBe(4);
    expect(wordAfter("\u0436\u0436", 5)).toBe(7);
    expect(wordAfter("\u0436".repeat(500))).toBe(WORD_CHARS);
    expect(ticksOf("\u0436\u0436", WORD_CHARS)).toBe(160);
    expect(ticksOf("\u0436\u0436", WORD_CHARS - 1)).toBe(2 + 80);
    // Two halves cost what the whole costs, wherever it is cut.
    const text = `ab${"\u0436".repeat(100)}c ${"\u0627".repeat(80)}`;
    for (const at of [0, 1, 2, 30, 66, 67, 102, 103, 150, text.length]) expect(ticksOf(text.slice(0, at)) + ticksOf(text.slice(at), wordAfter(text.slice(0, at)))).toBe(ticksOf(text));
  });

  test("ordinary text in another script costs about what English does: Russian, Greek and Chinese pages of words stay within twice, and Arabic within forty times", () => {
    const english = "The quick brown fox jumps over the lazy dog. ".repeat(2_000);
    const russian = "\u0421\u044a\u0435\u0448\u044c \u0435\u0449\u0451 \u044d\u0442\u0438\u0445 \u043c\u044f\u0433\u043a\u0438\u0445 \u0444\u0440\u0430\u043d\u0446\u0443\u0437\u0441\u043a\u0438\u0445 \u0431\u0443\u043b\u043e\u043a, \u0434\u0430 \u0432\u044b\u043f\u0435\u0439 \u0447\u0430\u044e. ".repeat(2_000);
    const greek = "\u039f\u03b9 \u03ac\u03bd\u03b8\u03c1\u03c9\u03c0\u03bf\u03b9 \u03b5\u03af\u03bd\u03b1\u03b9 \u03b5\u03bb\u03b5\u03cd\u03b8\u03b5\u03c1\u03bf\u03b9 \u03ba\u03b1\u03b9 \u03af\u03c3\u03bf\u03b9 \u03c3\u03c4\u03b7\u03bd \u03b1\u03be\u03b9\u03bf\u03c0\u03c1\u03ad\u03c0\u03b5\u03b9\u03b1. ".repeat(2_000);
    const chinese = "\u4eba\u4eba\u751f\u800c\u81ea\u7531\uff0c\u5728\u5c0a\u4e25\u548c\u6743\u5229\u4e0a\u4e00\u5f8b\u5e73\u7b49\u3002".repeat(4_000);
    const arabic = "\u064a\u0648\u0644\u062f \u062c\u0645\u064a\u0639 \u0627\u0644\u0646\u0627\u0633 \u0623\u062d\u0631\u0627\u0631\u0627 \u0645\u062a\u0633\u0627\u0648\u064a\u0646 ".repeat(3_000);
    const base = weightOf(para(english.slice(0, 60_000)));
    for (const [text, times] of [[russian, 2], [greek, 2], [chinese, 2], [arabic, 40]] as const) expect(weightOf(para(text.slice(0, 60_000)))).toBeLessThanOrEqual(base * times);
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

  test("fitTicks and ticksOf agree on every text and every cut: what fits costs no more than the room, and the next character does not fit", () => {
    // A few thousand texts from a seeded sequence over characters of every price, with pairs, rows and controls in them.
    const alphabet = ["a", " ", "\t", "\n", "\u0436", "\u0627", "\u05d0", "\u0301", "\u201c", "\u5b57", "\u3002", "\ud83d\ude00", "\u{e0001}", "\u0e01", "\ue000"];
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let n = 0; n < 3_000; n++) {
      let text = "";
      const len = next() % 200;
      for (let i = 0; i < len; i++) text += alphabet[next() % alphabet.length].repeat(1 + (next() % 3 === 0 ? next() % 90 : 0));
      const from = next() % 3 === 0 ? next() % (WORD_CHARS + 5) : 0;
      const room = next() % (ticksOf(text, from) + 150);
      const end = text.length - (next() % 3 === 0 ? next() % (text.length + 1) : 0);
      const keep = fitTicks(text, end, room, from);
      expect(keep).toBeLessThanOrEqual(end);
      expect(ticksOf(text.slice(0, keep), from)).toBeLessThanOrEqual(room);
      if (keep < end) {
        // One more character, or the other half of the pair it would split, does not fit.
        const pair = /[\ud800-\udbff]/.test(text[keep] ?? "") ? keep + 2 : keep + 1;
        // (An end that splits a pair leaves the pair out for want of its other half, not of room.)
        if (pair <= end) expect(ticksOf(text.slice(0, pair), from)).toBeGreaterThan(room);
      }
    }
  });
});
