// The fixed-window limiter (ipRateLimit.ts): a key that every caller of a route
// shares is spread across rows, so concurrent bumps stop conflicting, and its
// limit stays the same.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { bump, bumpWindow, takeFromWindow } from "./ipRateLimit";
import { rateLimitShardKey } from "./rateLimit";
import { admitIngestKey, INGEST_RATE } from "./ingestHttp";
import { SHARED_KEY_SHARDS } from "./lib/httpRateLimit";

// One ip_rate_limits table, recording what each transaction read and wrote by
// key. Convex validates a mutation's index reads against every write committed
// while it ran, so two bumps running at once conflict when either writes a key
// the other read.
function limiterTable() {
  const rows: any[] = [];
  let reads = new Set<string>();
  let writes = new Set<string>();
  const db = {
    query: () => ({
      withIndex: (_index: string, range: (q: any) => any) => {
        let key = "";
        range({ eq: (_field: string, value: string) => ((key = value), null) });
        return {
          first: async () => {
            reads.add(key);
            return rows.find((r) => r.key === key) ?? null;
          },
        };
      },
    }),
    insert: async (_table: string, row: any) => {
      writes.add(row.key);
      rows.push({ _id: `r${rows.length}`, ...row });
    },
    patch: async (id: string, fields: any) => {
      const row = rows.find((r) => r._id === id);
      writes.add(row.key);
      Object.assign(row, fields);
    },
  };
  /** Runs one transaction and returns the keys it read and wrote. */
  const run = async <T>(fn: () => Promise<T>) => {
    reads = new Set();
    writes = new Set();
    const result = await fn();
    return { result, reads, writes };
  };
  return { db, rows, run };
}

type Trace = { reads: Set<string>; writes: Set<string> };
const conflicts = (a: Trace, b: Trace) =>
  [...a.writes].some((k) => b.reads.has(k)) || [...b.writes].some((k) => a.reads.has(k));
const conflictingPairs = (traces: Trace[]) => {
  let n = 0;
  for (let i = 0; i < traces.length; i++) for (let j = i + 1; j < traces.length; j++) if (conflicts(traces[i], traces[j])) n++;
  return n;
};

/** Makes Math.random pick the given shards, in turn, out of `of`. */
function pickShards(picks: number[], of: number) {
  let i = 0;
  return spyOn(Math, "random").mockImplementation(() => (picks[i++ % picks.length] + 0.5) / of);
}

afterEach(() => {
  (Math.random as any).mockRestore?.();
  (Date.now as any).mockRestore?.();
});

