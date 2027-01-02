import { describe, expect, test } from "bun:test";
import { cardShotTokens, designFrames, designOptions, designScreen, invalidShots, isDesignCard, isTallShot, type DesignShot } from "./designCard";

const at = (n: number) => `https://codecast.sh/i/${String(n).repeat(32)}`;
const shot = (n: number, over: Partial<DesignShot> = {}): DesignShot => ({ src: at(n), alt: `Screen ${n}`, ...over });

describe("which cards are designs", () => {
  test("an option with pictures, or one given as a design with only its prototype", () => {
    expect(isDesignCard({ options: [{ shots: [shot(1)] }, {}] })).toBe(true);
    expect(isDesignCard({ options: [{ shots: [], page_slug: "proto" }] })).toBe(true);
  });
  test("an option's page alone, no options, and nothing at all are not", () => {
    expect(isDesignCard({ options: [{ page_slug: "report" }, {}] })).toBe(false);
    expect(isDesignCard({ options: [] })).toBe(false);
    expect(isDesignCard(null)).toBe(false);
  });
  test("options without a design keep their own number", () => {
    expect(designOptions({ options: [{ shots: [shot(1)] }, {}, { shots: [shot(2)] }] })).toEqual([0, 2]);
  });
});

describe("the order the full-size view steps in", () => {
  test("the same screen of each version in turn, today's first", () => {
    const frames = designFrames({
      today_shots: [shot(9)],
      options: [{ shots: [shot(1), shot(2)], page_slug: "a" }, {}, { shots: [shot(3)] }, { shots: [], page_slug: "b" }],
    });
    expect(frames.map((f) => [f.option, f.nth, f.shot?.alt, f.page])).toEqual([
      [null, 0, "Screen 9", undefined],
      [0, 0, "Screen 1", "a"],
      [2, 0, "Screen 3", undefined],
      [3, 0, undefined, "b"],
      [0, 1, "Screen 2", "a"],
    ]);
  });
});

describe("what a card refuses", () => {
  test("a picture anyone with its link could open, and one with no words", () => {
    expect(invalidShots({ options: [{ shots: [{ src: "https://img.example/a.png", alt: "A" }] }] })).toContain("Option 1");
    expect(invalidShots({ options: [{ shots: [shot(1, { alt: " " })] }] })).toContain("needs words");
  });
  test("a design with nothing to look at, too many pictures, and today's screen beside no design", () => {
    expect(invalidShots({ options: [{ shots: [] }] })).toContain("needs a picture or a prototype");
    expect(invalidShots({ options: [{ shots: Array.from({ length: 7 }, () => shot(1)) }] })).toContain("at most 6");
    expect(invalidShots({ options: [{}], today_shots: [shot(1)] })).toContain("beside a design");
  });
  test("nothing else", () => {
    expect(invalidShots({ options: [{ shots: [shot(1)] }, { shots: [], page_slug: "p" }, {}], today_shots: [shot(2)] })).toBeNull();
    expect(invalidShots({ options: [{}] })).toBeNull();
  });
});

describe("what a frame holds under New and under Today", () => {
  const d = { options: [{ shots: [shot(1), shot(2)], page_slug: "a" }, { shots: [], page_slug: "b" }], today_shots: [shot(3)] };
  test("New: the picture and its prototype, or the prototype alone", () => {
    expect(designScreen(d, 0, 0, false)).toMatchObject({ shot: shot(1), page: "a", absent: false });
    expect(designScreen(d, 1, 0, false)).toMatchObject({ page: "b", absent: false, size: shot(3) });
  });
  test("Today: the screen as it is, never what is proposed, and nothing where there is none", () => {
    for (const option of [0, 1]) expect(designScreen(d, option, 0, true)).toMatchObject({ shot: shot(3), page: undefined, absent: false });
    expect(designScreen(d, 0, 1, true)).toMatchObject({ shot: undefined, page: undefined, absent: true });
  });
});

test("a card names each of its pictures once", () => {
  expect(cardShotTokens({ options: [{ shots: [shot(1), shot(2)] }, { shots: [shot(1)] }], today_shots: [shot(3)] })).toEqual(["3", "1", "2"].map((n) => n.repeat(32)));
});

test("a phone's screen is told by its shape", () => {
  expect([isTallShot(shot(1, { width: 390, height: 844 })), isTallShot(shot(1, { width: 1280, height: 800 })), isTallShot(shot(1))]).toEqual([true, false, false]);
});
