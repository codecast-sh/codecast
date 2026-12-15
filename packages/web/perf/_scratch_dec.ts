// SCRATCH: bun perf/_scratch_dec.ts <mode> [runs]   e.g. same:all, unrelated:team, load
const mode = process.argv[2] ?? "same:all";
const runs = Number(process.argv[3] ?? 5);
const h = await import("./_scratch_harness");
const t0 = performance.now();
await h.setup(`decision:${mode}` as any);
console.error("setup ms", (performance.now() - t0).toFixed(0));
for (let i = 0; i < runs; i++) {
  const c0 = process.cpuUsage();
  const r = await h.run();
  const c = process.cpuUsage(c0);
  const { commits, storeWrites, domMutations, layoutReads, convexSubscribes } = r.counts as any;
  console.log(`${mode} run${i} cpu=${((c.user + c.system) / 1000).toFixed(0)}ms renderMs=${r.detail.renderMs} commits=${commits} storeWrites=${storeWrites} dom=${domMutations} layout=${layoutReads} subs=${convexSubscribes}`);
  if (i === runs - 1 || process.env.ALL) {
    console.log("  subscribeRun:", r.detail.subscribe.join(","), "layoutReads:", r.detail.layoutReads.slice(0,5).join(" | "));
    console.log("  storeKeys:", r.detail.storeKeys.join(","));
    console.log("  rendered:", r.detail.rendered.slice(0, Number(process.env.TOP ?? 15)).join(", "));
    console.log("  mounted:", r.detail.mounted.slice(0, 8).join(", "));
    if (mode === "load") console.log("  subscribe:", r.detail.subscribe.join(","));
  }
  await h.reset();
}
process.exit(0);
