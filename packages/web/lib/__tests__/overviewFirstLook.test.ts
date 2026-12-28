// The overview before one is written: the requests the window already holds,
// and a signature that a streaming reply leaves alone.
import { describe, expect, test } from "bun:test";
import { firstLook, userRowsSig } from "../overviewFirstLook";

const ask = (n: number, more = {}) => ({ _id: `m${n}`, role: "user" as const, content: `Ask ${n}`, timestamp: n, ...more });

describe("firstLook", () => {
  test("the first request and the latest three, with how many lie between", () => {
    const look = firstLook([1, 2, 3, 4, 5, 6].map((n) => ask(n)), undefined, false);
    expect(look.asks.map((a) => a.text)).toEqual(["Ask 1", "Ask 4", "Ask 5", "Ask 6"]);
    expect(look.between).toBe(2);
    expect(firstLook([ask(1), ask(2)], undefined, false)).toMatchObject({ between: 0, asks: [{ id: "m1" }, { id: "m2" }] });
  });
  test("only what people asked: agents, tool answers, replies and bare nudges stay out", () => {
    const loaded = [
      ask(1),
      ask(2, { content: '<session-message from="jx7aaaa">Done with the icons.</session-message>' }),
      ask(3, { content: "", tool_results: [{ tool_use_id: "t", content: "ok" }] }),
      ask(4, { content: "continue" }),
      { ...ask(5), role: "assistant" },
      ask(6, { content: `long ${"x".repeat(400)}` }),
    ];
    const { asks } = firstLook(undefined, loaded as any, false);
    expect(asks.map((a) => a.id)).toEqual(["m1", "m6"]);
    expect(asks[1].text.length).toBeLessThanOrEqual(160);
  });
  test("a tap on a card is an answer, not a request, unless it says more", () => {
    const tap = (more = "") => `Decision: Approve for this session\n<cast-decision id="d1" question="Run it?"/>${more}`;
    expect(firstLook([ask(1), ask(2, { content: "Decision: Approve for this session" }), ask(3, { content: tap() }), ask(4, { content: tap("\n\nand then rename it") })], undefined, false).asks.map((a) => a.id)).toEqual(["m1", "m4"]);
  });
  test("the brief a program opened a session with is not a person's, and a sender keeps their id", () => {
    const { asks } = firstLook([ask(1), ask(2, { from_user_id: "sam" })], undefined, true);
    expect(asks.map((a) => [a.asked.from, a.asked.by])).toEqual([["session", undefined], ["person", "sam"]]);
  });
});

test("a streaming reply leaves the signature alone, a new request changes it", () => {
  const base = [ask(1), { ...ask(2), role: "assistant" }];
  const sig = userRowsSig(base);
  expect(userRowsSig([ask(1), { ...ask(2), role: "assistant", content: "more words" }, { ...ask(3), role: "assistant" }])).toBe(sig);
  expect(userRowsSig([...base, ask(4)])).not.toBe(sig);
  expect(userRowsSig(undefined)).toBe("");
});
