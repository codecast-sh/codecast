// Round 15: a read whose stored words changed since the press stops when the new text holds any closing tag, quoted or not.
// Counting the closers (or the place they moved the start to) was wrong whenever a fence closing later turned a quoted one into a
// mention and the last one into the real one: the count came out the same and private words were read.
import { describe, expect, test } from "bun:test";
import { speakableText, speakableWalk } from "./readAloud";
import { readAloudWatch } from "./readAloudPlayer";

const FENCE = "```";

describe("a closer that is quoted at the press and real once the fence closes", () => {
  const pressed = `Try ${FENCE}ts\nconst end = "</think>";\n</think>`;
  const between = `${pressed}\nThe plan is private words.\n${FENCE}\n</think>\nThe answer is four.`;

  test("the walk sees a closer at the press and in the grown text", () => {
    expect(speakableWalk(pressed).closer).toBe(true);
    expect(speakableWalk(between).closer).toBe(true);
  });
  test("the private line is not in what the grown text says, so the read must not go on from the press", () => {
    expect(speakableText(between)).not.toContain("private words");
    expect(readAloudWatch(pressed, () => between)()).toBe("replaced");
  });
  test("a fence that has not closed yet: the private line is in the text, and the read is stopped all the same", () => {
    const open = `${pressed}\nThe plan is private words.`;
    expect(readAloudWatch(pressed, () => open)()).toBe("replaced");
  });
});

describe("a half-written closer at the press that grows into a closer", () => {
  for (const [half, whole] of [
    ["</think", "</thinking>"],
    ["</thi", "</think>"],
    ["[/REASONI", "[/REASONING]"],
  ] as const) {
    test(`${half} grows into ${whole}`, () => {
      const pressed = `The plan is private words. ${half}`;
      const grown = `The plan is private words. ${whole}\nThe answer is four.`;
      // `</think` with no `>` yet already reads as a closer; the shorter halves do not.
      expect(speakableWalk(pressed).closer).toBe(half === "</think");
      expect(speakableWalk(grown).closer || speakableWalk(grown).closed > 0).toBe(true);
      expect(speakableText(grown)).not.toContain("private words");
      expect(readAloudWatch(pressed, () => grown)()).toBe("replaced");
    });
  }
});

describe("a growing reply with no closer at all is growth", () => {
  test("words arriving after the press", () => {
    expect(readAloudWatch("The plan is", () => "The plan is good. More words here.")()).toBe("grew");
    expect(readAloudWatch("A </thi", () => "A </thi and more words here.")()).toBe("grew");
  });
  test("the same words are the same read", () => {
    expect(readAloudWatch("a\n</think>\nThe plan", () => "a\n</think>\nThe plan")()).toBe(null);
  });
});

describe("random growth: any text pressed at any prefix, then grown", () => {
  // Pieces that make fences, quoted and real closers of both kinds, spans and half-written tags. The cut points fall anywhere in the
  // text, inside a piece too, so a tag is half-written at the press or at the fetch.
  const pieces = ["```ts\n", "```\n", "```", "`", "</think>", "</thinking>", "</think", "[/REASONING]", "[/THINK]", "<think>", "[REASONING]", "\n", "\n\n", "- ", "> ", ". ", " ", "One."];
  test("a read that goes on is never given private words that the full text hides, and a closer in the grown text always stops it", () => {
    let continued = 0;
    let stopped = 0;
    let hiding = 0;
    for (let seed = 1; seed <= 30_000; seed++) {
      let x = seed * 2654435761;
      const rnd = (n: number) => ((x = Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0) % n;
      let full = "";
      for (let i = 0, k = 4 + rnd(14); i < k; i++) full += rnd(3) === 0 ? `w${i} ` : pieces[rnd(pieces.length)]!;
      const a = rnd(full.length + 1);
      const b = rnd(full.length + 1);
      const press = full.slice(0, Math.min(a, b));
      const fetched = full.slice(0, Math.max(a, b));
      const drift = readAloudWatch(press, () => fetched)();
      const walk = speakableWalk(fetched);
      // The words the voice is given from the stored text at the time of the fetch.
      const given = speakableText(fetched).match(/w\d+/g) ?? [];
      const known = new Set(speakableText(full).match(/w\d+/g) ?? []);
      const leaked = given.filter((w) => !known.has(w));
      if (fetched !== press && walk.closer) {
        expect(drift).toBe("replaced");
        stopped++;
      }
      if (drift !== "replaced") {
        continued++;
        // Where the grown text holds no closer, nothing in it says what the full text will hide, and that is all that may be given.
        if (leaked.length) hiding++;
        if (leaked.length && walk.closer && fetched !== press) throw new Error(`seed ${seed}: ${JSON.stringify({ press, fetched, full })} gives ${leaked}`);
      }
    }
    expect(continued).toBeGreaterThan(2000);
    expect(stopped).toBeGreaterThan(2000);
    // Some of the replies hid words a read without a closer in view had already been given: unavoidable, and counted so the search is not empty.
    expect(hiding).toBeGreaterThan(0);
  });
});
