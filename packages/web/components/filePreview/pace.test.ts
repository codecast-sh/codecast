import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FRAME_UNITS, createSettle, paced } from "./pace";

// Frames are made by hand: a test says when the browser has laid out and painted.
let frames: Array<() => void> = [];
const realRaf = globalThis.requestAnimationFrame;
const frame = () => {
  const due = frames;
  frames = [];
  for (const f of due) f();
};
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
/** The frame account is shared by the whole module: every test starts from a frame that is over and a line that is empty. */
const quiet = async () => {
  for (let i = 0; i < 80 && frames.length; i++) {
    frame();
    await turn();
  }
};

beforeEach(async () => {
  frames = [];
  globalThis.requestAnimationFrame = ((f: () => void) => frames.push(f)) as typeof requestAnimationFrame;
  await quiet();
});
afterEach(async () => {
  await quiet();
  globalThis.requestAnimationFrame = realRaf;
});

describe("paced", () => {
  test("pieces of one frame stay within its units, and the rest wait for the frame", async () => {
    const ran: string[] = [];
    // The first piece of a frame is always allowed, however heavy.
    paced(FRAME_UNITS * 3, () => ran.push("heavy"));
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

  test("sixty waiters are let through a frame's worth at a time, in the order they came", async () => {
    const ran: number[] = [];
    const sizes: number[] = [];
    for (let i = 0; i < 60; i++) paced(400, () => ran.push(i));
    let before = 0;
    for (let f = 0; f < 20 && ran.length < 60; f++) {
      await turn();
      sizes.push(ran.length - before);
      before = ran.length;
      frame();
    }
    expect(ran).toEqual(Array.from({ length: 60 }, (_, i) => i));
    // 400 units each: five fit a frame of 2,000, and no frame is given more.
    expect(Math.max(...sizes)).toBe(FRAME_UNITS / 400);
    expect(sizes.filter((n) => n > 0).length).toBe(60 / (FRAME_UNITS / 400));
  });

  test("the first in line gets through when a frame starts, however heavy, and the ones behind it do not overtake it", async () => {
    const ran: string[] = [];
    paced(1_500, () => ran.push("a"));
    paced(FRAME_UNITS * 3, () => ran.push("heavy"));
    paced(100, () => ran.push("small"));
    await turn();
    expect(ran).toEqual(["a"]);
    frame();
    await turn();
    expect(ran).toEqual(["a", "heavy"]);
    frame();
    await turn();
    expect(ran).toEqual(["a", "heavy", "small"]);
  });

  test("a piece that was stopped while it waited leaves the line, and the ones behind it move up", async () => {
    const ran: number[] = [];
    const stops = Array.from({ length: 60 }, (_, i) => paced(400, () => ran.push(i)));
    for (let i = 0; i < 60; i += 3) stops[i]();
    for (let f = 0; f < 20; f++) {
      await turn();
      frame();
    }
    await turn();
    expect(ran).toEqual(Array.from({ length: 60 }, (_, i) => i).filter((i) => i % 3 !== 0));
  });

  test("a piece that was stopped after it was let through never runs", async () => {
    const ran: string[] = [];
    const stop = paced(1, () => ran.push("started"));
    stop();
    await turn();
    expect(ran).toEqual([]);
  });
});

describe("createSettle", () => {
  test("says when the last thing that began has ended, after the effects of the turn", async () => {
    const settle = createSettle();
    const seen: number[] = [];
    settle.subscribe(() => seen.push(settle.pending()));
    const first = settle.begin();
    const second = settle.begin();
    expect(settle.pending()).toBe(2);
    first();
    first();
    expect(settle.pending()).toBe(1);
    // One ends and another begins in the same turn: nobody is told that nothing is left.
    second();
    const third = settle.begin();
    await turn();
    expect(settle.pending()).toBe(1);
    third();
    await turn();
    expect(settle.pending()).toBe(0);
    // Whoever was told saw one thing left until the last ended.
    expect(seen.slice(0, -1).every((n) => n > 0)).toBe(true);
    expect(seen[seen.length - 1]).toBe(0);
  });
});
