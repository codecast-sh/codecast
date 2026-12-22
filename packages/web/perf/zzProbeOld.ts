import { useInboxStore } from "../store/inboxStore";
useInboxStore.subscribe((s: any, p: any) => console.log("write", performance.now() | 0, Object.keys(s).filter((x) => s[x] !== p[x]).join(",") || "(same refs)"));
const { setup, run, reset } = await import("./zzHarnessOld");
await setup("append"); console.log("SETUP", performance.now() | 0);
for (let i = 0; i < 3; i++) { const r: any = await run(); console.log("run", performance.now() | 0, r.counts.storeWrites); await reset(); }
process.exit(0);
