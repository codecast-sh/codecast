// A LIVE SESSION'S STREAMED WRITE RE-SHIPS ONE ROW, NOT THE WHOLE VISIT (ct-112555).
//
// Someone reading a session while its agent writes holds one live query,
// listMessagesTail, over every row after the visit's anchor. Convex sends a
// query's whole result again whenever any part of it changes, and the browser
// parses and decodes that result inside the websocket's onmessage handler,
// on the main thread. The anchor only moves once more than 300 rows sit past
// it, so as the agent writes, every insert and every in-place streaming patch
// re-ships up to 300 full message bodies. In replay rp-39646 that handler
// held the page for 500-900 ms again and again, and once for 1.9 s.
//
// This mounts the real useConversationMessages over a server that answers
// listMessagesTail the way the deployed query does (rows strictly after the
// anchor, oldest first, at most 500), lets an agent write 400 rows while the
// visit stays open, and measures the largest result one push hands the
// websocket. A streamed write changes one row, so a push may carry a short
// tail, never most of the visit: the budget is a fifth of the 300 rows the
// current re-anchor allows.
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.liveTailPush.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const h = React.createElement;

const CONV = "k57abcdefghijklmnopqrstuvwxyz013";
// An agent's rows: a few KB each (tool calls, their results, prose).
const BODY = "x".repeat(4000);
const ROW_BYTES = JSON.stringify({ _id: "m-0000", conversation_id: CONV, role: "assistant", content: BODY, timestamp: 1_000_000 }).length;
const BUDGET_ROWS = 60;

// The server's transcript, oldest first.
const server: any[] = [];
const row = (i: number, content = BODY) => ({ _id: `m-${String(i).padStart(4, "0")}`, conversation_id: CONV, role: "assistant", content, timestamp: 1_000_000 + i * 1000 });
for (let i = 0; i < 40; i++) server.push(row(i));

// listMessagesTail as packages/convex/convex/conversations.ts answers it.
const TAIL_LIMIT = 500;
function tailAnswer(after: number) {
  const rows = server.filter((m) => m.timestamp > after).slice(0, TAIL_LIMIT + 1);
  const hasMore = rows.length > TAIL_LIMIT;
  if (hasMore) rows.length = TAIL_LIMIT;
  return { messages: rows.map((m) => ({ ...m })), last_timestamp: rows.length ? rows[rows.length - 1].timestamp : null, has_more: hasMore };
}

const convexReal = await import("convex/react");
const { getFunctionName } = await import("convex/server");
// The one-shot history read (listMessages, newest first) and the warm fetches.
mock.module("convex/react", () => ({
  ...convexReal,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useConvex: () => ({
    query: async (fn: any) => {
      if (getFunctionName(fn) === "conversations:listMessages") return { page: [...server].reverse(), isDone: true, continueCursor: null };
      return null;
    },
  }),
}));

// The websocket: one live subscription per distinct tail args. Each server
// write re-runs the subscribed query, and a changed result is a push carrying
// the whole result. A new subscription (the anchor moved) ships its first
// result too.
let tailArgs: { after_timestamp: number } | null = null;
let tailResult: any = undefined;
let tailResultKey = "";
const pushes: number[] = [];
let largestWire = "";
// The transcript watermark rides along: the session's message_count follows
// the server, as getTranscriptWatermark keeps it.
const anchors = new Set<number>();
function deliver() {
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], message_count: server.length } } }));
  if (!tailArgs) return;
  const next = tailAnswer(tailArgs.after_timestamp);
  const key = JSON.stringify(next);
  if (key === tailResultKey) return;
  tailResultKey = key;
  tailResult = next;
  pushes.push(key.length);
  if (key.length > largestWire.length) largestWire = key;
}
mock.module("../useQueryNoThrow", () => ({
  useQueryNoThrow: (fn: any, args: any) => {
    if (getFunctionName(fn) !== "conversations:listMessagesTail" || args === "skip") return { data: undefined };
    if (!tailArgs || tailArgs.after_timestamp !== args.after_timestamp) {
      tailArgs = { after_timestamp: args.after_timestamp };
      anchors.add(args.after_timestamp);
      tailResultKey = "";
      deliver();
    }
    return { data: tailResult };
  },
}));
const realInboxWarm = { ...(await import("../inboxWarm")) };
mock.module("../inboxWarm", () => ({
  ...realInboxWarm,
  deepenConversation: async () => {},
  fetchOlderPage: async () => {},
  fetchOlderMessages: async () => ({ messages: [] }),
}));

const { useConversationMessages } = await import("../useConversationMessages");
const { useInboxStore } = await import("../../store/inboxStore");
useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { _id: CONV, status: "active", message_count: server.length, agent_type: "claude" } } }));
const { act } = React;
const { createRoot } = await import("react-dom/client");

let rows = 0;
function Probe() {
  rows = useConversationMessages(CONV).conversation?.messages.length ?? 0;
  return h("div");
}
const root = createRoot(document.getElementById("root")!);
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { root.render(h(Probe)); await new Promise((r) => setTimeout(r, 0)); });
};

test("an agent writing into an open session never re-ships most of the visit in one push", async () => {
  await settle();
  expect(rows).toBe(40);
  expect(tailArgs).not.toBeNull();
  pushes.length = 0;
  const applyMs: Array<[number, number]> = [];

  // The agent writes 400 rows. Each one first lands short and is streamed
  // to its full body in place, as a live reply does.
  for (let i = 40; i < 440; i++) {
    server.push(row(i, "Let me"));
    deliver();
    await settle();
    server[server.length - 1] = row(i);
    deliver();
    const t0 = performance.now();
    await settle();
    applyMs.push([tailResult?.messages?.length ?? 0, performance.now() - t0]);
  }
  expect(rows).toBe(440);

  const largest = Math.max(...pushes);
  const largestRows = Math.round(largest / ROW_BYTES);
  const total = pushes.reduce((a, b) => a + b, 0);
  console.log(`[liveTailPush] ${pushes.length} pushes, ${(total / 1e6).toFixed(1)} MB in all; largest ${(largest / 1e3).toFixed(0)} KB (~${largestRows} rows of ${ROW_BYTES} B); ${anchors.size} anchors`);
  const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
  const small = applyMs.filter(([n]) => n <= 30).map(([, ms]) => ms);
  const big = applyMs.filter(([n]) => n >= 250).map(([, ms]) => ms);
  console.log(`[liveTailPush] the hook's apply of one push (jsdom): median ${med(small).toFixed(1)} ms at <=30 rows, ${med(big).toFixed(1)} ms at >=250 rows`);
  // What the browser's onmessage does with that push before any app code
  // runs: Convex's own parse and decode (web_socket_manager, remote_query_set).
  const { jsonToConvex } = await import("convex/values");
  const t0 = performance.now();
  jsonToConvex(JSON.parse(largestWire));
  console.log(`[liveTailPush] decoding the largest push alone: ${(performance.now() - t0).toFixed(1)} ms here`);
  // A streamed write changes one row; a push stays a short tail.
  expect(largestRows).toBeLessThanOrEqual(BUDGET_ROWS);
}, 240_000);
