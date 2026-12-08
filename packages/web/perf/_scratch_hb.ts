import { setup, run } from "./harness";
const wl = (process.argv[2] ?? "inbox-heartbeat") as any;
await setup(wl);
for (let i = 0; i < 6; i++) {
  const t = performance.now();
  const r = await run();
  console.log(wl, i, (performance.now() - t).toFixed(1), "ms", JSON.stringify(r.counts));
}
process.exit(0);
