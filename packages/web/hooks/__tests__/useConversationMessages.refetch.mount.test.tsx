// A Delete now the server refused because this window's messages differ from its own asks the mounted hook for one more read of the
// end of the session (store temporarySlice requestTailRefetch): the snapshot replaces the window with what the server holds.
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.refetch.mount.test.tsx
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/org", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const realMocked = { query: { ...(await import("../useQueryNoThrow")) }, sync: { ...(await import("../useConvexSync")) } };
// A mock outlives its file when files share a process: put the real modules back.
afterAll(() => {
  mock.module("convex/react", () => convexReal);
  mock.module("../useQueryNoThrow", () => realMocked.query);
  mock.module("../useConvexSync", () => realMocked.sync);
  mock.module("../inboxWarm", () => realInboxWarm);
  closeDomWindow(dom);
});

const React = await import("react");
const realInboxWarm = { ...(await import("../inboxWarm")) };
const h = React.createElement;

const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
const msg = (id: string, timestamp: number, content = id) => ({ _id: id, role: "assistant", content, timestamp });
// What the server holds now: newest first, as listMessages pages come.
let page = [msg("m2", 200), msg("m1", 100, "edited while this window was closed")];
const reads: unknown[] = [];

const convexReal = { ...(await import("convex/react")) };
// Live only while this file's tests run (beforeAll to afterAll), so a file that shares the process never sees them.
beforeAll(() => {
  mock.module("convex/react", () => ({ ...convexReal, useConvex: () => ({ query: async (_fn: unknown, args: any) => { reads.push(args); return { page, isDone: true, continueCursor: null, messages: [], has_more: false }; } }) }));
  mock.module("../useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined }) }));
  mock.module("../useConvexSync", () => ({ useConvexSync: () => {} }));
  mock.module("../inboxWarm", () => ({ ...realInboxWarm, WARM_DEEP_ROWS: 50, deepenConversation: async () => {}, fetchOlderPage: async () => {} }));
});

const { useConversationMessages } = await import("../useConversationMessages");
const { useInboxStore } = await import("../../store/inboxStore");
const { requestTailRefetch } = await import("../../store/temporarySlice");
useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { _id: CONV, status: "active", message_count: 2, agent_type: "claude" } } }));
const { act } = React;
const { createRoot } = await import("react-dom/client");

function Probe() {
  useConversationMessages(CONV);
  return h("div", null);
}
const root = createRoot(document.getElementById("root")!);
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

test("a refused Delete now makes the mounted hook read the end of the session again, and nothing mounted reads nothing", async () => {
  // The window holds a copy cached before the edit.
  useInboxStore.getState().setMessages(CONV, [msg("m1", 100, "old"), msg("m2", 200)] as any, { hasMoreAbove: false, initialized: true });
  await act(async () => { root.render(h(Probe)); });
  await flush();
  const before = reads.length;
  requestTailRefetch(CONV);
  await flush();
  await flush();
  expect(reads.length).toBeGreaterThan(before);
  expect((useInboxStore.getState().messages[CONV] ?? []).map((m: any) => m.content)).toEqual(["edited while this window was closed", "m2"]);
  await act(async () => { root.unmount(); });
  const after = reads.length;
  requestTailRefetch(CONV);
  await flush();
  expect(reads.length).toBe(after);
});

test("the session opened again: the new view reads on a refusal (the first one left no registration behind)", async () => {
  useInboxStore.getState().setMessages(CONV, [msg("m1", 100, "old"), msg("m2", 200)] as any, { hasMoreAbove: false, initialized: true });
  const second = createRoot(document.getElementById("root")!);
  await act(async () => { second.render(h(Probe)); });
  await flush();
  const before = reads.length;
  requestTailRefetch(CONV);
  await flush();
  await flush();
  expect(reads.length).toBeGreaterThan(before);
  expect((useInboxStore.getState().messages[CONV] ?? []).map((m: any) => m.content)).toEqual(["edited while this window was closed", "m2"]);
  await act(async () => { second.unmount(); });
});
