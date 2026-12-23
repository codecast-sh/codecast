import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FRAME_UNITS, paced } from "./pace";

// Frames are made by hand: a test says when the browser has laid out and painted.
let frames: Array<() => void> = [];
const realRaf = globalThis.requestAnimationFrame;
const realCancel = globalThis.cancelAnimationFrame;
const frame = () => {
  const due = frames;
  frames = [];
  for (const f of due) f();
};
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  frames = [];
  globalThis.requestAnimationFrame = ((f: () => void) => frames.push(f)) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    frames[id - 1] = () => {};
  }) as typeof cancelAnimationFrame;
});
afterEach(() => {
  globalThis.requestAnimationFrame = realRaf;
  globalThis.cancelAnimationFrame = realCancel;
});

describe("paced", () => {
  // One test body: the account of a frame is shared by every caller of the module, so the steps follow one another.
  test("pieces of one frame stay within its units, and the rest wait for the frame", async () => {
    const ran: string[] = [];
    // The first piece of a frame is always allowed, however heavy.
    paced(FRAME_UNITS * 3, () => ran.push("heavy"));
    // Anything after it waits for the frame.
    paced(1, () => ran.push("small"));
    await turn();
    expect(ran).toEqual(["heavy"]);
    frame();
    await turn();
    expect(ran).toEqual(["heavy", "small"]);
    // The small piece opened the account of the new frame with 1 unit: two pieces of 999 fit it, a third that would pass the units waits.
    paced(FRAME_UNITS / 2 - 1, () => ran.push("a"));
    paced(FRAME_UNITS / 2 - 1, () => ran.push("b"));
    paced(FRAME_UNITS / 2 - 1, () => ran.push("c"));
    await turn();
    expect(ran.slice(2)).toEqual(["a", "b"]);
    frame();
    await turn();
    expect(ran.slice(2)).toEqual(["a", "b", "c"]);
  });

  test("a piece that was stopped never runs, waiting for the frame or not", async () => {
    frame();
    await turn();
    const ran: string[] = [];
    paced(FRAME_UNITS, () => ran.push("first"));
    const waiting = paced(FRAME_UNITS, () => ran.push("waiting"));
    waiting();
    const started = paced(1, () => ran.push("started"));
    started();
    frame();
    await turn();
    expect(ran).toEqual(["first"]);
  });
});
