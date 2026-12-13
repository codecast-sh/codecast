import { describe, expect, it } from "bun:test";
import { create } from "mutative";
import {
  BUCKET_COUNT,
  SHARD_COUNT,
  SHARD_KEYS,
  deleteRow,
  diffRows,
  emptySharded,
  flatRows,
  forEachLock,
  hasRow,
  isSharded,
  leavesOf,
  lockOf,
  lockRowId,
  makeLeafMemo,
  normalizeSharded,
  rowCount,
  rowIds,
  rowOf,
  rowsOf,
  setLock,
  SHARD_PENDING_KEY,
  setRow,
  shardPos,
  shardShapeSignature,
  shardedEditor,
  shardify,
  toLogicalPatches,
  withRow,
} from "./shards";
import { applySyncTable } from "./syncProtocol";
import { applySyncTableSharded } from "./shardedSync";
import { makeCollectionSig } from "./wakeSig";
import { deriveRegistryMaps } from "./registry";

const ids = (n: number, prefix = "doc|main|") => Array.from({ length: n }, (_, i) => `${prefix}r${i}`);
const rowsFor = (list: string[]) => Object.fromEntries(list.map((id) => [id, { _id: id, v: 1 }]));

describe("geometry", () => {
  it("places an id the same way every time, in a shard and bucket that exist", () => {
    expect(shardPos("a|b|c")).toEqual(shardPos("a|b|c"));
    const [s, b] = shardPos("x");
    expect(SHARD_KEYS).toContain(s);
    expect(Number.parseInt(b, 16)).toBeLessThan(BUCKET_COUNT);
    expect(SHARD_KEYS).toHaveLength(SHARD_COUNT);
  });

  it("spreads one doc's cells over every shard", () => {
    const seen = new Set(ids(20_000).map((id) => shardPos(id)[0]));
    expect(seen.size).toBe(SHARD_COUNT);
    // 20k ids into 4096 buckets leave about 4096·e^-4.9 ≈ 31 empty when the hash is uniform.
    const buckets = new Set(ids(20_000).map((id) => shardPos(id).join("")));
    expect(SHARD_COUNT * BUCKET_COUNT - buckets.size).toBeLessThan(60);
  });

  it("an empty container is still recognized; a flat map is not", () => {
    expect(isSharded(emptySharded())).toBe(true);
    expect(isSharded({})).toBe(false);
    expect(isSharded({ a: { _id: "a" } })).toBe(false);
    expect(isSharded([])).toBe(false);
    expect(isSharded(null)).toBe(false);
  });
});

describe("accessors on both shapes", () => {
  const flat = rowsFor(ids(500));
  const sharded = shardify(flat);
  for (const [name, coll] of [["flat", flat], ["sharded", sharded]] as const) {
    it(`${name}: reads every row and nothing else`, () => {
      expect(rowOf(coll, "doc|main|r7")).toEqual({ _id: "doc|main|r7", v: 1 });
      expect(rowOf(coll, "missing")).toBeUndefined();
      expect(rowOf(coll, "constructor")).toBeUndefined();
      expect(hasRow(coll, "doc|main|r499")).toBe(true);
      expect(hasRow(coll, "toString")).toBe(false);
      expect(rowCount(coll)).toBe(500);
      expect(new Set(rowIds(coll))).toEqual(new Set(ids(500)));
      expect(rowsOf(coll)).toHaveLength(500);
      expect(flatRows(coll)).toEqual(flat);
    });
  }

  it("a container keeps nothing but shards at its top", () => {
    expect(Object.keys(sharded).sort()).toEqual([...SHARD_KEYS].sort());
    let rows = 0;
    for (const leaf of leavesOf(sharded)) rows += Object.keys(leaf).length;
    expect(rows).toBe(500);
  });

  it("setRow and deleteRow on a draft touch one bucket", () => {
    const next = create({ c: sharded }, (d: any) => {
      setRow(d.c, "new", { _id: "new" });
      deleteRow(d.c, "doc|main|r1");
    });
    expect(rowOf(next.c, "new")).toEqual({ _id: "new" });
    expect(hasRow(next.c, "doc|main|r1")).toBe(false);
    const changedShards = SHARD_KEYS.filter((s) => (next.c as any)[s] !== (sharded as any)[s]);
    const expected = new Set([shardPos("new")[0], shardPos("doc|main|r1")[0]]);
    expect(new Set(changedShards)).toEqual(expected);
  });

  it("withRow copies one path and leaves the rest shared", () => {
    const next = withRow(sharded, "doc|main|r3", { _id: "doc|main|r3", v: 2 }) as any;
    const [s, b] = shardPos("doc|main|r3");
    expect(next).not.toBe(sharded);
    expect(next[s]).not.toBe((sharded as any)[s]);
    for (const other of SHARD_KEYS) if (other !== s) expect(next[other]).toBe((sharded as any)[other]);
    for (const ob in next[s]) if (ob !== b) expect(next[s][ob]).toBe((sharded as any)[s][ob]);
    expect(rowOf(sharded, "doc|main|r3")).toEqual({ _id: "doc|main|r3", v: 1 });
    expect((withRow(sharded, "doc|main|r3", undefined) as any)[s][b]["doc|main|r3"]).toBeUndefined();
    expect(withRow(flat, "z", { _id: "z" })).toEqual({ ...flat, z: { _id: "z" } });
  });

  it("an editor that writes nothing hands back the same container", () => {
    const ed = shardedEditor(sharded);
    ed.delete("missing");
    expect(ed.changed()).toBe(false);
    expect(ed.done()).toBe(sharded);
  });
});

