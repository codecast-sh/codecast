// What one new message costs an open conversation (ct-112382).
//
// While a conversation sits open, its live tail subscription
// (conversations.listMessagesTail) is anchored at the visit's newest row and
// answers with EVERY row after the anchor, whole. Convex re-sends a query's
// whole answer on each change, so each message an agent writes ships every
// row since the anchor again: the client decodes all of it inside the
// WebSocket handler and merges all of it in the store (applyTailMessages).
// The anchor moves only once the tail passes 300 rows, so the cost of one
// arriving message climbs to 300 full rows (tool results, whole files written)
// and repeats for as long as the page stays open: the multi-second freezes in
// DOMWebSocket.onmessage and the scheduler's MessagePort task in rp-39549.
//
// This drives the real hook against a server that answers the tail the way
// listMessagesTail does, streams messages in one at a time, and counts the
// rows each push ships. One new message should ship a handful of rows, not
// the whole visit's history.
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.tailPush.mount.test.tsx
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

const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
const msg = (i: number, timestamp: number) => ({ _id: `m-${i}`, conversation_id: CONV, role: "assistant", content: `message ${i}`, timestamp });

// The server's message table, in timestamp order.
const server: ReturnType<typeof msg>[] = [];
const CACHED = 200;
for (let i = 0; i < CACHED; i++) server.push(msg(i, 1_000_000 + i * 5000));

// listMessagesTail as the server answers it: every row after the anchor, up to 500.
const TAIL_LIMIT = 500;
function answerTail(after: number) {
  const rows = server.filter((m) => m.timestamp > after);
  const hasMore = rows.length > TAIL_LIMIT;
  if (hasMore) rows.length = TAIL_LIMIT;
  return { messages: rows, last_timestamp: rows.length ? rows[rows.length - 1].timestamp : null, has_more: hasMore };
}

const convexReal = await import("convex/react");
// One-shot reads (a snapshot, a read forward) answer from the same table.
mock.module("convex/react", () => ({
  ...convexReal,
  useConvex: () => ({
    query: async (_fn: any, args: any) => {
      if (args?.paginationOpts) {
        const page = server.slice(-args.paginationOpts.numItems).reverse();
        return { page, isDone: page.length === server.length, continueCursor: null };
      }
      return { ...answerTail(args?.after_timestamp ?? 0), page: [], isDone: true };
    },
  }),
}));
const { getFunctionName } = await import("convex/server");

// A live query re-answers when its data changes: the tail answer is kept per
// anchor and replaced only when the server table moved, as Convex pushes.
const answers = new Map<number, { version: number; data: any }>();
let version = 0;
mock.module("../useQueryNoThrow", () => ({
  useQueryNoThrow: (fn: any, args: any) => {
    if (getFunctionName(fn) !== "conversations:listMessagesTail" || args === "skip") return { data: undefined };
    const after = args.after_timestamp as number;
    let a = answers.get(after);
    if (!a || a.version !== version) answers.set(after, (a = { version, data: answerTail(after) }));
    return { data: a.data };
  },
}));
const realInboxWarm = { ...(await import("../inboxWarm")) };
mock.module("../inboxWarm", () => ({
  ...realInboxWarm,
  deepenConversation: async () => {},
  fetchOlderPage: async () => {},
  fetchOlderMessages: async () => ({ messages: [] }),
}));

const { useInboxStore } = await import("../../store/inboxStore");
// Every row a push hands the store: what the client decoded and merged.
let pushedRows: number[] = [];
const anchors = new Set<number>();
const realApply = useInboxStore.getState().applyTailMessages;
useInboxStore.setState({
  applyTailMessages: (convId: string, anchor: number, msgs: any[], last: number | null) => {
    pushedRows.push(msgs.length);
    anchors.add(anchor);
    return realApply(convId, anchor, msgs, last);
  },
} as any);

const { useConversationMessages } = await import("../useConversationMessages");
// The conversation is open with its cached window: the tail anchors on it.
useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { _id: CONV, status: "active", message_count: server.length, agent_type: "claude" } } }));
useInboxStore.getState().setMessages(CONV, server.slice(), { hasMoreAbove: false, initialized: true });

const { act } = React;
const { createRoot } = await import("react-dom/client");
let rows = 0;
function Probe({ tick }: { tick: number }) {
  const api = useConversationMessages(CONV);
  rows = api.conversation?.messages.length ?? 0;
  return h("div", { "data-tick": tick });
}
const root = createRoot(document.getElementById("root")!);
const render = async (tick: number) => { await act(async () => { root.render(h(Probe, { tick })); }); };
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

/** At most this many rows for one new message: the new row and a few the stream is still patching. */
const ROWS_PER_NEW_MESSAGE = 50;

let tick = 0;
/** The server writes one message `gapMs` after the newest; the page renders the pushes. */
async function stream(gapMs: number) {
  const last = server[server.length - 1];
  server.push(msg(server.length, last.timestamp + gapMs));
  version++;
  // The watermark moves with it, as getTranscriptWatermark pushes.
  useInboxStore.getState().syncRecord("sessions", CONV, { message_count: server.length });
  await render(++tick);
  await flush();
}

test("one message arriving in an open conversation ships a handful of rows, not every row since the page opened", async () => {
  await render(0);
  await flush();
  const STREAMED = 400;
  // An agent at work: a message every few seconds.
  for (let i = 1; i <= STREAMED; i++) await stream(5000);
  // Every streamed row reached the page.
  expect(rows).toBe(CACHED + STREAMED);
  const perMessage = pushedRows.filter((n) => n > 0);
  // Measured, not vacuous: every message was pushed (a module mock from another
  // file winning would leave this empty and the bound below meaningless).
  expect(perMessage.length).toBeGreaterThanOrEqual(STREAMED);
  const worst = Math.max(...perMessage);
  const total = perMessage.reduce((a, b) => a + b, 0);
  console.log(`[tail] ${perMessage.length} pushes for ${STREAMED} new messages; rows shipped: worst ${worst}, total ${total} (${(total / STREAMED).toFixed(1)} per message)`);
  expect(worst).toBeLessThanOrEqual(ROWS_PER_NEW_MESSAGE);
}, 240_000);

// The server patches a row in place without bumping the watermark while it is
// within two minutes of the head (OLD_ROW_EDIT_MARGIN_MS in convex/messages.ts),
// so only the live tail carries that edit. A burst of rows a second apart must
// not move the anchor past a row the server may still patch.
test("a burst of messages keeps every row the server may still patch in the tail, and the patch reaches the page", async () => {
  pushedRows = [];
  for (let i = 0; i < 300; i++) await stream(1000);
  const anchorsBefore = anchors.size;
  // Stream until the tail re-anchors, then patch a row 25 back from the newest.
  for (let i = 0; i < 200 && anchors.size === anchorsBefore; i++) await stream(1000);
  expect(anchors.size).toBeGreaterThan(anchorsBefore);
  // A new object, as the wire delivers: the store must not share the server's rows.
  const target = { ...server[server.length - 25], content: "patched in place" };
  server[server.length - 25] = target;
  version++;
  await render(++tick);
  await flush();
  const held = useInboxStore.getState().messages[CONV].find((m: any) => m._id === target._id);
  expect(held?.content).toBe("patched in place");
  // The cost still tracks the last two minutes of activity, not the visit.
  expect(pushedRows.length).toBeGreaterThan(0);
  const worst = Math.max(...pushedRows);
  console.log(`[tail burst] worst push ${worst} rows at one message a second`);
  expect(worst).toBeLessThanOrEqual(121 + 20);
}, 240_000);
