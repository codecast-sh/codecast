import { setup } from "./harness";
const { useInboxStore } = await import("../store/inboxStore") as any;
const warm = await import("../hooks/inboxWarm");
await setup("palette-idle" as any);
const st0 = useInboxStore.getState();
console.log("sizes", Object.keys(st0.sessions).length, Object.keys(st0.tasks).length, Object.keys(st0.docs).length);
const convex: any = { query: async () => null, watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined }), mutation: async () => null };
const id = Object.keys(st0.sessions)[3];
let text = "";
const time = (label: string, fn: () => void) => { const t = performance.now(); try { fn(); } catch (e) { console.log(label, "err", String(e).slice(0, 150)); } console.log(label, (performance.now() - t).toFixed(1)); };
for (let i = 0; i < 4; i++) {
  text += "hello there this is ";
  time("setDraft", () => useInboxStore.getState().setDraft(id, { draft_message: text, draft_image_storage_ids: null }));
  const st = useInboxStore.getState();
  const ids = Object.keys(st.sessions);
  time("sessions delta", () => st.syncTable("sessions", [{ ...st.sessions[ids[i]], updated_at: Date.now() + i, message_count: (st.sessions[ids[i]].message_count ?? 0) + 1 }], { isDelta: true }));
  time("warm", () => warm.warmVisibleSessions(convex));
  const task = Object.values(st.tasks)[i] as any;
  time("tasks delta", () => st.syncTable("tasks", [{ ...task, updated_at: Date.now() + i }], { isDelta: true }));
  await new Promise((r) => setTimeout(r, 400));
}
process.exit(0);