describe("diffRows", () => {
  it("names exactly the rows whose refs moved, descending only into changed buckets", () => {
    const prev = shardify(rowsFor(ids(1000)));
    let next = withRow(prev, "doc|main|r5", { _id: "doc|main|r5", v: 2 });
    next = withRow(next, "doc|main|r6", undefined);
    next = withRow(next, "fresh", { _id: "fresh" });
    const seen: Array<[string, string]> = [];
    diffRows(prev, next, (id, b, a) => seen.push([id, a === undefined ? "remove" : b === undefined ? "add" : "replace"]));
    expect(seen.sort()).toEqual([["doc|main|r5", "replace"], ["doc|main|r6", "remove"], ["fresh", "add"]]);
  });

  it("diffs a flat side against a container by rows", () => {
    const flat = rowsFor(ids(10));
    const seen: string[] = [];
    diffRows(flat, shardify({ ...flat }), (id) => seen.push(id));
    expect(seen).toEqual([]);
    diffRows(undefined, shardify(flat), (id) => seen.push(id));
    expect(seen).toHaveLength(10);
  });
});

describe("normalizeSharded", () => {
  it("reshards a flat value and leaves a well formed container alone", () => {
    const c = normalizeSharded(rowsFor(ids(3)));
    expect(isSharded(c)).toBe(true);
    expect(rowCount(c)).toBe(3);
    expect(normalizeSharded(c)).toBe(c);
    expect(rowCount(normalizeSharded(undefined))).toBe(0);
  });

  it("moves a row written at the top level into its bucket", () => {
    const c = { ...shardify(rowsFor(ids(3))), stray: { _id: "stray" } } as any;
    const fixed = normalizeSharded(c);
    expect(fixed.stray).toBeUndefined();
    expect(rowOf(fixed, "stray")).toEqual({ _id: "stray" });
    expect(rowCount(fixed)).toBe(4);
  });
});

describe("toLogicalPatches", () => {
  const isLarge = (k: string) => k === "c";
  const base = { c: shardify(rowsFor(ids(50))), other: { a: 1 } };

  it("drops the shard and bucket from row and field paths", () => {
    const [next, patches] = create(base, (d: any) => {
      rowOf(d.c, "doc|main|r1").v = 9;
      deleteRow(d.c, "doc|main|r2");
      d.other.a = 2;
    }, { enablePatches: { pathAsArray: true } });
    const logical = toLogicalPatches(patches, base, next, isLarge);
    expect(logical).toEqual(expect.arrayContaining([
      { op: "replace", path: ["c", "doc|main|r1", "v"], value: 9 },
      { op: "remove", path: ["c", "doc|main|r2"] },
      { op: "replace", path: ["other", "a"], value: 2 },
    ]));
    expect(logical).toHaveLength(3);
  });

  it("expands a new bucket into row adds", () => {
    const empty = { c: emptySharded() };
    const [next, patches] = create(empty, (d: any) => {
      setRow(d.c, "x", { _id: "x" });
      setRow(d.c, "y", { _id: "y" });
    }, { enablePatches: { pathAsArray: true } });
    const logical = toLogicalPatches(patches, empty, next, isLarge);
    expect(logical.map((p) => [p.op, ...p.path]).sort()).toEqual([["add", "c", "x"], ["add", "c", "y"]]);
  });

  it("expands a whole-key write into the rows it changed, by identity", () => {
    const replaced = withRow(base.c, "doc|main|r3", { _id: "doc|main|r3", v: 3 });
    const [next, patches] = create(base, (d: any) => { d.c = replaced; }, { enablePatches: { pathAsArray: true } });
    const logical = toLogicalPatches(patches, base, next, isLarge);
    expect(logical).toEqual([{ op: "replace", path: ["c", "doc|main|r3"], value: { _id: "doc|main|r3", v: 3 } }]);
  });

  it("passes other keys through untouched", () => {
    const patches = [{ op: "replace" as const, path: ["other", "a"], value: 1 }];
    expect(toLogicalPatches(patches, base, base, isLarge)).toBe(patches);
  });
});

