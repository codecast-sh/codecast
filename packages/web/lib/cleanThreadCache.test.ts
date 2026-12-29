import { describe, expect, test } from "bun:test";
import { CLEAN_ROWS_KEPT, cleanThreadBehind, cleanThreadEdited, deletedRows, joinCleanTail, reachesBackOver, withNewestPage, withOlderPage, withReread, type CleanPage } from "./cleanThreadCache";

/** A tail this visit follows from its first row on. */
const joinLive = (held: any, tail: any[]) => joinCleanTail<any>(held, tail, tail[0].timestamp - 1);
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

test("trimming never parts rows that share a timestamp from each other", () => {
  // The reply at index 1 and the question at index 2 were stored in one instant.
  const rows = Array.from({ length: 302 }, (_, i) => ({ ...(i % 2 ? it(i + 1) : you(i + 1)), timestamp: i === 1 ? 3 : i + 1 }));
  const trimmed = withNewestPage("c", { _id: "c", rows, before: null, until: 302, _cachedAt: 1 }, page([rows[300], rows[301]], 301, 302), 2);
  expect(trimmed.rows.length).toBeLessThanOrEqual(CLEAN_ROWS_KEPT);
  const above = rows.filter((r) => r.timestamp < trimmed.before!);
  expect(withOlderPage(trimmed, trimmed.before!, page(above, null, 0))!.rows.map((r) => r._id)).toEqual(rows.map((r) => r._id));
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
    expect(times(joinLive(held, [it(15), you(20), it(25), it(40)] as any[]))).toEqual([10, 11, 20, 25, 40]);
  });
  test("a tail that is all one exchange is laid on from its first row", () => {
    expect(times(joinLive(held, [it(24), it(25), it(40)] as any[]))).toEqual([10, 11, 20, 24, 25, 40]);
  });
  test("an answer that landed after the page stays when the next exchange opens", () => {
    const at2 = withNewestPage("c", undefined, page([you(1)], null, 2), 1);
    expect(times(joinLive(at2, [it(2), it(3)] as any[]))).toEqual([1, 2, 3]);
    expect(times(joinLive(at2, [it(2), it(3), you(4)] as any[]))).toEqual([1, 2, 3, 4]);
  });
  test("a send still on its way hides neither the answer before it nor what a stale tail lacks", () => {
    const sending = (t: number) => ({ ...you(t), _id: `p${t}`, _clientId: `c${t}`, _isOptimistic: true });
    expect(times(joinLive(held, [it(24), it(40), sending(50)] as any[]))).toEqual([10, 11, 20, 24, 40, 50]);
    expect(times(joinLive(held, [it(9), you(10), sending(50)] as any[]))).toEqual([10, 11, 20, 25, 50]);
    const echoed = { ...held, rows: held.rows.map((r) => (r.timestamp === 20 ? { ...r, client_id: "c19" } : r)) };
    expect(times(joinLive(echoed, [you(10), sending(19)] as any[]))).toEqual([10, 11, 20, 25]);
  });
  test("a tail that ends before the held page keeps the page's newer rows", () => {
    expect(times(joinLive(held, [it(9), you(10), it(11)] as any[]))).toEqual([10, 11, 20, 25]);
    expect(times(joinLive(held, [it(15)] as any[]))).toEqual([10, 11, 20, 25]);
  });
  test("the last row the page read shows as it is now, once", () => {
    const partial = withNewestPage("c", undefined, page([you(1), it(2)], null, 2), 1);
    const grown = { ...it(2), content: "yo, all of it" };
    expect(joinLive(partial, [grown, you(4)] as any[]).map((r: any) => r.content)).toEqual(["hi", "yo, all of it", "hi"]);
  });
  test("a tail that starts past what is held asks for the rows between", () => {
    expect(cleanThreadBehind(held, [it(31)] as any[])).toBe(true);
    expect(cleanThreadBehind(held, [it(29)] as any[])).toBe(false);
    expect(cleanThreadBehind(undefined, [it(31)] as any[])).toBe(false);
  });
});

