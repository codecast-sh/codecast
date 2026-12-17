// When the classifier asks again (asksNow): the ask schedule alone, as a pure function. priorityClassifier.test.ts drives it
// through real messages, titles and pins.
import { expect, test } from "bun:test";
import { ASKS_PER_SESSION, ERRORS_PER_SESSION, PENDING_STALE_MS, asksNow } from "./priorityClassifierHook";

test("asksNow: a live pending ask holds the next; one that died (older than PENDING_STALE_MS) does not; a failed call asks again; a filing, a skip or the cap stops asks", () => {
  const now = 1_000_000_000;
  const ask = (status: "pending" | "new" | "placed" | "error" | "skipped", ago: number) => ({ status, at: now - ago });
  expect(asksNow([], now)).toBe(true);
  expect(asksNow([ask("new", 60_000)], now)).toBe(true);
  expect(asksNow([ask("new", 120_000), ask("pending", 30_000)], now)).toBe(false);
  // The pending ask's job died before it settled: the session is asked again, by its last settled answer.
  expect(asksNow([ask("new", PENDING_STALE_MS + 120_000), ask("pending", PENDING_STALE_MS + 60_000)], now)).toBe(true);
  expect(asksNow([ask("pending", PENDING_STALE_MS + 1)], now)).toBe(true);
  expect(asksNow([ask("new", 120_000), ask("placed", 60_000)], now)).toBe(false);
  // A call that failed (a spent balance, a timeout, an unreadable reply) answered nothing: the next message asks again.
  expect(asksNow([ask("error", 60_000)], now)).toBe(true);
  expect(asksNow([ask("new", 120_000), ask("skipped", 60_000)], now)).toBe(false);
  // An outage's failed calls never use up the answered asks: twelve errors, then the next message asks.
  expect(asksNow(Array.from({ length: ASKS_PER_SESSION }, (_, i) => ask("error", (i + 1) * 60_000)), now)).toBe(true);
  expect(asksNow([...Array.from({ length: ASKS_PER_SESSION - 1 }, (_, i) => ask("new", (i + 100) * 60_000)), ...Array.from({ length: ASKS_PER_SESSION }, (_, i) => ask("error", (i + 1) * 60_000))], now)).toBe(true);
  expect(asksNow(Array.from({ length: ERRORS_PER_SESSION }, (_, i) => ask("error", (i + 1) * 60_000)), now)).toBe(false);
  expect(asksNow(Array.from({ length: ASKS_PER_SESSION }, (_, i) => ask("new", (i + 1) * 60_000)), now)).toBe(false);
});
