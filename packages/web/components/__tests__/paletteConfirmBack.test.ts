import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ct-102714: the send-to-chat confirm step's footer shows "⌫ back". People
// click it (rp-28216, twice) expecting to go back to the recipient list. A
// hint that looks like a back control must act like one: the element that
// holds the ⌫ key and "back" is a button that returns to the list.
const src = readFileSync(join(import.meta.dir, "..", "CommandPalette.tsx"), "utf8");

function confirmStep(): string {
  const start = src.indexOf("if (pick && pickChosen) {");
  const end = src.indexOf("if (standalone) return confirmContent;", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("palette pick confirm step: footer back hint", () => {
  test("the ⌫ back hint is a clickable control that goes back to the list", () => {
    const block = confirmStep();
    const keyAt = block.indexOf("&#9003;");
    expect(keyAt).toBeGreaterThan(-1);
    // The innermost element opened before the ⌫ KeyCap that wraps it.
    const before = block.slice(0, keyAt);
    // An arrow in an attribute (`onClick={() => …}`) is not the end of the tag.
    const openRe = /<(button|Button|span|div)\b(?:=>|[^>])*>/g;
    let last: RegExpExecArray | null = null;
    for (let m = openRe.exec(before); m; m = openRe.exec(before)) {
      if (m[0].startsWith("<KeyCap")) continue;
      last = m;
    }
    expect(last).not.toBeNull();
    const tag = last![0];
    expect(tag).toMatch(/^<(button|Button)\b/);
    expect(tag).toMatch(/onClick=\{[^}]*setPickChosen\(null\)/);
  });
});
