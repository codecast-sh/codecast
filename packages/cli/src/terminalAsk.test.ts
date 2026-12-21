import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { askLine, askYesNo } from "./terminalAsk.js";

const real = Object.getOwnPropertyDescriptor(process, "stdin")!;

afterEach(() => {
  Object.defineProperty(process, "stdin", real);
});

/** Replaces process.stdin with a stream the test ends or writes to. */
function fakeStdin(): PassThrough {
  const input = new PassThrough();
  Object.defineProperty(process, "stdin", { value: input, configurable: true });
  return input;
}

/** The answer, or "never" when nothing resolves within a second: a hang is the failure this guards. */
const settle = (p: Promise<unknown>): Promise<unknown> => Promise.race([p, new Promise((r) => setTimeout(() => r("never"), 1000))]);

describe("askLine", () => {
  test("a stdin that closes before an answer resolves empty instead of hanging", async () => {
    const input = fakeStdin();
    const answer = askLine("ok? ");
    input.end();
    expect(await settle(answer)).toBe("");
  });

  test("a closed stdin reads as no", async () => {
    const input = fakeStdin();
    const answer = askYesNo("ok? [y/N] ");
    input.end();
    expect(await settle(answer)).toBe(false);
  });

  test("a typed line is the answer", async () => {
    const input = fakeStdin();
    const answer = askYesNo("ok? [y/N] ");
    input.write("yes\n");
    expect(await settle(answer)).toBe(true);
  });
});
