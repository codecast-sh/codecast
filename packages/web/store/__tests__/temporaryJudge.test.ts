// What Delete now does with the server's read (store/temporaryReview judgeRead): the window is compared along its whole length, and the
// page is added only when nothing can lie between it and the window.
import { describe, expect, test } from "bun:test";
import { judgeRead, putNewestPage, type ReviewRead } from "../temporaryReview";
import { useInboxStore } from "../inboxStore";

const row = (n: number, content = `row ${n}`, over: Record<string, unknown> = {}) => ({ _id: `m${n}`, timestamp: 1000 + n, role: "assistant", content, ...over }) as any;
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));
/** The time the read was asked from: the oldest row the window showed. */
const R = 1000;
const read = (page: any[], range?: ReviewRead["range"]): ReviewRead => ({ page, ...(range ? { range } : {}), has_more_above: true, message_count: 1, transcript_revision: 0, tail_signature: "s" });

describe("judgeRead", () => {
  test("a window that shows the range and the page is left as it is", () => {
    expect(judgeRead(rows(0, 10), read(rows(5, 10), { rows: rows(0, 5), complete: true, from: R }))).toBe("same");
  });
  test("a page row the window lacks is added when the whole range matched", () => {
    expect(judgeRead(rows(0, 9), read(rows(5, 10), { rows: rows(0, 5), complete: true, from: R }))).toBe("add");
  });
  test("a range row the window lacks, or shows differently, replaces the window", () => {
    expect(judgeRead([...rows(0, 2), ...rows(3, 10)], read(rows(5, 10), { rows: rows(0, 5), complete: true, from: R }))).toBe("replace");
    expect(judgeRead([...rows(0, 2), row(2, "old words"), ...rows(3, 10)], read(rows(5, 10), { rows: rows(0, 5), complete: true, from: R }))).toBe("replace");
  });
  test("rows only the window has are not looked at", () => {
    expect(judgeRead([...rows(0, 10), row(99, "mine", { _isOptimistic: true })], read(rows(5, 10), { rows: rows(0, 5), complete: true, from: R }))).toBe("same");
  });
  test("a window that holds rows behind the page with no whole range (an older server, or a read cut by its budget) is replaced", () => {
    expect(judgeRead(rows(0, 10), read(rows(5, 10)))).toBe("replace");
    expect(judgeRead(rows(0, 10), read(rows(5, 10), { rows: [], complete: false, from: R }))).toBe("replace");
  });
  test("rows loaded behind the oldest row the read was asked from, while it was out, were not compared: the window is replaced", () => {
    expect(judgeRead(rows(0, 10), read(rows(5, 10), { rows: rows(2, 5), complete: true, from: 1002 }))).toBe("replace");
  });
  test("a window that holds nothing behind the page needs no range", () => {
    expect(judgeRead(rows(5, 10), read(rows(5, 10)))).toBe("same");
    expect(judgeRead(rows(7, 10), read(rows(5, 10)))).toBe("add");
    expect(judgeRead([], read(rows(5, 10)))).toBe("add");
  });
});

describe("putNewestPage", () => {
  test("adds the page to the window only when told nothing lies between, and otherwise puts it in the window's place with has_more_above from the read", () => {
    const id = "conv-judge";
    useInboxStore.setState({ messages: { [id]: rows(0, 8) }, pagination: {} } as any);
    putNewestPage(id, read(rows(5, 10)), true);
    expect(useInboxStore.getState().messages[id].map((m: any) => m._id)).toEqual(rows(0, 10).map((m) => m._id));
    putNewestPage(id, read(rows(5, 10)), false);
    expect(useInboxStore.getState().messages[id].map((m: any) => m._id)).toEqual(rows(5, 10).map((m) => m._id));
    expect(useInboxStore.getState().pagination[id]?.hasMoreAbove).toBe(true);
  });
});
