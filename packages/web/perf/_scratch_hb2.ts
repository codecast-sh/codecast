import { setup, run } from "./harness";
const { useInboxStore } = await import("../store/inboxStore");
await setup("inbox-heartbeat" as any);
const st: any = useInboxStore.getState();
const orig = st.applyInboxLivenessPayload;
let last = 0;
useInboxStore.setState({ applyInboxLivenessPayload: (...a: any[]) => { const t = performance.now(); const r = orig(...a); last = performance.now() - t; return r; } } as any);
for (let i = 0; i < 6; i++) { await run(); console.log("apply", last.toFixed(1), "ms"); }
process.exit(0);
