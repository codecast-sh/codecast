// A search hit or permalink into history older than the newest page: the feed
// pages back until its floor reaches the target, so the list can show it.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const CHANNEL = "hx7md1p2dqqxh14r42w7fn3zws8ccpnj";
const T0 = 1_000_000;
// Page n (0 = newest) holds created_at T0 - n*100 .. T0 - n*100 - 49; ten pages of history.
const page = (n: number) => ({
  messages: Array.from({ length: 50 }, (_, i) => ({ _id: `m${n}-${i}`, channel_id: CHANNEL, created_at: T0 - n * 100 - i })),
  has_more: n < 9,
  next_cursor: n < 9 ? `c${n + 1}` : null,
});

const olderCalls: string[] = [];
const realConvex = await import("convex/react");
mock.module("convex/react", () => ({
  ...realConvex,
  useConvex: () => ({
    query: async (_fn: unknown, args: { cursor: string }) => {
      olderCalls.push(args.cursor);
      return page(Number(args.cursor.slice(1)));
    },
  }),
}));
const realQuery = await import("../useQueryNoThrow");
const firstPage = page(0);
mock.module("../useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: firstPage }) }));
const realIngest = await import("../../lib/ingestChatPage");
mock.module("../../lib/ingestChatPage", () => ({ ...realIngest, ingestChatPage: (data: any) => data?.messages ?? [] }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { useChannelMessagesSync } = await import("../useChatSync");

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  olderCalls.length = 0;
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

async function mountFeed(reachBackTo?: number) {
  let floor: number | null = null;
  function Probe() {
    floor = useChannelMessagesSync(CHANNEL, reachBackTo).floor;
    return null;
  }
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
  await act(async () => root!.render(<Probe />));
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return () => floor;
}

test("a target older than the newest page pages back until the floor reaches it", async () => {
  const target = T0 - 420; // inside page 4
  const floor = await mountFeed(target);
  expect(olderCalls).toEqual(["c1", "c2", "c3", "c4"]);
  expect(floor()!).toBeLessThanOrEqual(target);
});

test("without a target the feed stays on the newest page", async () => {
  const floor = await mountFeed();
  expect(olderCalls).toEqual([]);
  expect(floor()).toBe(T0 - 49);
});
