import { expect, test } from "bun:test";
import { fewAtOnce } from "./fewAtOnce.js";

test("never more than its number run, all of them do, and one that throws gives its place on", async () => {
  let now = 0;
  let peak = 0;
  const run = fewAtOnce(async (i: number) => {
    peak = Math.max(peak, ++now);
    await Bun.sleep(1);
    now--;
    if (i === 1) throw new Error("one");
    return i;
  }, 3);
  const ended = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => run(i)));
  expect(peak).toBe(3);
  expect(ended.map((e) => (e.status === "fulfilled" ? e.value : "threw"))).toEqual([0, "threw", 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(await run(10)).toBe(10);
});
