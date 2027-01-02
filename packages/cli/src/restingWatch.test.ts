import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { restingWatch } from "./restingWatch";

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

/** A client whose live queries answer when told to, or at once with `cached`. */
function fakeClient(cached?: unknown) {
  const live = new Set<(value: unknown) => void>();
  const asks: unknown[] = [];
  return {
    asks,
    live,
    push: (value: unknown) => [...live].forEach((tell) => tell(value)),
    onUpdate(query: string, args: unknown, tell: (value: unknown) => void) {
      asks.push([query, args]);
      live.add(tell);
      if (cached !== undefined) tell(cached);
      return () => void live.delete(tell);
    },
  };
}

test("each answer ends the subscription, and the next is asked for after the rest", () => {
  const client = fakeClient();
  const seen: unknown[] = [];
  const stop = restingWatch(client, "q", { a: 1 }, (v) => seen.push(v), 1_000);
  // A slow first answer is waited for, never asked for twice.
  jest.advanceTimersByTime(5_000);
  expect([client.asks.length, client.live.size]).toEqual([1, 1]);
  client.push("one");
  expect([seen, client.live.size]).toEqual([["one"], 0]);
  client.push("unheard");
  jest.advanceTimersByTime(999);
  expect(client.live.size).toBe(0);
  jest.advanceTimersByTime(1);
  expect(client.asks).toEqual([["q", { a: 1 }], ["q", { a: 1 }]]);
  client.push("two");
  expect(seen).toEqual(["one", "two"]);
  stop();
  jest.advanceTimersByTime(5_000);
  expect([client.asks.length, client.live.size]).toEqual([2, 0]);
});

test("an answer that comes before the subscription is returned still ends it", () => {
  const client = fakeClient("held");
  const seen: unknown[] = [];
  const stop = restingWatch(client, "q", {}, (v) => seen.push(v), 1_000);
  expect([seen, client.live.size]).toEqual([["held"], 0]);
  jest.advanceTimersByTime(1_000);
  expect([seen, client.live.size]).toEqual([["held", "held"], 0]);
  stop();
});

test("stopping while an answer is awaited ends the subscription and hears nothing more", () => {
  const client = fakeClient();
  const seen: unknown[] = [];
  const stop = restingWatch(client, "q", {}, (v) => seen.push(v), 1_000);
  const [tell] = client.live;
  stop();
  tell("late");
  jest.advanceTimersByTime(2_000);
  expect([seen, client.asks.length, client.live.size]).toEqual([[], 1, 0]);
});
