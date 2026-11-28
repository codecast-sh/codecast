// scratch: React render ms per run for one workload (not committed)
const w = process.argv[2] as any;
const runs = Number(process.argv[3] ?? 6);
const { setup, run, reset } = await import("./harness");
await setup(w);
const out: number[] = [];
const commitsMax: number[] = [];
for (let i = 0; i < runs; i++) {
  const r = await run();
  out.push(Number(r.detail.renderMs[0]));
  commitsMax.push(Math.max(0, ...r.detail.commitMs.map(Number)));
  await reset();
}
out.sort((a, b) => a - b);
console.log(w, "renderMs median", out[Math.floor(out.length / 2)].toFixed(1), "all", out.map((x) => x.toFixed(1)).join(","), "max single commit", Math.max(...commitsMax).toFixed(1));
process.exit(0);