describe("locks of large keys", () => {
  it("names the row of every lock shape, ids with colons included", () => {
    expect(lockRowId("c:dm:a:b", { type: "exclude" })).toEqual({ store: "c", id: "dm:a:b" });
    expect(lockRowId("c:dm:a:b:title", { type: "field" })).toEqual({ store: "c", id: "dm:a:b" });
    expect(lockRowId("c:x", { type: "include" })).toEqual({ store: "c", id: "x" });
  });

  it("reads, iterates and writes locks in either home", () => {
    const state = create({ pending: { "flat:a:f": { type: "field", value: 1 } } } as any, (d: any) => {
      setLock(d, "c", "r1", "c:r1:title", { type: "field", value: "t" });
      setLock(d, "c", "r2", "c:r2", { type: "exclude" });
    });
    expect(lockOf(state, "c", "r1", "c:r1:title")).toEqual({ type: "field", value: "t" });
    expect(lockOf(state, "flat", "a", "flat:a:f")).toEqual({ type: "field", value: 1 });
    const seen: string[] = [];
    forEachLock(state, "c", (k) => seen.push(k));
    expect(seen.sort()).toEqual(["c:r1:title", "c:r2"]);
    const cleared = create(state, (d: any) => setLock(d, "c", "r2", "c:r2", undefined));
    expect(lockOf(cleared, "c", "r2", "c:r2")).toBeUndefined();
  });

  it("clears a lock of a flat store from the flat map, adding no shard home", () => {
    const state = { pending: { "flat:a:f": { type: "field", value: 1 } } } as any;
    const cleared = create(state, (d: any) => setLock(d, "flat", "a", "flat:a:f", undefined));
    expect(cleared.pending).toEqual({});
    expect(cleared[SHARD_PENDING_KEY]).toBeUndefined();
  });
});

