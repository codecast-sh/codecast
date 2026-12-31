import { expect, test } from "bun:test";
import { activeTickIndex, resolveStickyPrompt, sampleTicks, shownCurrentId } from "../messageNavigator";

test("scrolling reuses the navigator's message positions", () => {
  let reads = 0;
  const rows = Array.from({ length: 200 }, (_, i) => ({ get _id() { reads++; return String(i); } }));
  for (let i = 0; i < 100; i++) expect(activeTickIndex(rows, "199", i / 100)).toBe(199);
  expect(reads).toBe(200);
  expect(activeTickIndex([{ _id: "same" }, { _id: "same" }], "same", 1)).toBe(0);
  expect(activeTickIndex([...rows].reverse(), "199", 0)).toBe(0);
});

test("moving the active tick reuses author-balanced sample positions", () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i }));
  let reads = 0;
  const author = (row: { id: number }) => { reads++; return String(row.id % 3); };
  const first = sampleTicks(rows, 20, 0, author).map(t => t.row.id);
  for (let i = 1; i < 100; i++) expect(sampleTicks(rows, 20, i, author).map(t => t.row.id)).toEqual(first);
  expect(reads).toBe(200);
  expect(sampleTicks(rows, 10, 100, author)).toHaveLength(10);
});

test("finding an early sticky prompt does not scan the rest of a long transcript", () => {
  let reads = 0;
  const indices = new Proxy(Array.from({ length: 1024 }, (_, i) => i * 3), { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  expect(resolveStickyPrompt(indices, 1, new Set([0]))).toEqual({ index: 0, hidden: true });
  expect(reads).toBeLessThan(20);
  expect(resolveStickyPrompt(indices, 3070, new Set())).toEqual({ index: 3069, hidden: false });
  expect(resolveStickyPrompt(indices, -1, new Set())).toBeNull();
});

test("filtered-list highlighting reuses row membership while scrolling", () => {
  let reads = 0;
  const rows = Array.from({ length: 200 }, (_, i) => ({ get _id() { reads++; return String(i); } }));
  const shown = rows.filter((_, i) => i % 2 === 0);
  expect(shownCurrentId(rows, shown, "199")).toBe("198");
  reads = 0;
  for (let i = 0; i < 20; i++) expect(shownCurrentId(rows, shown, "199")).toBe("198");
  expect(reads).toBeLessThan(100);
  expect(shownCurrentId(rows, [rows[199]], "199")).toBe("199");
});
