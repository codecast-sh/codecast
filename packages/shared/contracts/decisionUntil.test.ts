import { describe, expect, test } from "bun:test";
import { invalidUntil, nextUntil, reaskedUntil, untilReworded, untilSooner, untilWords, type DecisionUntil } from "./decisionUntil";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 28, 15, 0);
const FIVE = Date.UTC(2026, 11, 28, 22, 0); // 5 PM in New York
const NY = "America/New_York";
const then = "The booking lapses and we ask for a new one.";

describe("what a card says about its time", () => {
  test("before it: the reader's own clock and what happens without an answer", () => {
    expect(untilWords({ at: FIVE, then }, NOW, NY)).toEqual({ passed: false, lead: "Answer by Mon, Dec 28, 5:00 PM EST", short: "Answer in 7 h", then });
    expect(untilWords({ at: FIVE, then }, NOW, "Europe/London")!.lead).toContain("10:00 PM GMT");
  });
  test("before it, without that sentence, nothing", () => {
    expect(untilWords({ at: FIVE }, NOW, NY)).toBeNull();
    expect(untilWords(undefined, NOW)).toBeNull();
    expect(untilWords(null, NOW)).toBeNull();
  });
  test("after it: still answerable, the sentence stays, and nobody is said to be told before they are", () => {
    const late = untilWords({ at: FIVE, then }, FIVE, NY)!;
    expect(late).toEqual({ passed: true, lead: "This time has passed. You can still answer, but it may be too late for part of it.", short: "Time passed", then });
    const told = (to: "asker" | "holder" | "role") => untilWords({ at: FIVE, told: { to, at: FIVE } }, FIVE + 1, NY)!.lead;
    expect(told("asker")).toBe("This time has passed. You can still answer, but it may be too late for part of it. The session that asked has been told to update the card.");
    expect(told("holder")).toContain("Another session on its task has been told");
    expect(told("role")).toContain("The lead who looks after this work has been asked");
  });
  test("a moved time names the one before it", () => {
    expect(untilWords({ at: FIVE, moved_from: FIVE + HOUR }, NOW, NY)).toMatchObject({ lead: "Answer by Mon, Dec 28, 5:00 PM EST", moved: "Moved from Mon, Dec 28, 6:00 PM EST" });
    expect(untilWords({ at: FIVE, then, moved_from: FIVE + 3 * HOUR }, NOW, NY)!.moved).toBe("Moved from Mon, Dec 28, 8:00 PM EST");
  });
  test("a list row counts down in one unit", () => {
    const short = (ms: number) => untilWords({ at: NOW + ms, then }, NOW)!.short;
    expect([short(20_000), short(40 * 60_000), short(47 * HOUR), short(72 * HOUR)]).toEqual(["Answer in 1 min", "Answer in 40 min", "Answer in 47 h", "Answer in 3 days"]);
  });
});

describe("an ask or an edit", () => {
  const card: DecisionUntil = { at: FIVE, then, told: { to: "asker", at: FIVE } };
  test("nothing sent keeps it, null takes it off", () => {
    expect(nextUntil(card, undefined)).toBe(card);
    expect(nextUntil(card, null)).toBeUndefined();
  });
  test("a new time alone keeps the sentence, remembers the old time, and is to be told about again", () => {
    const next = nextUntil(card, { at: FIVE + HOUR });
    expect(next).toEqual({ at: FIVE + HOUR, then, moved_from: FIVE });
    expect(untilReworded(card, next)).toBe(false);
  });
  test("new words on the same time keep who was told and the earlier move", () => {
    const next = nextUntil({ ...card, moved_from: 1 }, { at: FIVE, then: "Nothing changes." });
    expect(next).toEqual({ at: FIVE, then: "Nothing changes.", moved_from: 1, told: card.told! });
    expect(untilReworded(card, next)).toBe(true);
  });
  test("adding or taking off the sentence is wording; a bare time put on or taken off is not", () => {
    expect(untilReworded({ at: FIVE }, nextUntil({ at: FIVE }, { at: FIVE, then }))).toBe(true);
    expect(untilReworded(card, nextUntil(card, { at: FIVE, then: "" }))).toBe(true);
    expect(untilReworded(card, undefined)).toBe(true);
    expect(untilReworded(undefined, { at: FIVE })).toBe(false);
    expect(untilReworded({ at: FIVE }, undefined)).toBe(false);
  });
  test("sooner is an earlier time or a first one the card shows, never a later one or none", () => {
    expect(untilSooner(card, { at: FIVE - 1 })).toBe(true);
    expect(untilSooner(undefined, { at: FIVE, then })).toBe(true);
    expect(untilSooner(undefined, { at: FIVE })).toBe(false); // the card shows nothing yet
    expect(untilSooner(card, { at: FIVE + 1 })).toBe(false);
    expect(untilSooner(card, card)).toBe(false);
    expect(untilSooner(card, undefined)).toBe(false);
  });
  test("asked again without a time keeps one ahead and drops one that passed; a new one keeps the sentence", () => {
    expect(reaskedUntil(card, undefined, NOW)).toBe(card);
    expect(reaskedUntil(card, undefined, FIVE)).toBeUndefined();
    expect(reaskedUntil(card, { at: FIVE + HOUR }, FIVE)).toEqual({ at: FIVE + HOUR, then, moved_from: FIVE });
  });
  test("a passed or unreadable time is refused", () => {
    expect(invalidUntil({ at: NOW }, NOW)).toContain("already passed");
    for (const at of [NaN, Infinity, 99999999999999999, 8.64e15 + 1]) expect(invalidUntil({ at }, NOW)).toContain("not a time");
    expect(invalidUntil({ at: 8.64e15 }, NOW)).toBeNull();
    expect(invalidUntil({ at: FIVE, then: "x".repeat(301) }, NOW)).toContain("one sentence");
    expect(invalidUntil({ at: FIVE, then }, NOW)).toBeNull();
    expect(invalidUntil(null, NOW)).toBeNull();
  });
});