describe("applySyncTableSharded is applySyncTable per bucket", () => {
  const T = "c";
  const prevFlat: Record<string, any> = {};
  for (const id of ids(300)) prevFlat[id] = { _id: id, v: 1, updated_at: 1 };
  const pendingFlat: Record<string, any> = {
    [`${T}:doc|main|r1:v`]: { type: "field", value: 7 },
    [`${T}:doc|main|r2`]: { type: "exclude", ts: 1 },
    [`${T}:local1`]: { type: "include", ts: 1 },
    [`${T}:doc|main|r3:v`]: { type: "field", value: 2 },
  };
  const prevWithLocal = { ...prevFlat, local1: { _id: "local1", v: 0 } };
  delete prevWithLocal["doc|main|r2"];

  const shardLocks = () => {
    const c = emptySharded<any>();
    for (const [k, e] of Object.entries(pendingFlat)) {
      const { id } = lockRowId(k, e);
      const [s, b] = shardPos(id);
      (c[s]![b] ??= {})[k] = e;
    }
    return c;
  };
  const flatLocks = (c: any) => {
    const out: Record<string, any> = {};
    for (const leaf of leavesOf(c)) Object.assign(out, leaf);
    return out;
  };
  const cases: Array<[string, any[], any]> = [
    ["delta", [{ _id: "doc|main|r1", v: 1, updated_at: 2 }, { _id: "doc|main|r2", v: 5 }, { _id: "doc|main|r3", v: 2, updated_at: 2 }, { _id: "brand", v: 1 }], { isDelta: true }],
    ["delta no-op", [{ _id: "doc|main|r9", v: 1, updated_at: 1 }], { isDelta: true }],
    ["snapshot", ids(200).map((id) => ({ _id: id, v: 1, updated_at: 1 })).concat([{ _id: "local1", v: 0, updated_at: 1 } as any]), undefined],
    ["prune", ids(100).map((id) => ({ _id: id, v: 3, updated_at: 3 })), { isDelta: true, pruneAbsentScope: (r: any) => r._id.startsWith("doc|main|r1") }],
  ];
  for (const [name, incoming, opts] of cases) {
    it(name, () => {
      const flat = applySyncTable(T, incoming, pendingFlat, prevWithLocal, opts);
      const sharded = applySyncTableSharded(T, incoming, shardLocks(), shardify({ ...prevWithLocal }), opts);
      expect(flatRows(sharded.table)).toEqual(flat.table);
      const strip = (m: Record<string, any>) => Object.fromEntries(Object.entries(m).map(([k, e]) => [k, { ...e, ts: e.pruned ? 0 : e.ts }]));
      expect(strip(flatLocks(sharded.pending))).toEqual(strip(flat.pending));
    });
  }

  it("a push that changes nothing hands back the same container and locks", () => {
    const prev = shardify({ ...prevFlat });
    const locks = emptySharded<any>();
    const r = applySyncTableSharded(T, [{ ...prevFlat["doc|main|r4"] }], locks, prev, { isDelta: true });
    expect(r.table).toBe(prev);
    expect(r.pending).toBe(locks);
  });
});

describe("makeCollectionSig on a container", () => {
  it("gives the flat digest and rehashes only touched buckets", () => {
    const flat = rowsFor(ids(2000));
    let projected = 0;
    const sig = makeCollectionSig<any>((row) => { projected++; return String(row.v); });
    const sharded = shardify(flat);
    const flatSig = makeCollectionSig<any>((row) => String(row.v))(flat);
    expect(sig(sharded)).toBe(flatSig);
    projected = 0;
    const next = withRow(sharded, "doc|main|r10", { _id: "doc|main|r10", v: 2 });
    sig(next);
    expect(projected).toBe(1);
    expect(sig(next)).not.toBe(flatSig);
  });
});

describe("makeLeafMemo", () => {
  it("re-derives only the buckets a write touched", () => {
    let calls = 0;
    const byDoc = makeLeafMemo((leaf: Record<string, any>) => { calls++; return Object.keys(leaf).length; });
    const c = shardify(rowsFor(ids(3000)));
    expect(byDoc(c).reduce((a, b) => a + b, 0)).toBe(3000);
    const before = calls;
    byDoc(withRow(c, "doc|main|r1", { _id: "doc|main|r1", v: 4 }));
    expect(calls - before).toBe(1);
  });
});

describe("registry", () => {
  it("names large keys and refuses one that is not a collection", () => {
    const maps = deriveRegistryMaps({ c: { large: true, persistence: { kind: "collection", key: "c" } }, d: {} });
    expect(maps.largeKeys).toEqual(["c"]);
    expect(maps.isLarge("c")).toBe(true);
    expect(maps.isLarge("d")).toBe(false);
    expect(() => deriveRegistryMaps({ c: { large: true, sync: { kind: "list" } } })).toThrow();
    expect(() => deriveRegistryMaps({ c: { large: true, persistence: { kind: "meta", key: "c" } } })).toThrow();
    expect(() => deriveRegistryMaps({ c: { large: true, dispatchFieldTable: "t" } })).toThrow();
    expect(() => deriveRegistryMaps({ c: { large: true, dispatchTable: { table: "t", kind: "singleton" } } })).toThrow();
  });

  it("signs a shape only when something is large", () => {
    expect(shardShapeSignature([])).toBe("");
    expect(shardShapeSignature(["b", "a"])).toBe(`s1:${SHARD_COUNT}x${BUCKET_COUNT}:a,b`);
  });
});

