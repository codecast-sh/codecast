// ct-108544. The Chat row's mention number counts mentions no row on screen
// shows, so it must lead to one: clicking it opens the room holding the
// mention, at the mentioned message. With no mentions it shows no number.
// Run: cd packages/web && bun test --isolate components/sidebar/chatMentionCount.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { ChatRailChannel } from "../../store/chatSlice";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const room = (i: number, mentions: number, firstMentionId?: string): ChatRailChannel => ({
  id: `c${i}`,
  name: `room${i}`,
  kind: "channel",
  isPrivate: false,
  unreadCount: mentions,
  mentionCount: mentions,
  firstMentionId,
  muted: false,
  sortAt: 1000 - i,
  notifyLevel: "all",
  joined: true,
} as ChatRailChannel);

let rail: ChatRailChannel[] = [];
const realChat = { ...(await import("../../hooks/useChatSync")) };
mock.module("../../hooks/useChatSync", () => ({ ...realChat, useChatRail: () => rail }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ChatNavRow } = await import("./ChatNav");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

async function mountRow() {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const noop = () => {};
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/inbox"]}>
      <ChatNavRow isActive={false} isNarrow={false} pathname="/inbox" pinsShown={false} expanded onToggle={noop} onDrill={noop} />
    </MemoryRouter>,
  ));
  return { host, unmount: () => act(async () => root.unmount()) };
}

const countLinks = (host: Element) => [...host.querySelectorAll("a")].filter((a) => a.querySelector('[data-sv-count="mention"]'));

test("a mention in a room past the listed six: the Chat number opens that room at the message", async () => {
  // Seven rooms with a mention each: six are listed under Chat, the seventh
  // is counted on the Chat row and has no row of its own.
  rail = [...Array.from({ length: 6 }, (_, i) => room(i, 1, `m${i}`)), room(6, 1, "m-hidden")];
  const { host, unmount } = await mountRow();
  const [link] = countLinks(host);
  expect(link).toBeDefined();
  expect(link.textContent).toBe("1");
  expect(link.getAttribute("href")).toBe("/chat/c6?m=m-hidden");
  expect(link.getAttribute("aria-hidden")).toBeNull();
  expect(link.getAttribute("aria-label")).toContain("room6");
  await unmount();
});

test("no mentions: the Chat row shows no number", async () => {
  rail = [room(0, 0), room(1, 0)];
  const { host, unmount } = await mountRow();
  expect(countLinks(host)).toHaveLength(0);
  expect(host.querySelector('[data-sv-count]')).toBeNull();
  await unmount();
});
