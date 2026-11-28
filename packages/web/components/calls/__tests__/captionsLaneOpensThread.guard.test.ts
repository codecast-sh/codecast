import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The live captions under a call are the words a person reaches for when they
// want more of the conversation. Clicking them opens the thread rail (the full
// transcript), the same rail the header's thread button opens (ct-102840). A
// lane drawn pointer-events-none swallows the click and does nothing.

const src = readFileSync(join(import.meta.dir, "..", "CallStage.tsx"), "utf8");

function captionsLaneBody(): string {
  const start = src.indexOf("function CaptionsLane(");
  expect(start).toBeGreaterThan(-1);
  const next = src.indexOf("\nfunction ", start + 1);
  return src.slice(start, next === -1 ? undefined : next);
}

test("the caption lane takes clicks: it is not drawn pointer-events-none", () => {
  expect(captionsLaneBody()).not.toContain("pointer-events-none");
});

test("clicking the caption lane opens the thread rail", () => {
  const body = captionsLaneBody();
  // The lane itself answers a click (a button, or an element with onClick)...
  expect(/onClick=|<button|role="button"/.test(body)).toBe(true);
  // ...and the stage hands it the way to open the thread.
  const use = src.match(/<CaptionsLane\b[^>]*\/>/s)?.[0] ?? "";
  expect(use).not.toBe("");
  expect(/\bon[A-Z]\w*=\{/.test(use)).toBe(true);
  expect(/toggleThread|setThreadOpen/.test(use)).toBe(true);
});