describe("hydration merge", () => {
  it("unions a flat or sharded cache under live rows, per bucket", async () => {
    const { unionSharded, hydrateMergeValue } = await import("./persistence");
    const cache = { a: { _id: "a", v: "disk" }, b: { _id: "b", v: "disk" } };
    const live = shardify({ b: { _id: "b", v: "live" }, c: { _id: "c", v: "live" } });
    for (const disk of [cache, shardify({ ...cache })]) {
      const merged = unionSharded(disk as any, live);
      expect(flatRows(merged)).toEqual({ a: cache.a, b: { _id: "b", v: "live" }, c: { _id: "c", v: "live" } });
    }
    const viaHydrate = hydrateMergeValue("k", cache, live, () => "shape");
    expect(flatRows(viaHydrate.value as any)).toEqual({ a: cache.a, b: { _id: "b", v: "live" }, c: { _id: "c", v: "live" } });
    expect(hydrateMergeValue("k", cache, emptySharded(), () => "fill").apply).toBe(true);
    expect(hydrateMergeValue("k", cache, live, () => "fill").apply).toBe(false);
  });
});

describe("review round 1 regressions", () => {
  it("a flat collection holding a row with id §00 is not a container", async () => {
    const { snapshotEntries } = await import("./replication");
    const items = { "§00": { _id: "§00", title: "sentinel" }, a: { _id: "a", title: "normal" } };
    expect(isSharded(items)).toBe(false);
    expect(snapshotEntries({ items }, ["items"])).toEqual({ items });
    expect(flatRows(items)).toEqual(items);
    expect(rowOf(items, "§00")).toEqual(items["§00"]);
    const c = shardify(items);
    expect(isSharded(c)).toBe(true);
    expect(rowOf(c, "§00")).toEqual(items["§00"]);
    expect(JSON.stringify(emptySharded()).includes("@platform")).toBe(false);
  });

  it("the marker survives spreads and mutative copies", () => {
    const c = shardify({ a: { _id: "a" } });
    expect(isSharded({ ...c })).toBe(true);
    const next = create({ c }, (d: any) => { setRow(d.c, "b", { _id: "b" }); });
    expect(isSharded(next.c)).toBe(true);
    expect(isSharded(withRow(c, "x", { _id: "x" }))).toBe(true);
  });

  it("a top-level write over an existing row reads as the flat replace", () => {
    const flatPrev = { items: { r1: { _id: "r1", title: "old" } } };
    const [, flatPatches] = create(flatPrev, (d: any) => { d.items.r1 = { _id: "r1", title: "new" }; }, { enablePatches: { pathAsArray: true } });
    const prev = { items: shardify(flatPrev.items) };
    let [next, physical] = create(prev, (d: any) => { d.items.r1 = { _id: "r1", title: "new" }; }, { enablePatches: { pathAsArray: true } }) as any;
    next = { ...next, items: normalizeSharded(next.items) };
    expect(rowOf(next.items, "r1")).toEqual({ _id: "r1", title: "new" });
    expect(toLogicalPatches(physical, prev, next, (k) => k === "items")).toEqual(flatPatches);
  });
});

describe("tester F12: a stray top-level row is that id's latest write", () => {
  const { create } = require("mutative");
  // An unmigrated writer puts draft[key][id] = row at the container's top
  // level; an accessor write of the same id later in the draft (an undo's
  // restamp) was then overwritten when normalization moved the stray in.
  it("an accessor write after a raw write wins, and a raw write after it still does", () => {
    const id = "row-1";
    const next: any = create({ items: emptySharded() }, (d: any) => {
      d.items[id] = { _id: id, v: "raw", updated_at: 1 };
      expect(rowOf(d.items, id)?.v).toBe("raw");
      expect(hasRow(d.items, id)).toBe(true);
      setRow(d.items, id, { _id: id, v: "restamped", updated_at: 2 });
    });
    const out = normalizeSharded(next.items);
    expect(rowOf(out, id)).toEqual({ _id: id, v: "restamped", updated_at: 2 });
    const later: any = create({ items: emptySharded() }, (d: any) => {
      setRow(d.items, id, { _id: id, v: "accessor" });
      d.items[id] = { _id: id, v: "raw-last" };
    });
    expect(rowOf(normalizeSharded(later.items), id)?.v).toBe("raw-last");
    const gone: any = create({ items: emptySharded() }, (d: any) => {
      d.items[id] = { _id: id, v: "raw" };
      deleteRow(d.items, id);
    });
    expect(hasRow(normalizeSharded(gone.items), id)).toBe(false);
  });
});