describe("a key every caller shares", () => {
  const key = "ingest:source1";

  test("concurrent bumps from different callers touch different documents once sharded", async () => {
    const t = limiterTable();
    pickShards([0, 1, 2, 3, 4, 5, 6, 7], SHARED_KEY_SHARDS);
    const sharded: Trace[] = [];
    for (let i = 0; i < SHARED_KEY_SHARDS; i++) {
      const tx = await t.run(() => bumpWindow(t.db, key, INGEST_RATE.max, INGEST_RATE.window_ms, SHARED_KEY_SHARDS));
      expect(tx.result.ok).toBe(true);
      expect(tx.reads.size).toBe(1);
      expect(tx.writes.size).toBe(1);
      sharded.push(tx);
    }
    expect(new Set(sharded.flatMap((tx) => [...tx.writes])).size).toBe(SHARED_KEY_SHARDS);
    expect(conflictingPairs(sharded)).toBe(0);

    // The same bumps on one row: every pair conflicts, which is what piled the
    // retries onto one document after the stall.
    const single = limiterTable();
    const unsharded: Trace[] = [];
    for (let i = 0; i < SHARED_KEY_SHARDS; i++) {
      unsharded.push(await single.run(() => bumpWindow(single.db, key, INGEST_RATE.max, INGEST_RATE.window_ms)));
    }
    expect(single.rows).toHaveLength(1);
    expect(conflictingPairs(unsharded)).toBe((SHARED_KEY_SHARDS * (SHARED_KEY_SHARDS - 1)) / 2);
  });

  test("random shard picks leave most pairs of concurrent bumps free of each other", async () => {
    const t = limiterTable();
    const traces: Trace[] = [];
    for (let i = 0; i < 40; i++) traces.push(await t.run(() => bumpWindow(t.db, key, 1000, 60_000, SHARED_KEY_SHARDS)));
    const pairs = (40 * 39) / 2;
    // About 1 in 8 pairs land on the same row; one row would make it all of them.
    expect(conflictingPairs(traces)).toBeLessThan(pairs / 3);
  });

  test("still grants exactly max per window, then refuses until a row's window passes", async () => {
    let now = 1_000_000;
    spyOn(Date, "now").mockImplementation(() => now);
    const t = limiterTable();
    let granted = 0;
    let refusal: { ok: boolean; retry_after_ms?: number } | null = null;
    for (let i = 0; i < 200; i++) {
      const res = await bumpWindow(t.db, key, INGEST_RATE.max, INGEST_RATE.window_ms, SHARED_KEY_SHARDS);
      if (res.ok) granted++;
      else refusal ??= res;
      now += 10;
    }
    expect(granted).toBe(INGEST_RATE.max);
    expect(refusal).toMatchObject({ ok: false });
    expect(refusal!.retry_after_ms).toBeGreaterThan(0);
    expect(refusal!.retry_after_ms).toBeLessThanOrEqual(INGEST_RATE.window_ms);
    expect(t.rows.reduce((sum, r) => sum + r.count, 0)).toBe(INGEST_RATE.max);

    now += INGEST_RATE.window_ms;
    expect((await bumpWindow(t.db, key, INGEST_RATE.max, INGEST_RATE.window_ms, SHARED_KEY_SHARDS)).ok).toBe(true);
  });

  test("a spent row borrows the others' room, so uneven picks refuse no earlier", async () => {
    const t = limiterTable();
    pickShards([0], SHARED_KEY_SHARDS);
    const results = [];
    for (let i = 0; i < 11; i++) results.push((await bumpWindow(t.db, key, 10, 60_000, SHARED_KEY_SHARDS)).ok);
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(results[10]).toBe(false);
  });

  test("a batch take spans rows and grants what the key has left", async () => {
    const t = limiterTable();
    pickShards([3], 4);
    expect(await takeFromWindow(t.db, key, 10, 60_000, 7, 4)).toEqual({ granted: 7 });
    const rest = await takeFromWindow(t.db, key, 10, 60_000, 7, 4);
    expect(rest.granted).toBe(3);
    expect(rest.retry_after_ms).toBeGreaterThan(0);
  });

  test("shard 0 is the key's own row, so an unsharded key reads as one row", async () => {
    expect(rateLimitShardKey(key, 0)).toBe(key);
    expect(rateLimitShardKey(key, 3)).toBe(`${key}#3`);
    const t = limiterTable();
    await bumpWindow(t.db, key, 5, 60_000);
    expect(t.rows.map((r) => r.key)).toEqual([key]);
  });
});

describe("the ingest door", () => {
  test("bumps its per-source key sharded", async () => {
    const calls: any[] = [];
    const ctx = {
      runQuery: async () => ({ _id: "s1", status: "active", allowed_origins: null }),
      runMutation: async (_fn: any, args: any) => (calls.push(args), { ok: true }),
    };
    const req = new Request("https://x/cli/ingest/k", { method: "POST" });
    await admitIngestKey(ctx, req, "cc_ing_" + "a".repeat(32), { prefix: "ingest", max: INGEST_RATE.max, window_ms: INGEST_RATE.window_ms });
    expect(calls).toEqual([{ key: "ingest:s1", max: INGEST_RATE.max, window_ms: INGEST_RATE.window_ms, shards: SHARED_KEY_SHARDS }]);
  });

  test("the bump mutation passes shards through", async () => {
    const t = limiterTable();
    pickShards([5], SHARED_KEY_SHARDS);
    const handler = (bump as any)._handler;
    await handler({ db: t.db }, { key: "ingest:s1", max: 120, window_ms: 60_000, shards: SHARED_KEY_SHARDS });
    expect(t.rows.map((r) => r.key)).toEqual(["ingest:s1#5"]);
  });
});
