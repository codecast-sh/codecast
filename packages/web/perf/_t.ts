import { setup, run, reset } from "./harness";
const w = process.argv[2] as any;
await setup(w);
for (let i = 0; i < 6; i++) { const c0 = process.cpuUsage(); const t = performance.now(); const r = await run(); const c = process.cpuUsage(c0); console.log(w, (performance.now()-t).toFixed(0), "ms wall", ((c.user+c.system)/1000).toFixed(0), "ms cpu", JSON.stringify(r.counts)); await reset(); }
process.exit(0);
