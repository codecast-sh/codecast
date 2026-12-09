import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware, sync } from "./middleware";
import { createSyncEngine } from "./syncEngine";
import { SHARD_KEYS, SHARD_PENDING_KEY, diffRows, isSharded, leavesOf, rowOf, shardify } from "./shards";
import { diffCollection } from "./idbCollectionDiff";
import { makeCollectionSig } from "./wakeSig";
import type { PlatformConfig } from "./types";

// A write to a large key costs what it touches, not what the collection
// holds: codecast's sheets keep ~87k cells in one collection and write them
// 400 at a time.

const N = 87_000;
const BATCH = 400;
const cellId = (i: number) => `jx7doc${i % 5}|main|r${Math.floor(i / 26)}c${i % 26}`;

function makeStore(large: boolean, n: number) {
  const config: PlatformConfig = {
    dbName: "cost",
    dbVersion: 1,
    registry: {
      cells: {
        persistence: { kind: "collection", key: "cells" },
        localFirst: true,
        dispatchTable: { table: "cells", kind: "collection" },
        ...(large ? { large: true } : {}),
      },
      pending: { persistence: { kind: "meta", key: "pending" } },
    },
    syncRegistry: { cells: { isDelta: true } },
  };
  const engine = createSyncEngine(config);
  const seed: Record<string, any> = {};
  for (let i = 0; i < n; i++) seed[cellId(i)] = { _id: cellId(i), v: 0, doc_id: `jx7doc${i % 5}` };
  // An unrelated flat lock, so a spread of the flat map would show.
  const pending: Record<string, any> = {};
  for (let i = 0; i < 2000; i++) pending[`other:${i}:f`] = { type: "field", value: i };
  let state: any;
  const set = (next: any) => { state = next; };
  const get = () => state;
  const wrapped = mutativeMiddleware(
    () => ({
      cells: large ? shardify(seed) : seed,
      pending,
      write: action(function (this: any, ids: string[], v: number) {
        for (const id of ids) rowOf(this.cells, id).v = v;
      }),
      push: sync(function (this: any, rows: any[]) {
        engine.syncTable(this, "cells", rows);
      }),
    }),
    config,
    { retryDelays: [], lockManager: null },
  )(set, get, { setState: () => {} });
  state = wrapped;
  // The synchronous half of write-through, as createIdbCache runs it: a flat
  // key diffs every row against its shadow, a large key diffs buckets.
  let persisted = 0;
  let flatShadow: Map<string, any> | undefined;
  let shardShadow: any = state.cells;
  wrapped._setIDBWrite((patches: any[], s: any) => {
    persisted += patches.length;
    if (isSharded(s.cells)) {
      diffRows(shardShadow, s.cells, () => {});
      shardShadow = s.cells;
    } else {
      flatShadow = diffCollection(flatShadow, s.cells).next;
    }
  });
  wrapped._setDispatch(async () => ({}));
  return { get state() { return state; }, wrapped, persisted: () => persisted };
}

const batchIds = (round: number) => Array.from({ length: BATCH }, (_, i) => cellId((i * 211 + round * 7919) % N));

