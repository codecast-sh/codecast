// The session index feeder re-reads a device's cached rows once when they
// predate `team_id` (the ⌘K palette marks a session from another workspace by
// it), and never again after that walk finished.
// Run: bun test hooks/useSyncSessionIndex.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "../components/__tests__/mockInboxStore";
import { closeDomWindow } from "../test-helpers/domGlobals";

restoreInboxStoreAfterAll();

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom.window));

const React = await import("react");
const { create } = await import("zustand");
const useInboxStore: any = create((set: any, get: any) => ({
  sessionIndex: {} as Record<string, any>,
  syncMeta: {} as Record<string, any>,
  palette: { open: false },
  syncTable: (_key: string, rows: any[]) => set({ sessionIndex: { ...get().sessionIndex, ...Object.fromEntries(rows.map((r) => [r._id, { ...get().sessionIndex[r._id], ...r }])) } }),
  recordSyncMeta: (key: string, patch: any) => set({ syncMeta: { ...get().syncMeta, [key]: { ...get().syncMeta[key], ...patch } } }),
}));
mock.module("../store/inboxStore", () => ({ ...realInboxStore, useInboxStore }));
const realAuth = { ...(await import("./useServerAuthSettled")) };
mock.module("./useServerAuthSettled", () => ({ ...realAuth, useServerAuthSettled: () => true }));

// The server: two sessions, each now sent with its team.
const server = [
  { _id: "old", title: "Old", updated_at: 1_000_000, message_count: 4, team_id: "t2" },
  { _id: "new", title: "New", updated_at: 2_000_000, message_count: 9, team_id: null },
];
const reads: any[] = [];
const convex = {
  query: async (_ref: unknown, args: { before?: number; after?: number }) => {
    reads.push(args);
    return { rows: server.filter((r) => (args.after == null || r.updated_at > args.after) && (args.before == null || r.updated_at < args.before)), next: null };
  },
};
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvexReact, useConvex: () => convex }));

const { useSyncSessionIndex } = await import("./useSyncSessionIndex");
const { createRoot } = await import("react-dom/client");
const { act } = React;

async function mountWith(state: { sessionIndex: Record<string, any>; syncMeta: Record<string, any> }) {
  reads.length = 0;
  useInboxStore.setState(state);
  function Feeder() { useSyncSessionIndex(); return null; }
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(<Feeder />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => root.unmount());
}

// Cached before the field existed: no team_id key at all.
const cachedBefore = () => Object.fromEntries(server.map(({ team_id: _, ...r }) => [r._id, r]));

test("rows cached before team_id are read again from the newest page, once", async () => {
  await mountWith({ sessionIndex: cachedBefore(), syncMeta: { sessionIndex: { backfilledAt: 1 } } });
  expect(reads).toContainEqual({});
  expect(useInboxStore.getState().sessionIndex.old.team_id).toBe("t2");
  expect(useInboxStore.getState().sessionIndex.new.team_id).toBeNull();
  expect(useInboxStore.getState().syncMeta["sessionIndex:team_id"]?.backfilledAt).toBeNumber();
});

test("after that walk finished, a row the server no longer lists starts no other", async () => {
  await mountWith({ sessionIndex: { ...cachedBefore(), gone: { _id: "gone", updated_at: 500_000 } }, syncMeta: { sessionIndex: { backfilledAt: 1 }, "sessionIndex:team_id": { backfilledAt: 1 } } });
  // Only the head read, which starts just below the newest row held.
  expect(reads).toEqual([{ after: 2_000_000 - 60_000 }]);
});

test("rows that already carry team_id walk nothing once backfilled", async () => {
  await mountWith({ sessionIndex: Object.fromEntries(server.map((r) => [r._id, r])), syncMeta: { sessionIndex: { backfilledAt: 1 } } });
  expect(reads).toEqual([{ after: 2_000_000 - 60_000 }]);
});
