// Round 14: the closers the walk never reaches (after it gave up) are counted, so a reply that grows into one is another start.
import { describe, expect, test } from "bun:test";
import { speakableText, speakableWalk } from "./readAloud";
import { readAloudWatch } from "./readAloudPlayer";

const FENCE = "```";

describe("a reply that grows into a closer after the walk gave up", () => {
  // The first closer is inside a fence that opened after words: the walk gives up there.
  const pressed = `Try ${FENCE}\n[/SCRATCHPAD]`;
  const grown = `${pressed}\nThe plan is private words.\n${FENCE}\n[/THINK]\nThe answer is four.`;

  test("the review's case is replaced, and the private words are not in the second reading's text", () => {
    expect(readAloudWatch(pressed, () => grown)()).toBe("replaced");
    expect(speakableText(grown)).not.toContain("private words");
  });
  test("two closers after the give-up are two more", () => {
    const more = `${grown}\nMore.\n[/REASONING]\nDone.`;
    expect(speakableWalk(grown).starts - speakableWalk(pressed).starts).toBe(1);
    expect(speakableWalk(more).starts - speakableWalk(grown).starts).toBe(1);
    expect(readAloudWatch(grown, () => more)()).toBe("replaced");
  });
  test("each closer is counted once: the line that gives up and the lines after it", () => {
    expect(speakableWalk(pressed).starts).toBe(1);
    expect(speakableWalk(grown).starts).toBe(2);
    expect(speakableWalk(`Try ${FENCE}\n[/THINK]\nx\n[/THINK]\ny\n[/THINK]`).starts).toBe(3);
  });
  test("words that grow with no closer in them are growth", () => {
    expect(readAloudWatch(pressed, () => `${pressed}\nMore words here.`)()).toBe("grew");
  });
});

describe("a mark that was real at the press and is a mention once the paragraph is whole", () => {
  // At the press an odd backtick leaves the paragraph in doubt, so the mark in the span counts as real. The next odd one settles it as a
  // mention, and the real closer comes after: one start each time, at another place.
  const pressed = "The `[/THINK]` tag\nis odd ` here";
  const between = `${pressed}\nis odd \` again\nand the private plan`;
  const grown = `${between}\n[/THINK]\nThe answer is four.`;

  test("the private words are read in between, so the read is stopped once the real closer is there", () => {
    expect(speakableText(between)).toContain("private plan");
    expect(speakableText(grown)).not.toContain("private plan");
    expect(speakableWalk(grown).starts).toBe(speakableWalk(pressed).starts);
    expect(readAloudWatch(pressed, () => grown)()).toBe("replaced");
  });
  test("an answer that grows after its closer is growth, however many lines it adds", () => {
    const answer = "plan\n[/THINK]\nThe answer is four.";
    expect(readAloudWatch(answer, () => `${answer}\n\nMore of it.\n\n- a list\n- of two`)()).toBe("grew");
  });
});