function median(times: number[]) {
  const s = [...times].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function time(fn: (round: number) => void, rounds = 9) {
  const out: number[] = [];
  for (let r = 0; r < rounds; r++) {
    const t = performance.now();
    fn(r);
    out.push(performance.now() - t);
  }
  return median(out);
}

describe("a 400-row write to an 87k-row large key", () => {
  it("copies only the buckets it touches and never the flat lock map", () => {
    const s = makeStore(true, N);
    const before = s.state;
    s.wrapped.write(batchIds(0), 1);
    const after = s.state;
    const changedLeaves = new Set<string>();
    for (const sk of SHARD_KEYS) {
      for (const b in after.cells[sk]) if (after.cells[sk][b] !== before.cells[sk][b]) changedLeaves.add(sk + b);
    }
    // ~400 random ids into 4096 buckets: at most one bucket per row.
    expect(changedLeaves.size).toBeLessThanOrEqual(BATCH);
    let untouchedRows = 0;
    for (const leaf of leavesOf(after.cells)) for (const id in leaf) if (leaf[id] === rowOf(before.cells, id)) untouchedRows++;
    expect(untouchedRows).toBe(N - BATCH);
    expect(after.pending).toBe(before.pending);
    let locks = 0;
    for (const leaf of leavesOf(after[SHARD_PENDING_KEY].cells)) locks += Object.keys(leaf).length;
    expect(locks).toBe(BATCH);
    // Persistence is handed the rows it wrote and the locks it planted.
    expect(s.persisted()).toBe(BATCH * 2);
  });

  it("costs the same on 87k rows as on 8.7k, and less than flat", () => {
    const big = makeStore(true, N);
    const small = makeStore(true, N / 10);
    const flat = makeStore(false, N);
    const bigMs = time((r) => big.wrapped.write(batchIds(r), r + 1));
    const smallMs = time((r) => small.wrapped.write(batchIds(r).map((id, i) => cellId(i % (N / 10))), r + 1));
    const flatMs = time((r) => flat.wrapped.write(batchIds(r), r + 1));
    console.log(`write ${BATCH}: sharded 87k ${bigMs.toFixed(2)} ms, sharded 8.7k ${smallMs.toFixed(2)} ms, flat 87k ${flatMs.toFixed(2)} ms`);
    // Buckets are ten times fuller at 87k, so each touched one copies more;
    // what must not appear is a term in the whole collection.
    expect(bigMs).toBeLessThan(Math.max(smallMs * 3, 4));
    expect(bigMs * 2).toBeLessThan(flatMs);
  });

  it("a 400-row delta push costs what it carries", () => {
    const big = makeStore(true, N);
    const flat = makeStore(false, N);
    const rows = (r: number) => batchIds(r).map((id) => ({ _id: id, v: r + 100, doc_id: "x" }));
    const before = big.state.cells;
    big.wrapped.push(rows(0));
    let changed = 0;
    diffRows(before, big.state.cells, () => changed++);
    expect(changed).toBe(BATCH);
    const bigMs = time((r) => big.wrapped.push(rows(r + 1)));
    const flatMs = time((r) => flat.wrapped.push(rows(r + 1)));
    console.log(`push ${BATCH}: sharded 87k ${bigMs.toFixed(2)} ms, flat 87k ${flatMs.toFixed(2)} ms`);
    expect(bigMs * 2).toBeLessThan(flatMs);
  });

  it("a wake signature after the write rehashes only touched buckets", () => {
    const s = makeStore(true, N);
    let projected = 0;
    const sig = makeCollectionSig<any>((row) => { projected++; return String(row.v); });
    sig(s.state.cells);
    projected = 0;
    s.wrapped.write(batchIds(1), 5);
    sig(s.state.cells);
    expect(projected).toBeLessThan(BATCH * 40);
    expect(projected).toBeLessThan(N / 10);
  });
});

describe("tester P1: a delta push into a large key with thousands of locks", () => {
  // A push that changed a lock assigned it through draft.shardPending, which
  // made a child draft, and a finalize with a child draft walks every value
  // assigned into the draft: the whole 87k-row table and every lock (~50 ms
  // for 10 rows). It also scanned every lock for excludes on each push.
  it("costs about what a push without locks costs", () => {
    const { createLocalFirstStore, rowOf: rowOfE } = require("./index");
    const id = (n: number) => n.toString(36).padStart(32, "0");
    const config: PlatformConfig = {
      dbName: "p1", dbVersion: 1,
      registry: { tasks: { localFirst: true, large: true, dispatchTable: { table: "tasks", kind: "collection" } } },
      syncRegistry: { tasks: { kind: "collection", isDelta: true } },
    };
    let b: any;
    b = createLocalFirstStore(config, () => ({
      tasks: {}, pending: {},
      feed: sync(function (this: any, rs: any[]) { b.syncEngine.syncTable(this, "tasks", rs, { isDelta: true }); }),
      editMany: action(function (this: any, ids: string[], v: number) { for (const i of ids) { const r = rowOfE(this.tasks, i); if (r) r.n = v; } }),
    }), { lockManager: null, retryDelays: [] });
    const s = () => b.useStore.getState();
    const ids = Array.from({ length: N }, (_, i) => id(i + 1));
    for (let i = 0; i < N; i += 5000) s().feed(ids.slice(i, i + 5000).map((x, j) => ({ _id: x, n: 0, title: `t${i + j}`, updated_at: 1 })));
    const push = (round: number) => {
      const t: number[] = [];
      for (let i = 0; i < 40; i++) {
        const a = performance.now();
        s().feed(Array.from({ length: 10 }, (_, j) => ({ _id: ids[(i * 10 + j * 15485863) % N], n: 0, title: "x", updated_at: round + i })));
        t.push(performance.now() - a);
      }
      return t.sort((x, y) => x - y)[20]!;
    };
    const clean = push(100);
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (let i = 0; i < 20; i++) s().editMany(Array.from({ length: 400 }, (_, j) => ids[(i * 400 + j * 104729) % N]), i + 1000);
    } finally {
      console.warn = warn;
    }
    let locks = 0;
    for (const leaf of leavesOf(s()[SHARD_PENDING_KEY].tasks)) locks += Object.keys(leaf).length;
    expect(locks).toBeGreaterThan(7000);
    const locked = push(1000);
    expect(locked).toBeLessThan(Math.max(5, clean * 10));
  }, 120_000);
});
