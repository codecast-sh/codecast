import { expect, test } from "bun:test";
import { pageSessions, warmGalleries } from "./pageWarm";

test("recent sessions outside the inbox come first and overlap only once", () => {
  expect(pageSessions([{kind:"view",key:"v"}, {kind:"session",key:"old"}, {kind:"session",key:"both"}], new Set(["inbox","both"]))).toEqual(["old","both","inbox"]);
});

test("gallery reads stay bounded, skip unchanged sessions and ignore late replies", async () => {
  let active = 0, peak = 0;
  const calls: string[] = [], received: string[] = [];
  const queue = warmGalleries(async id => {
    calls.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { _id:id, pages:[] };
  }, row => received.push(row._id));
  const sessions = new Map([["a",1],["b",1],["c",1],["d",1]]);
  queue.update(sessions);
  queue.update(new Map([["a",1],["c",1],["d",1]]));
  await Bun.sleep(0);
  expect(peak).toBe(2);
  expect(received).toEqual(["a","c","d"]);
  queue.update(new Map([["a",1],["c",2],["d",1]]));
  queue.stop();
  await Bun.sleep(0);
  expect(calls).toEqual(["a","b","c","d","c"]);
  expect(received).toEqual(["a","c","d"]);
});
