// Counts the documents a read hands back: wrap `ctx.db`, run the read, look at `reads.count`. Every `get` that finds a row and every
// row a `collect`, `take`, `first`, `unique` or an async iteration returns is one. A testkit (two dots), so the Convex bundler does not
// deploy it.
export function countingDb(db: any) {
  const reads = { count: 0, byTable: {} as Record<string, number> };
  const add = (table: string, n: number) => { reads.count += n; reads.byTable[table] = (reads.byTable[table] ?? 0) + n; };
  const wrapQuery = (q: any, table: string): any => new Proxy(q, {
    get(target, key) {
      const v = target[key];
      if (key === Symbol.asyncIterator) return () => { const it = target[Symbol.asyncIterator](); return { next: async () => { const r = await it.next(); if (!r.done) add(table, 1); return r; } }; };
      if (typeof v !== "function") return v;
      return (...args: any[]) => {
        const r = v.apply(target, args);
        if (key === "collect" || key === "take") return r.then((rows: any[]) => { add(table, rows.length); return rows; });
        if (key === "first" || key === "unique") return r.then((row: any) => { if (row) add(table, 1); return row; });
        return r && typeof r === "object" && typeof r.then !== "function" ? wrapQuery(r, table) : r;
      };
    },
  });
  const wrapped = new Proxy(db, {
    get(target, key) {
      const v = target[key];
      if (key === "get") return async (...args: any[]) => { const row = await v.apply(target, args); if (row) add(String(args[0]).replace(/^\d+/, "") || "doc", 1); return row; };
      if (key === "query") return (table: string) => wrapQuery(v.call(target, table), table);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db: wrapped, reads };
}
