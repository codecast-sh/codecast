import { expect, test } from "bun:test";
import { GIST_CHARS, gistFallback, gistSource, needsGist } from "./messageGist";

const REST = " The rest is detail for whoever opens it.".repeat(5);

test("a long message reads as its first sentence, without its markup", () => {
  expect(gistFallback(`**Proof is ready** in \`./run\`. Two failures are confirmed.${REST}`)).toBe("Proof is ready in ./run.");
});

test("a short message reads whole, so an ask after its first sentence shows", () => {
  expect(gistFallback("**CI is green** on the export branch. Do not merge it until I write back.")).toBe("CI is green on the export branch. Do not merge it until I write back.");
});

test("a path or a version does not end the sentence", () => {
  expect(gistFallback(`Release 1.1.674 is live on every host.${REST}`)).toBe("Release 1.1.674 is live on every host.");
});

test("a long opening is cut at a word", () => {
  const line = gistFallback("word ".repeat(80));
  expect(line.length).toBeLessThanOrEqual(GIST_CHARS + 1);
  expect(line.endsWith("word…")).toBe(true);
});

test("only a body longer than a line asks for a summary", () => {
  expect(needsGist("Merged, thanks.")).toBe(false);
  expect(needsGist("A sentence about the queue. ".repeat(10))).toBe(true);
  expect(gistFallback("")).toBe("");
});

test("a summary is written from what was sent, without its envelope or a run's instructions", () => {
  expect(gistSource('<session-message from="jx7c6zk" intent="done">\nThe fix is live.\n</session-message>')).toBe("The fix is live.");
  expect(gistSource("Scheduled task\n\nCheck the queue.\n---\nInstructions: end with a summary")).toBe("Scheduled task\n\nCheck the queue.");
  expect(gistSource("[Workflow harness — computed task] Written by the workflow script.\n  Review the refunds change.\n\n  - Say what breaks.")).toBe("Review the refunds change.\n\n- Say what breaks.");
  expect(gistSource("Plain words about <b>tags</b>.")).toBe("Plain words about <b>tags</b>.");
});
