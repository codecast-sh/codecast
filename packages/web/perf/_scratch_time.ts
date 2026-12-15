const wl = process.argv[2] as any;
const h = await import("./harness");
await h.setup(wl);
for (let i = 0; i < 5; i++) {
  const c0 = process.cpuUsage();
  const r = await h.run();
  const c = process.cpuUsage(c0);
  console.log(wl, "cpu ms", ((c.user + c.system) / 1000).toFixed(0), JSON.stringify(r.counts), "renderMs", r.detail.renderMs);
  await h.reset();
}
process.exit(0);
