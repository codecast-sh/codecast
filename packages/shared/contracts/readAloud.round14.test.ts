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
