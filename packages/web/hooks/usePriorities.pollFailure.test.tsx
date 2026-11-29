// ct-103557: when the inbox's always-on priorities poll fails (here, as on the
// recorded account, priorities.list going over Convex's 4096-read limit), the
// inbox keeps sorting and filtering by the cached ranks. That is fine only if
// something a surface can read says the ranks are stale. The poll runs in the
// sync host and followers replicate the store, so the mark has to land in the
// store, not only in the console. This checks that a failed poll leaves a
// readable mark in the store beyond the cached rows, and that the next good
// poll takes it away again.
// Run: cd packages/web && bun test --isolate hooks/usePriorities.pollFailure.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID } from "../test-helpers/missingBackend";

installDom("https://app.test/inbox");
const ROW = { _id: "p-cached", short_id: "pri-1", title: "Cached", workspace: `team:${TEAM_ID}`, status: "active", rank: 1, steps: [], sessions: [] };
const OVER_LIMIT = new Error("[CONVEX Q(priorities:list)] [Request ID: 2934fe2111f39a6a] Server Error\nUncaught Error: Too many reads in a single function execution (limit: 4096).");
let failing = false;
const answers: Record<string, unknown> = {};
Object.defineProperty(answers, "priorities:list", {
  enumerable: true,
  configurable: true,
  get: () => (failing ? OVER_LIMIT : { priorities: [ROW], own_truncated: false, teammates_truncated: false, behind_by_ms: null, next_pass_at: null }),
});
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../store/inboxStore");
const { useSyncInboxPriorities } = await import("./usePriorities");

function Inbox() {
  useSyncInboxPriorities();
  return null;
}
async function pollOnce() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<Inbox />); });
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  await act(async () => { root.unmount(); container.remove(); });
}
/** The store's data as JSON per top-level key (functions dropped), to see what a poll changed. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(useInboxStore.getState() as Record<string, unknown>)) {
    if (typeof v === "function") continue;
    try { out[k] = JSON.stringify(v) ?? "undefined"; } catch { out[k] = "<unserializable>"; }
  }
  return out;
}
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);

test("a failed priorities poll marks the cached ranks stale in the store, and the next good poll clears it", async () => {
  useInboxStore.getState().syncTable("teams", [{ _id: TEAM_ID, name: "Active", role: "admin", features: { priorities: true } }] as any);
  useInboxStore.getState().syncTable("priorities", [] as any);

  // A good poll lands the rows the inbox will keep serving.
  failing = false;
  await pollOnce();
  expect(Object.keys((useInboxStore.getState() as any).priorities)).toContain("p-cached");
  const fresh = snapshot();

  // Every poll now goes over the read limit.
  failing = true;
  const reads = { n: 0 };
  Object.defineProperty(answers, "priorities:list", { enumerable: true, configurable: true, get: () => { reads.n++; return failing ? OVER_LIMIT : { priorities: [ROW], own_truncated: false, teammates_truncated: false, behind_by_ms: null, next_pass_at: null }; } });
  const warn = console.warn;
  console.warn = () => {};
  try { await pollOnce(); } finally { console.warn = warn; }
  expect(reads.n).toBe(1); // the poll ran, and the server refused it
  const stale = snapshot();

  // The cached rows stay (serving them is right)...
  expect(Object.keys((useInboxStore.getState() as any).priorities)).toContain("p-cached");
  // ...but something in the store must now say refreshing failed, so the inbox can show the ranks as stale.
  const marks = changed(fresh, stale).filter((k) => k !== "priorities");
  expect(marks).not.toEqual([]);

  // A good poll again takes the mark away.
  failing = false;
  await pollOnce();
  const recovered = snapshot();
  for (const k of marks) expect(recovered[k]).not.toBe(stale[k]);
});
