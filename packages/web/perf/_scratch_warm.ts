import { setup, run } from "./harness";
const { useInboxStore, placeInboxRows, computeVisualOrder } = await import("../store/inboxStore") as any;
const warm = await import("../hooks/inboxWarm");
await setup("inbox-heartbeat" as any);
const convex: any = { query: async () => null, watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined }), mutation: async () => null };
for (let i = 0; i < 5; i++) {
  // force a sessions change so memos miss
  const st = useInboxStore.getState();
  const ids = Object.keys(st.sessions);
  st.syncTable("sessions", [{ ...st.sessions[ids[i]], title: "x" + i + Math.random() }]);
  let t = performance.now();
  try { warm.warmVisibleSessions(convex); } catch (e) { console.log("err", String(e).slice(0,200)); }
  console.log("warm", (performance.now() - t).toFixed(1));
  t = performance.now();
  placeInboxRows(useInboxStore.getState(), { scope: "mine" });
  console.log("place", (performance.now() - t).toFixed(1));
  t = performance.now();
  if (computeVisualOrder) computeVisualOrder(useInboxStore.getState());
  console.log("visualOrder", (performance.now() - t).toFixed(1));
}
process.exit(0);
