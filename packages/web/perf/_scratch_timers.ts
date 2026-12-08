const stats = new Map<string, { n: number; total: number; max: number }>();
const site = () => (new Error().stack ?? "").split("\n").slice(2).find((l) => l.includes("/packages/web/") && !l.includes("/perf/") && !l.includes("node_modules")) ?? "?";
let on = false;
const wrap = (owner: any) => {
  const real = owner.setTimeout;
  owner.setTimeout = function (fn: any, ms?: number, ...rest: any[]) {
    if (typeof fn !== "function") return real.call(this, fn, ms, ...rest);
    const where = site().trim().replace(/^at /, "").replace(/.*packages\/web\//, "") + ` @${ms ?? 0}ms`;
    return real.call(this, function (this: any, ...a: any[]) {
      const t = performance.now();
      try { return fn.apply(this, a); } finally {
        const d = performance.now() - t;
        if (on) { const s = stats.get(where) ?? { n: 0, total: 0, max: 0 }; s.n++; s.total += d; s.max = Math.max(s.max, d); stats.set(where, s); }
      }
    }, ms, ...rest);
  };
};
wrap(globalThis);
const { setup, run } = await import("./harness");
const wl = (process.argv[2] ?? "append") as any;
await setup(wl);
on = true;
for (let i = 0; i < 4; i++) { await run(); await new Promise((r) => setTimeout(r, 1500)); }
on = false;
for (const [k, v] of [...stats].sort((a, b) => b[1].max - a[1].max).slice(0, 15)) console.log(v.max.toFixed(1).padStart(7), "max", v.total.toFixed(1).padStart(8), "tot", String(v.n).padStart(4), k);
process.exit(0);
