import { describe, expect, test } from "bun:test";
import { describeUntil, parseUntil, parseUntilTime, resolveUntil } from "./decideUntil";

const NOW = Date.UTC(2026, 11, 28, 15, 0);
const FIVE_NY = Date.UTC(2026, 11, 28, 22, 0);
const time = (s: string) => parseUntilTime(s, NOW);

describe("the time", () => {
  test("every way to name the same instant", () => {
    for (const s of ["2026-12-28 17:00 ET", "2026-12-28 17:00 EST", "2026-12-28T17:00-05:00", "2026-12-28T17:00-0500", "2026-12-28T22:00:00.000Z", "2026-12-28T22:00Z", "2026-12-28 22:00 utc", "2026-12-28 17:00 America/New_York", "2026-12-28 23:00 Europe/Paris", String(FIVE_NY), "7h", "420m"]) expect(`${s} ${time(s)}`).toBe(`${s} ${FIVE_NY}`);
    expect(time("2d")).toBe(NOW + 2 * 86_400_000);
    expect(time("2026-12-29 03:30 Asia/Kolkata")).toBe(FIVE_NY);
  });
  test("summer time is read on that day's clock", () => {
    expect(time("2027-07-01 17:00 ET")).toBe(Date.UTC(2027, 6, 1, 21, 0));
    expect(time("2027-07-01 17:00 EDT")).toBe(Date.UTC(2027, 6, 1, 21, 0));
    expect(time("2027-07-01 17:00 MST")).toBe(Date.UTC(2027, 6, 2, 0, 0));
    // The clocks change at 2 AM on March 14: an hour before and after it.
    expect(time("2027-03-14 01:30 ET")).toBe(Date.UTC(2027, 2, 14, 6, 30));
    expect(time("2027-03-14 03:30 ET")).toBe(Date.UTC(2027, 2, 14, 7, 30));
    expect(() => time("2027-03-14 02:30 ET")).toThrow("skip that time");
    for (const zone of ["ET", "America/New_York"]) expect(() => time(`2027-11-07 01:30 ${zone}`)).toThrow("ambiguous");
    expect(time("2027-11-07T01:30-04:00")).toBe(Date.UTC(2027, 10, 7, 5, 30));
    expect(time("2027-11-07T01:30-05:00")).toBe(Date.UTC(2027, 10, 7, 6, 30));
  });
  test("one that names no single instant is refused, with how to write it", () => {
    expect(() => time("2026-12-28 17:00")).toThrow('names no time zone');
    expect(() => time("2026-12-28T17:00")).toThrow('2026-12-28 17:00 ET');
    expect(() => time("2026-12-28")).toThrow("names no hour");
    expect(() => time("today 5pm")).toThrow("not a time it can read");
    expect(() => time("2026-12-28 17:00 Mars/Base")).toThrow("not a time zone it knows");
    expect(() => time("2026-02-30 17:00 ET")).toThrow("no such day");
    expect(() => time("2026-12-28 25:00 ET")).toThrow("no such day or time");
    for (const zone of ["+99:99", "+05:60", "+14:01", "-12:01"]) expect(() => time(`2030-01-01T12:00${zone}`)).toThrow(`no clock is ${zone} from UTC`);
    expect(time("2030-01-01T12:00+14:00")).toBe(Date.UTC(2029, 11, 31, 22, 0));
    expect(time("2030-01-01T12:00-12:00")).toBe(Date.UTC(2030, 0, 2, 0, 0));
  });
});

describe("the flag", () => {
  test("a time alone says nothing of the sentence; :: gives it, or takes it off", () => {
    expect(parseUntil("7h", NOW)).toEqual({ at: FIVE_NY });
    expect(parseUntil("7h :: The booking lapses :: we ask again.", NOW)).toEqual({ at: FIVE_NY, then: "The booking lapses :: we ask again." });
    expect(parseUntil("7h ::", NOW)).toEqual({ at: FIVE_NY, then: "" });
  });
  test("a time that has passed is refused", () => {
    expect(() => parseUntil("2026-12-28 09:00 ET :: x", NOW)).toThrow("already passed");
    expect(() => parseUntil("0h", NOW)).toThrow("already passed");
  });
  test("a number or a span past what a date can hold is refused", () => {
    for (const s of ["99999999999999999", "99999999999d"]) expect(() => parseUntil(s, NOW)).toThrow("is not a time");
  });
  test("flag before spec, and --no-until only on an edit", () => {
    expect(resolveUntil(undefined, undefined, false, NOW)).toEqual({});
    expect(resolveUntil("7h", "1h", false, NOW)).toEqual({ until: { at: FIVE_NY } });
    expect(resolveUntil(undefined, "7h :: x", false, NOW)).toEqual({ until: { at: FIVE_NY, then: "x" } });
    expect(resolveUntil(false, undefined, true, NOW)).toEqual({ until: null });
    expect(() => resolveUntil(false, undefined, false, NOW)).toThrow("cast decide edit");
    expect(() => resolveUntil(undefined, 5, false, NOW)).toThrow("--spec");
  });
});

test("the list says the time, its move, what happens without an answer, and when the card itself shows nothing", () => {
  const line = describeUntil({ at: FIVE_NY, then: "It lapses.", moved_from: FIVE_NY - 3_600_000 }, NOW);
  expect(line).toContain("Answer by");
  expect(line).toContain("Moved from");
  expect(line).toContain("Without an answer: It lapses.");
  expect(describeUntil({ at: FIVE_NY }, NOW)).toContain("the card shows nothing until then");
  expect(describeUntil({ at: NOW }, NOW)).toStartWith("This time has passed.");
});
