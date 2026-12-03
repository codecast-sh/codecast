// ct-105434. While a person types a long reply in a conversation whose agent
// is running, that conversation's live updates (the streaming tail, the
// conversation meta) arrive over the websocket and are written to the store,
// and every subscriber re-renders, between two keystrokes: nothing waits for
// a pause in typing, so the keys show late (long frames of 270-740 ms inside
// DOMWebSocket.onmessage in the replay). The inbox feed already waits
// (useConvexSync coalesceMs + lib/inputQuiet.ts); an open conversation's feeds
// do not.
//
// The real useConversationMessages and the real useConvexSync are mounted over
// a 500-message conversation; the queries are answered by a stand-in that
// pushes the way convex/react does (a listener calls setState). Contract:
//   - nobody typing: a push lands in the store at once;
//   - typing: the push's store write waits for the keys to go quiet
//     (TYPING_QUIET_MS), never past a cap of 2 s, and lands newest-last.
// Run: bun test --timeout 120000 hooks/__tests__/useConversationMessages.typingDefer.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const h = React.createElement;

const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
const N = 500;
const msg = (i: number, extra: Record<string, unknown> = {}) => ({
  _id: `m${String(i).padStart(6, "0")}`, conversation_id: CONV, role: i % 2 ? "assistant" : "user",
  content: `row ${i}: ${"some streamed text ".repeat(20)}`, timestamp: 1_000_000 + i * 1000, ...extra,
});

const convexReal = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReal,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useConvex: () => ({ query: async () => ({ page: [], isDone: true, continueCursor: null, messages: [], has_more: false }), mutation: async () => null }),
}));
const { getFunctionName } = await import("convex/server");

// The live answers, keyed by query name, pushed the way convex/react's
// useSubscription does: the websocket transition calls each listener, which
// sets state on the subscribing component.
const answers = new Map<string, unknown>();
const listeners = new Set<() => void>();
function push(name: string, value: unknown) {
  answers.set(name, value);
  for (const l of [...listeners]) l();
}
mock.module("../useQueryNoThrow", () => ({
  useQueryNoThrow: (fn: any, args: unknown) => {
    const name = getFunctionName(fn);
    const [, bump] = React.useState(0);
    React.useEffect(() => {
      const l = () => bump((n) => n + 1);
      listeners.add(l);
      return () => { listeners.delete(l); };
    }, []);
    return { data: args === "skip" ? undefined : answers.get(name), error: undefined, retry: () => {} };
  },
}));
const realInboxWarm = { ...(await import("../inboxWarm")) };
mock.module("../inboxWarm", () => ({
  ...realInboxWarm,
  deepenConversation: async () => {},
  fetchOlderPage: async () => {},
  fetchOlderMessages: async () => ({ messages: [] }),
  readForward: async () => {},
}));

const { useConversationMessages } = await import("../useConversationMessages");
const { useInboxStore } = await import("../../store/inboxStore");
const { noteInputForTests, TYPING_QUIET_MS } = await import("../../lib/inputQuiet");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const base = Array.from({ length: N }, (_, i) => msg(i));
useInboxStore.setState((s: any) => ({
  sessions: { ...s.sessions, [CONV]: { _id: CONV, status: "active", agent_status: "working", message_count: N, agent_type: "claude_code", title: "running agent" } },
  messages: { ...s.messages, [CONV]: base },
}));

function Probe() {
  useConversationMessages(CONV);
  return null;
}
const root = createRoot(document.getElementById("root")!);
await act(async () => { root.render(h(Probe)); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = (ms: number) => act(async () => { await sleep(ms); });
const rows = () => (useInboxStore.getState().messages[CONV] ?? []) as any[];
const hasRow = (id: string) => rows().some((m) => m._id === id);
const rowContent = (id: string) => rows().find((m) => m._id === id)?.content;
const meta = () => (useInboxStore.getState() as any).conversations[CONV];

// Keys every 60 ms, the cadence of a person writing a long reply.
function startTyping() {
  noteInputForTests();
  const t = setInterval(noteInputForTests, 60);
  return () => clearInterval(t);
}

test("nobody typing: a streamed row lands in the store at once", async () => {
  const last = base[N - 1].timestamp;
  await act(async () => { push("conversations:listMessagesTail", { messages: [base[N - 1], msg(N)], has_more: false, last_timestamp: last + 1000 }); });
  expect(hasRow(msg(N)._id)).toBe(true);
});

test("typing: a streamed row waits for a pause in the keys, then lands with the newest text", async () => {
  await wait(TYPING_QUIET_MS + 50); // nothing from the last test still counts as typing
  const stop = startTyping();
  const id = msg(N + 1)._id;
  const last = base[N - 1].timestamp;
  await act(async () => { push("conversations:listMessagesTail", { messages: [base[N - 1], msg(N), msg(N + 1, { content: "first" })], has_more: false, last_timestamp: last + 2000 }); });
  await wait(150);
  // The miss: the push was written to the store between two keystrokes.
  expect({ appliedWhileTyping: hasRow(id) }).toEqual({ appliedWhileTyping: false });
  await act(async () => { push("conversations:listMessagesTail", { messages: [base[N - 1], msg(N), msg(N + 1, { content: "second" })], has_more: false, last_timestamp: last + 2000 }); });
  await wait(150);
  expect({ appliedWhileTyping: hasRow(id) }).toEqual({ appliedWhileTyping: false });
  stop();
  await wait(TYPING_QUIET_MS + 300);
  expect(rowContent(id)).toBe("second");
});

test("typing: a conversation meta push waits for a pause in the keys", async () => {
  await wait(TYPING_QUIET_MS + 50);
  const stop = startTyping();
  await act(async () => { push("conversations:getConversationWithMeta", { _id: CONV, title: "renamed while typing", status: "active" }); });
  await wait(150);
  expect({ appliedWhileTyping: meta()?.title === "renamed while typing" }).toEqual({ appliedWhileTyping: false });
  stop();
  await wait(TYPING_QUIET_MS + 300);
  expect(meta()?.title).toBe("renamed while typing");
});

test("typing that never pauses: a push still lands within the 2 s cap", async () => {
  await wait(TYPING_QUIET_MS + 50);
  const stop = startTyping();
  const id = msg(N + 2)._id;
  const last = base[N - 1].timestamp;
  const start = Date.now();
  await act(async () => { push("conversations:listMessagesTail", { messages: [base[N - 1], msg(N), msg(N + 1, { content: "second" }), msg(N + 2)], has_more: false, last_timestamp: last + 3000 }); });
  while (!hasRow(id) && Date.now() - start < 3000) await wait(50);
  stop();
  expect(hasRow(id)).toBe(true);
  expect(Date.now() - start).toBeLessThan(2000 + 300);
});