describe("a message stored twice", () => {
  test("shows once where the tail holds the other copy", () => {
    const held = withNewestPage("c", undefined, page([you(10), it(11), you(20), it(25)], 10, 30), 1);
    // The tail window begins between the two copies.
    expect(joinLive(held, [{ ...you(20), _id: "again" }, it(25), it(40)] as any[]).map((r) => r._id)).toEqual(["u10", "a11", "again", "a25", "a40"]);
  });
  test("shows once across pages when the transcript names it", () => {
    const named = (t: number) => ({ ...you(t), message_uuid: "m1" });
    const held = withNewestPage("c", undefined, page([named(50)], 50, 60), 1);
    expect(times(withOlderPage(held, 50, page([you(10), named(40)], null, 49))!.rows)).toEqual([10, 50]);
  });
});

test("rows held from before an edit keep the thread's older revision", () => {
  const at = (p: CleanPage<any>, revision: number) => ({ ...p, revision });
  const held = withNewestPage("c", undefined, at(page([you(10), you(20)], 10, 25), 1), 1);
  const next = withNewestPage("c", held, at(page([you(20)], 20, 35), 2), 2);
  expect([cleanThreadEdited(next, 1), cleanThreadEdited(next, 2)]).toEqual([false, true]);
  expect(cleanThreadEdited(withNewestPage("c", held, at(page([you(10), you(20)], 10, 35), 2), 2), 2)).toBe(false);
  // Read again whole, while a newer page landed.
  const fresh = withNewestPage("c", undefined, at(page([you(10), you(20)], 10, 25), 2), 2);
  expect(reachesBackOver(fresh, next)).toBe(true);
  expect(reachesBackOver(fresh, { ...next, before: null })).toBe(false);
  const swapped = withReread({ ...next, rows: [...next.rows, you(35)] }, fresh);
  expect(times(swapped.rows)).toEqual([10, 20, 35]);
  expect(swapped.until).toBe(35);
});

describe("a tail cached before this visit", () => {
  const held = withNewestPage<any>("c", undefined, page([you(10), { ...it(11), content: "edited" }, you(20), it(25)], 10, 25), 1);
  test("does not put an old copy over what the page has, and still brings live rows", () => {
    const tail = [you(10), it(11), you(20), { ...it(25), content: "grown" }, it(40)];
    expect(joinCleanTail(held, tail, 24).map((r) => r.content)).toEqual(["hi", "edited", "hi", "grown", "yo"]);
    // The held page is older than the cached tail.
    expect(joinCleanTail(held, tail, 39).map((r) => r.content)).toEqual(["hi", "edited", "hi", "grown", "yo"]);
    // This visit read the whole tail, so its copy is the newer one.
    expect(joinCleanTail(held, tail, 0).map((r) => r.content)).toEqual(["hi", "yo", "hi", "grown", "yo"]);
  });
});

test("a page that reaches further back than what is held moves the cursor there", () => {
  const held = withNewestPage("c", undefined, page([you(20), it(30)], 20, 30), 1);
  const next = withNewestPage("c", held, page([you(10), you(20), it(30)], 10, 30), 2);
  expect(next.before).toBe(10);
  expect(withOlderPage(next, 10, page([you(1)], null, 9))!.rows.map((r) => r._id)).toEqual(["u1", "u10", "u20", "a30"]);
  expect(withNewestPage("c", held, page([you(10), you(20), it(30)], null, 30), 2).before).toBeNull();
});

describe("a held row the live tail lacks", () => {
  const held = withNewestPage<any>("c", undefined, page([you(100), it(150)], 100, 150), 1);
  test("was deleted, and stays out", () => {
    const tail = [you(100), you(200)];
    expect(deletedRows(held, tail, 149).map((r) => r._id)).toEqual(["a150"]);
    expect(times(joinCleanTail(held, tail, 149))).toEqual([100, 200]);
  });
  test("is kept where the tail does not say: before it is live, past its end, or as another copy", () => {
    expect(deletedRows(held, [you(100), you(200)], 150)).toEqual([]);
    expect(times(joinCleanTail(held, [you(100), you(200)], 150))).toEqual([100, 150, 200]);
    expect(deletedRows(held, [you(100), you(120)], 99)).toEqual([]);
    expect(deletedRows(held, [you(100), { ...it(150), _id: "again" }, you(200)], 99)).toEqual([]);
  });
  test("a part of a row the tail has is not one", () => {
    const parts = { ...held, rows: [{ ...you(100), _id: "u100:place" }, { ...it(150), _id: "a150:call1" }] };
    expect(deletedRows(parts, [you(100), it(150), you(200)], 99)).toEqual([]);
  });
});
