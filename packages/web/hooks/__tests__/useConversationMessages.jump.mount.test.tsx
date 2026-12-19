// A jump to a message after a jump to a time (the org screen's proposal strip:
// an old proposal whose card is not in the store lands by timestamp, the next
// click lands by message id). The timestamp jump leaves jumpMode "center";
// the message jump must start clean, or its around-window query never runs
// and the thread sits in a loading state (review flow-R2).
// Run: bun test --timeout 240000 hooks/__tests__/useConversationMessages.jump.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/org", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const h = React.createElement;

// A convex-shaped id, so the hook believes it can query.
const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
const TARGET_TS = 500;
// What getMessageTimestamp answers for the target asked.
let targetTs = TARGET_TS;
const msg = (id: string, timestamp: number) => ({ _id: id, role: "assistant", content: id, timestamp });

const convexReal = await import("convex/react");
// The tail snapshot and the warm fetches find an empty conversation.
mock.module("convex/react", () => ({ ...convexReal, useConvex: () => ({ query: async () => ({ page: [], isDone: true, continueCursor: null, messages: [], has_more: false }) }) }));
const { getFunctionName } = await import("convex/server");
// Every query the hook asks: the around-window calls are recorded; the target
// message's timestamp is answered; everything else stays loading.
const aroundArgs: any[] = [];
let aroundAnswer: any = undefined;
mock.module("../useQueryNoThrow", () => ({
  useQueryNoThrow: (fn: any, args: unknown) => {
    const name = getFunctionName(fn);
    if (name === "conversations:getMessagesAroundTimestamp") {
      if (args !== "skip") aroundArgs.push(args);
      return { data: args === "skip" ? undefined : aroundAnswer };
    }
    if (name === "messages:getMessageTimestamp" && args !== "skip") return { data: { timestamp: targetTs } };
    return { data: undefined };
  },
}));
mock.module("../useConvexSync", () => ({ useConvexSync: () => {} }));
const olderCalls: unknown[] = [];
let timestampFetch: { resolve: (v: unknown) => void } | null = null;
const realInboxWarm = { ...(await import("../inboxWarm")) };
mock.module("../inboxWarm", () => ({
  ...realInboxWarm,
  WARM_DEEP_ROWS: 50,
  deepenConversation: async () => {},
  fetchOlderPage: async () => {},
  fetchOlderMessages: async (...args: unknown[]) => { olderCalls.push(args); return { messages: [] }; },
  // The timestamp jump's one-shot fetch: held until the test lets it land.
  fetchMessagesAround: () => new Promise((resolve) => { timestampFetch = { resolve }; }),
}));

const { useConversationMessages } = await import("../useConversationMessages");
const { useInboxStore } = await import("../../store/inboxStore");
// The hook renders from the store: a row for the conversation, or it answers null.
useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { _id: CONV, status: "active", message_count: 10, agent_type: "claude" } } }));
const { act } = React;
const { createRoot } = await import("react-dom/client");

let api_: ReturnType<typeof useConversationMessages> | null = null;
function Probe({ messageId, nonce }: { messageId?: string; nonce?: number }) {
  api_ = useConversationMessages(CONV, messageId, undefined, undefined, nonce);
  return h("div", { "data-loading-older": String(api_.isLoadingOlder), "data-rows": api_.conversation?.messages.length ?? 0, "data-target-mode": String(api_.targetMode), "data-ids": (api_.conversation?.messages ?? []).map((m: any) => m._id).join(",") });
}
const root = createRoot(document.getElementById("root")!);
const render = async (p: { messageId?: string; nonce?: number }) => { await act(async () => { root.render(h(Probe, p)); }); };
const probe = () => document.querySelector<HTMLElement>("[data-loading-older]")!;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

test("a message jump after a timestamp jump fetches its own window and stops loading", async () => {
  await render({});
  expect(aroundArgs).toEqual([]);

  // The strip click on an old proposal: a timestamp jump, which lands.
  await act(async () => { api_!.jumpToTimestamp(100); });
  expect(probe().dataset.loadingOlder).toBe("true");
  await act(async () => { timestampFetch!.resolve({ messages: [msg("old-1", 90), msg("old-2", 110)], has_more_above: true, has_more_below: true }); });
  await flush();
  expect(probe().dataset.loadingOlder).toBe("false");
  expect(probe().dataset.rows).toBe("2");
  expect(aroundArgs).toEqual([]);

  // The next click: a card in the store, so a message jump with a new nonce.
  aroundAnswer = { messages: [msg("m-before", 450), msg("m-target", TARGET_TS), msg("m-after", 550)], has_more_above: true, has_more_below: false };
  await render({ messageId: "m-target", nonce: 2 });
  await flush();
  expect(aroundArgs.length).toBeGreaterThan(0);
  expect(aroundArgs[0]).toMatchObject({ conversation_id: CONV, center_timestamp: TARGET_TS });
  expect(probe().dataset.loadingOlder).toBe("false");
  expect(probe().dataset.rows).toBe("3");
});

