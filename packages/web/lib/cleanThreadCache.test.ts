import { describe, expect, test } from "bun:test";
import { CLEAN_ROWS_KEPT, cleanThreadBehind, joinCleanTail, withNewestPage, withOlderPage, type CleanPage } from "./cleanThreadCache";

const you = (t: number) => ({ _id: `u${t}`, role: "user", timestamp: t, content: "hi" });
const it = (t: number) => ({ _id: `a${t}`, role: "assistant", timestamp: t, content: "yo" });
const page = (rows: any[], next_before: number | null, until: number): CleanPage<any> => ({ rows, next_before, until, drawable: rows.length });
const times = (rows: { timestamp: number }[]) => rows.map((r) => r.timestamp);

describe("withNewestPage", () => {
  test("a newer page replaces what it covers and keeps the older rows below it", () => {
    const held = withNewestPage("c", undefined, page([you(10), it(11), you(20), it(21)], 10, 25), 1);
    const next = withNewestPage("c", held, page([you(20), it(21), it(22), you(30)], 20, 35), 2);
    expect(times(next.rows)).toEqual([10, 11, 20, 21, 22, 30]);
    expect(next).toMatchObject({ before: 10, until: 35 });
  });
  test("a page that does not reach what is held starts over, so no gap is hidden", () => {
    const held = withNewestPage("c", undefined, page([you(10)], 10, 15), 1);
    const next = withNewestPage("c", held, page([you(100)], 90, 120), 2);
    expect(times(next.rows)).toEqual([100]);
    expect(next.before).toBe(90);
  });
  test("a thread that reached its beginning is replaced whole", () => {
    const held = withNewestPage("c", undefined, page([you(10)], null, 15), 1);
    expect(withNewestPage("c", held, page([you(10), it(12)], null, 15), 2)).toMatchObject({ before: null });
  });
  test("what a long scroll loaded is trimmed on the next visit, at an exchange's start", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => (i % 2 ? it(i + 1) : you(i + 1)));
    const next = withNewestPage("c", { _id: "c", rows, before: null, until: 1000, _cachedAt: 1 }, page([you(999), it(1000), you(1001)], 999, 1001), 2);
    expect(next.rows.length).toBeLessThanOrEqual(CLEAN_ROWS_KEPT);
    expect(next.rows[0].role).toBe("user");
    expect(next.before).toBe(next.rows[0].timestamp);
  });
});

describe("withOlderPage", () => {
  const held = withNewestPage("c", undefined, page([you(50)], 50, 60), 1);
  test("goes in front and moves the cursor", () => {
    const next = withOlderPage(held, 50, page([you(10), it(11)], null, 49))!;
    expect(times(next.rows)).toEqual([10, 11, 50]);
    expect(next).toMatchObject({ before: null, until: 60 });
  });
  test("is dropped when the thread moved on meanwhile", () => {
    expect(withOlderPage(held, 40, page([you(10)], null, 39))).toBeNull();
    expect(withOlderPage(undefined, 50, page([], null, 0))).toBeNull();
  });
});

describe("joinCleanTail", () => {
  const held = withNewestPage("c", undefined, page([you(10), it(11), you(20), it(25)], 10, 30), 1);
  test("the live tail takes over from the first exchange that opens in it", () => {
    expect(times(joinCleanTail(held, [it(15), you(20), it(25), it(40)] as any[]))).toEqual([10, 11, 20, 25, 40]);
  });
  test("a tail that is all one exchange is laid on from its first row", () => {
    expect(times(joinCleanTail(held, [it(24), it(25), it(40)] as any[]))).toEqual([10, 11, 20, 24, 25, 40]);
  });
  test("a tail that starts past what is held asks for the rows between", () => {
    expect(cleanThreadBehind(held, [it(31)] as any[])).toBe(true);
    expect(cleanThreadBehind(held, [it(29)] as any[])).toBe(false);
    expect(cleanThreadBehind(undefined, [it(31)] as any[])).toBe(false);
  });
});
