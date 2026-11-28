// Temporary probe (scratch, not committed): bun perf/probe.ts <workload> [runs]
const { setup, run, reset } = await import("./harness");
const w = process.argv[2] as any; const runs = Number(process.argv[3] ?? 3);
const t0 = performance.now();
await setup(w);
console.log(`setup ${(performance.now() - t0).toFixed(0)}ms`);
for (let i = 0; i < runs; i++) {
  const before = process.cpuUsage();
  const r = await run();
  const u = process.cpuUsage(before);
  console.log(JSON.stringify({ cpu: ((u.user + u.system) / 1000).toFixed(1), ...r.counts, renderMs: r.detail.renderMs[0], commitMs: r.detail.commitMs.join(","), storeKeys: r.detail.storeKeys, subscribe: r.detail.subscribe, rendered: process.env.ALL ? r.detail.rendered.filter((x) => !/^(Primitive|Popper|Presence|Popover|Menu|Dropdown|Tooltip|Slot|Portal|Dismissable|Focus|Collection|Roving|Provider|Context)/.test(x)) : r.detail.rendered.slice(0, 25) }));
  await reset();
}
process.exit(0);
