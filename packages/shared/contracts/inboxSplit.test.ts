import { describe, expect, it } from "bun:test";
import { INBOX_SPLIT_HOT_MS, WIRE_MAP_PART_MAX, heldHashes, isHotRow, livenessMapOf, packLivenessResult, packWireMap, rebuildRows, rowHash, splitRows, stableStringify, unlessHeld, unpackWireMap, type SplitCache } from "./inboxSplit";

const NOW = 1_800_000_000_000;
const old = (id: string, extra: Record<string, unknown> = {}) => [id, { _id: id, updated_at: NOW - 3 * INBOX_SPLIT_HOT_MS, n: 1, ...extra }] as [string, any];
const recent = (id: string) => [id, { _id: id, updated_at: NOW - 1000 }] as [string, any];

describe("stableStringify", () => {
  it("preserves canonical bytes for nested values, escapes and sparse arrays", () => {
    expect(stableStringify({ z: undefined, b: [undefined, 12n, NaN, "a\n\""], a: {} }))
      .toBe('{"a":{},"b":[null,"12",null,"a\\n\\\""]}');
    const sparse = new Array(3);
    sparse[1] = undefined;
    expect(stableStringify(sparse)).toBe("[,null,]");
    expect(stableStringify([])).toBe("[]");
  });
  it("ignores key order and undefined fields, as the wire does", () => {
    expect(stableStringify({ b: 1, a: [{ y: 2, x: undefined, z: null }] })).toBe(stableStringify({ a: [{ z: null, y: 2 }], b: 1 }));
    expect(rowHash({ a: 1 })).not.toBe(rowHash({ a: 2 }));
  });
});

describe("isHotRow", () => {
  it("is hot for a recent stamp or a deadline ahead, cold otherwise; counts are not stamps", () => {
    expect(isHotRow({ updated_at: NOW - 1000 }, NOW)).toBe(true);
    expect(isHotRow({ updated_at: NOW - 3 * INBOX_SPLIT_HOT_MS, daemon_alive_until: NOW + 60_000 }, NOW)).toBe(true);
    expect(isHotRow({ updated_at: NOW - 3 * INBOX_SPLIT_HOT_MS, message_count: 4_000 }, NOW)).toBe(false);
  });
});

describe("splitRows / rebuildRows", () => {
  it("ships hot rows only and rebuilds the whole ordered set from a cache that holds the rest", () => {
    const rows = [old("a"), recent("b"), old("c")];
    const split = splitRows(rows, NOW);
    expect(split.ids).toEqual(["a", "b", "c"]);
    expect(split.hot.map(([id]) => id)).toEqual(["b"]);
    const cache: SplitCache<any> = new Map();
    expect(rebuildRows(split, cache)).toBeNull(); // nothing held yet
    for (const [id, row] of rows) cache.set(id, { row, hash: rowHash(row) });
    expect(rebuildRows(split, cache)).toEqual(rows);
  });

  it("ships a row the caller names hot although its own stamps look cold", () => {
    const split = splitRows([old("a"), old("b")], NOW, undefined, new Set(["b"]));
    expect(split.hot.map(([id]) => id)).toEqual(["b"]);
    const cache: SplitCache<any> = new Map();
    const [, a] = old("a");
    cache.set("a", { row: a, hash: rowHash(a) });
    expect(rebuildRows(split, cache)).toEqual([old("a"), old("b")]);
  });

  it("refuses a cache holding an older version of a cold row", () => {
    const cache: SplitCache<any> = new Map();
    for (const [id, row] of [old("a"), old("c")]) cache.set(id, { row, hash: rowHash(row) });
    expect(rebuildRows(splitRows([old("a", { n: 2 }), old("c")], NOW), cache)).toBeNull();
  });

  it("told what a cache holds, ships the cold rows that differ or are missing, and the cache rebuilds", () => {
    const cache: SplitCache<any> = new Map();
    for (const [id, row] of [old("a"), old("c"), old("gone")]) cache.set(id, { row });
    const rows = [old("a", { n: 2 }), recent("b"), old("c"), old("d")];
    const push = splitRows(rows, NOW);
    const have = heldHashes(push, new Set(push.hot.map(([id]) => id)), cache);
    expect(have.map((h) => h.split(":")[0])).toEqual(["a", "c"]);
    const answer = splitRows(rows, NOW, undefined, undefined, have);
    expect(answer.hot.map(([id]) => id)).toEqual(["a", "b", "d"]);
    expect(rebuildRows(answer, cache)).toEqual(rows);
    expect([...cache.keys()].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps a row that cooled off from its last hot push, and drops rows the result no longer lists", () => {
    const cache: SplitCache<any> = new Map();
    const a = old("a");
    cache.set("a", { row: a[1], hash: rowHash(a[1]) });
    const b = recent("b");
    expect(rebuildRows(splitRows([a, b], NOW), cache)).toEqual([a, b]);
    // b is unchanged but now outside the window: rebuilt from the cache.
    const later = NOW + 2 * INBOX_SPLIT_HOT_MS;
    expect(rebuildRows(splitRows([a, b], later), cache)).toEqual([a, b]);
    expect(rebuildRows(splitRows([b], later), cache)).toEqual([b]);
    expect(cache.has("a")).toBe(false);
  });
});

describe("packWireMap", () => {
  const big = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, { i }]));
  it("keeps every object at or under the part size and round-trips the map in order", () => {
    const map = big(2_501);
    const { head, more } = packWireMap(map);
    for (const part of [head, ...(more ?? [])]) expect(Object.keys(part).length).toBeLessThanOrEqual(WIRE_MAP_PART_MAX);
    expect(more).toHaveLength(2);
    const whole = unpackWireMap(head, more)!;
    expect(Object.keys(whole)).toEqual(Object.keys(map));
    expect(whole.c2500).toEqual({ i: 2500 });
  });
  it("sends a map that fits as it is", () => {
    const map = big(WIRE_MAP_PART_MAX);
    expect(packWireMap(map)).toEqual({ head: map });
    expect(packLivenessResult({ liveness: map, projection: 1 })).toEqual({ liveness: map, projection: 1 });
  });
  it("livenessMapOf reads packed, unpacked and bare payloads", () => {
    const packed = packLivenessResult({ liveness: big(1_025), projection: null });
    expect(Object.keys(packed.liveness)).toHaveLength(WIRE_MAP_PART_MAX);
    expect(Object.keys(livenessMapOf(packed)!)).toHaveLength(1_025);
    expect(livenessMapOf({ liveness: { a: 1 } })).toEqual({ a: 1 });
    expect(livenessMapOf({ a: 1 })).toEqual({ a: 1 });
    expect(livenessMapOf(null)).toBeNull();
  });
  it("unlessHeld sends an answer whole with its digest, and only the digest to whoever holds that one", () => {
    const answer = (title: string) => ({ sessions: [{ _id: "a", title }] });
    const whole = unlessHeld(answer("one"), undefined);
    expect(whole).toEqual({ ...answer("one"), digest: whole.digest });
    expect(unlessHeld(answer("one"), whole.digest)).toEqual({ same: true, digest: whole.digest });
    const next = unlessHeld(answer("two"), whole.digest);
    expect(next).toEqual({ ...answer("two"), digest: next.digest });
    expect(next.digest).not.toBe(whole.digest);
    // What moves by itself stays out of the digest when the content is named.
    const at = (epoch: number, held?: string) => unlessHeld({ ...answer("one"), epoch }, held, answer("one"));
    expect(at(2, at(1).digest)).toEqual({ same: true, digest: at(1).digest });
  });
});