test("a timestamp jump still in flight is dropped when a message jump follows", async () => {
  aroundArgs.length = 0;
  await act(async () => { api_!.jumpToTimestamp(200); });
  expect(probe().dataset.loadingOlder).toBe("true");
  const held = timestampFetch!;
  await render({ messageId: "m-target", nonce: 3 });
  await flush();
  expect(probe().dataset.loadingOlder).toBe("false");
  expect(aroundArgs[0]).toMatchObject({ center_timestamp: TARGET_TS });
  expect(probe().dataset.rows).toBe("3");
  // The late window of the dropped jump changes nothing.
  await act(async () => { held.resolve({ messages: [msg("late", 200)], has_more_above: false, has_more_below: false }); });
  await flush();
  expect(probe().dataset.rows).toBe("3");
  expect(probe().dataset.loadingOlder).toBe("false");
});

test("a message jump to a message the loaded tail holds leaves target mode, opens no window, and shows the tail", async () => {
  // The thread is still a window around m-target from the jump before.
  expect(probe().dataset.targetMode).toBe("true");
  aroundArgs.length = 0;
  // The live tail, as the store holds it: the next card's message among it.
  const tail = [msg("t-1", 900), msg("t-card", 910), msg("t-2", 920), msg("t-3", 930)];
  await act(async () => { useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: tail } })); });
  await render({ messageId: "t-card", nonce: 4 });
  await flush();
  expect(probe().dataset.targetMode).toBe("false");
  expect(probe().dataset.loadingOlder).toBe("false");
  expect(probe().dataset.rows).toBe("4");
  expect(aroundArgs).toEqual([]);
  expect(api_!.isJumpingToTarget).toBe(false);
  // The same request stays live across re-renders; the target is not re-engaged.
  await render({ messageId: "t-card", nonce: 4 });
  await flush();
  expect(probe().dataset.targetMode).toBe("false");
  expect(aroundArgs).toEqual([]);
});

test("a message outside the loaded tail still opens its window", async () => {
  aroundAnswer = { messages: [msg("m-before", 450), msg("m-target", TARGET_TS), msg("m-after", 550)], has_more_above: true, has_more_below: false };
  await render({ messageId: "m-target", nonce: 5 });
  await flush();
  expect(probe().dataset.targetMode).toBe("true");
  expect(aroundArgs[0]).toMatchObject({ center_timestamp: TARGET_TS });
  expect(probe().dataset.rows).toBe("3");
});

test("a second message jump keeps the window on screen until its own window arrives", async () => {
  // The thread is a window around m-target; the next target is outside the
  // tail too, and its window is still loading.
  expect(probe().dataset.ids).toBe("m-before,m-target,m-after");
  aroundAnswer = undefined;
  await render({ messageId: "w-target", nonce: 6 });
  await flush();
  expect(probe().dataset.targetMode).toBe("true");
  // Not the live tail (t-1..t-3) at the old scroll offset: the window stays.
  expect(probe().dataset.ids).toBe("m-before,m-target,m-after");
  expect(api_!.isJumpingToTarget).toBe(true);
  aroundAnswer = { messages: [msg("w-before", 480), msg("w-target", TARGET_TS)], has_more_above: true, has_more_below: true };
  await render({ messageId: "w-target", nonce: 6 });
  await flush();
  expect(probe().dataset.ids).toBe("w-before,w-target");
  expect(api_!.isJumpingToTarget).toBe(false);
});

test("no page is fetched for the old window while a jump's window is pending", async () => {
  // On a window with more above; the next jump's window has not answered.
  expect(probe().dataset.ids).toBe("w-before,w-target");
  aroundAnswer = undefined;
  await render({ messageId: "x-target", nonce: 7 });
  await flush();
  expect(probe().dataset.ids).toBe("w-before,w-target");
  olderCalls.length = 0;
  // Scrolling to the top of the old window while waiting pages nothing: the
  // page would land in the new window and leave a gap it can never fill.
  await act(async () => { api_!.loadOlder(); api_!.loadNewer(); });
  await flush();
  expect(olderCalls).toEqual([]);
  aroundAnswer = { messages: [msg("x-before", 470), msg("x-target", TARGET_TS)], has_more_above: true, has_more_below: false };
  await render({ messageId: "x-target", nonce: 7 });
  await flush();
  expect(probe().dataset.ids).toBe("x-before,x-target");
  // Once the window has landed, paging works again.
  await act(async () => { api_!.loadOlder(); });
  await flush();
  expect(olderCalls.length).toBe(1);
});

