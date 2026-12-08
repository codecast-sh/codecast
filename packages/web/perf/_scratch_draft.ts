import { setup, run } from "./harness";
const { useInboxStore } = await import("../store/inboxStore");
await setup("inbox-heartbeat" as any);
const id = Object.keys(useInboxStore.getState().sessions)[3];
let text = "";
for (let i = 0; i < 8; i++) {
  text += "hello there this is ";
  const t = performance.now();
  useInboxStore.getState().setDraft(id, { draft_message: text, draft_image_storage_ids: null });
  const mid = performance.now();
  await new Promise((r) => setTimeout(r, 300));
  console.log("setDraft", (mid - t).toFixed(1), "ms");
}
const t = performance.now(); await run(); console.log("hb run", (performance.now()-t).toFixed(1));
process.exit(0);
