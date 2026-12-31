// The overview before one is written: the requests the window already holds,
// and a signature that a streaming reply leaves alone.
import { describe, expect, test } from "bun:test";
import { NAV_ROW_SNIPPET_CHARS } from "@codecast/convex/convex/userMessagesFilter";
import { firstLook, userRowsSig } from "../overviewFirstLook";

const ask = (n: number, more = {}) => ({ _id: `m${n}`, role: "user" as const, content: `Ask ${n}`, timestamp: n, ...more });

describe("firstLook", () => {
  test("every request, oldest first and whole", () => {
    const whole = `Fix the login page.\n\n${"x".repeat(400)}`;
    const asks = firstLook([1, 2, 3, 4, 5, 6, 7].map((n) => ask(n, n === 4 ? { content: whole } : {})), undefined, false);
    expect(asks.map((a) => a.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
    expect(asks[3].text).toBe(whole);
    expect(asks.some((a) => a.clipped)).toBe(false);
  });
  test("one the cache holds only the opening of says so, until the transcript has it whole", () => {
    const opening = "y".repeat(NAV_ROW_SNIPPET_CHARS);
    expect(firstLook([ask(1, { content: opening })], undefined, false)[0].clipped).toBe(true);
    const [held] = firstLook([ask(1, { content: opening })], [ask(1, { content: `${opening} and the end` })], false);
    expect(held.clipped).toBeUndefined();
    expect(held.text.endsWith("and the end")).toBe(true);
  });
  test("a line codecast delivered for a program is nobody's request", () => {
    const wake = { content: "ct-7 is unblocked: the review passed.", queued: "program" };
    expect(firstLook([ask(1), ask(2, wake)], undefined, false).map((a) => a.id)).toEqual(["m1"]);
    expect(firstLook([ask(1), ask(2, { content: wake.content })], [ask(2, wake)], false).map((a) => a.id)).toEqual(["m1"]);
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
    const asks = firstLook(undefined, loaded as any, false);
    expect(asks.map((a) => a.id)).toEqual(["m1", "m6"]);
  });
  test("an answer to a card is not a request, whatever is added to it", () => {
    const tap = (more = "") => `Decision: Approve for this session\n<cast-decision id="d1" question="Run it?"/>${more}`;
    expect(firstLook([ask(1), ask(2, { content: "Decision: Approve for this session" }), ask(3, { content: tap() }), ask(4, { content: tap("\n\nRan: cast x exit 0") })], undefined, false).map((a) => a.id)).toEqual(["m1"]);
  });
  test("the brief a program opened a session with is not a person's, and a sender keeps their id", () => {
    const asks = firstLook([ask(1), ask(2, { from_user_id: "sam" })], undefined, true);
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