test("a target older than the kept window searches nothing above it while its own window is pending", async () => {
  // The kept window has more above, and the new target sits further up, so the
  // target search would page above it; that page would land in the new window.
  aroundAnswer = { messages: [msg("z-before", 480), msg("z-target", TARGET_TS)], has_more_above: true, has_more_below: true };
  await render({ messageId: "z-target", nonce: 8 });
  await flush();
  expect(probe().dataset.ids).toBe("z-before,z-target");
  targetTs = 100;
  aroundAnswer = undefined;
  olderCalls.length = 0;
  await render({ messageId: "y-target", nonce: 9 });
  await flush();
  await flush();
  expect(probe().dataset.ids).toBe("z-before,z-target");
  expect(olderCalls).toEqual([]);
  aroundAnswer = { messages: [msg("y-before", 90), msg("y-target", 100)], has_more_above: true, has_more_below: true };
  await render({ messageId: "y-target", nonce: 9 });
  await flush();
  expect(probe().dataset.ids).toBe("y-before,y-target");
  expect(olderCalls).toEqual([]);
  targetTs = TARGET_TS;
});

test("a timestamp jump the reader abandoned in flight: its late window changes nothing, and the thread is back on the tail", async () => {
  // A thread freshly opened on the live tail (the store holds the four rows above).
  await act(async () => { root.render(null); });
  await render({});
  expect(probe().dataset.targetMode).toBe("false");
  await act(async () => { api_!.jumpToTimestamp(300); });
  expect(probe().dataset.loadingOlder).toBe("true");
  expect(probe().dataset.targetMode).toBe("true");
  const held = timestampFetch!;
  await act(async () => { api_!.abandonJump(); });
  expect(probe().dataset.loadingOlder).toBe("false");
  expect(probe().dataset.targetMode).toBe("false");
  expect(probe().dataset.rows).toBe("4");
  await act(async () => { held.resolve({ messages: [msg("late", 300)], has_more_above: false, has_more_below: false }); });
  await flush();
  expect(probe().dataset.ids).not.toContain("late");
  expect(probe().dataset.rows).toBe("4");
  expect(probe().dataset.targetMode).toBe("false");
});

test("abandoning a jump while a window is on screen keeps that window", async () => {
  await act(async () => { api_!.jumpToTimestamp(100); });
  await act(async () => { timestampFetch!.resolve({ messages: [msg("w-1", 90), msg("w-2", 110)], has_more_above: true, has_more_below: true }); });
  await flush();
  expect(probe().dataset.ids).toBe("w-1,w-2");
  await act(async () => { api_!.jumpToTimestamp(700); });
  const held = timestampFetch!;
  await act(async () => { api_!.abandonJump(); });
  await act(async () => { held.resolve({ messages: [msg("late", 700)], has_more_above: false, has_more_below: false }); });
  await flush();
  expect(probe().dataset.ids).toBe("w-1,w-2");
  expect(probe().dataset.loadingOlder).toBe("false");
});

test("a jump whose window a navigator primed opens from it while the subscription is still waiting", async () => {
  // The socket's answer never comes (a busy account's queue); the navigator
  // fetched this message's window on its own path before the click.
  aroundAnswer = undefined;
  targetTs = 700;
  const primed = [msg("p-before", 690), msg("p-target", 700), msg("p-after", 710), msg("p-later", 720), msg("p-last", 730)];
  let land!: (v: unknown) => void;
  realInboxWarm.primeAroundWindow(CONV, 700, () => new Promise((resolve) => { land = resolve; }));
  await render({ messageId: "p-target", nonce: 5 });
  await flush();
  expect(probe().dataset.targetMode).toBe("true");
  expect(probe().dataset.ids).not.toContain("p-target");
  await act(async () => { land({ messages: primed, has_more_above: true, has_more_below: true }); });
  await flush();
  expect(probe().dataset.ids).toBe(primed.map((m) => m._id).join(","));
  // Once a window is open the subscription is dropped, not left queued.
  const asked = aroundArgs.length;
  await render({ messageId: "p-target", nonce: 5 });
  await flush();
  expect(aroundArgs.length).toBe(asked);
});
