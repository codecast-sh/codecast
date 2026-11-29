// The Chat row's unread badge counts rooms; pressing the row must open the room
// it counted (ct-103488). A replay showed someone press "Chat 1", land on the
// room they were already in, then go through Inbox and back to Chat before
// finding the reply: the row always went to bare /chat (or, as a door, only
// opened the room list) whatever its badge pointed at.
// Run: cd packages/web && bun test --isolate components/sidebar/chatBadgeOpensRoom.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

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

// The rail as the store would select it, fixed per test.
let railRows: any[] = [];
const room = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  _id: id,
  name: id,
  kind: "channel",
  isPrivate: false,
  muted: false,
  unreadCount: 0,
  mentionCount: 0,
  sortAt: 0,
  notifyLevel: "all",
  joined: true,
  ...extra,
});
const realChatSync = { ...(await import("../../hooks/useChatSync")) };
mock.module("../../hooks/useChatSync", () => ({ ...realChatSync, useChatRail: () => railRows }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { ChatNavRow } = await import("./ChatNav");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

/** Mount the Chat row at `pathname`, press it once, and return where it went. */
async function pressChat(opts: { pathname: string; door: boolean }): Promise<{ landed: string; badge: string }> {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  let landed = opts.pathname;
  function Where() {
    landed = useLocation().pathname;
    return null;
  }
  const noop = () => {};
  await act(async () =>
    root.render(
      <ConvexProvider client={offlineConvexClient()}>
        <MemoryRouter initialEntries={[opts.pathname]}>
          <Where />
          <ChatNavRow
            isActive={opts.pathname.startsWith("/chat")}
            isNarrow={false}
            pathname={opts.pathname}
            pinsShown={false}
            expanded
            onToggle={noop}
            onDrill={opts.door ? noop : undefined}
          />
        </MemoryRouter>
      </ConvexProvider>,
    ),
  );
  const chat = [...host.querySelectorAll("a[data-nav-row]")].find((a) => a.textContent?.includes("Chat")) as HTMLAnchorElement;
  expect(chat).toBeTruthy();
  const badge = chat.parentElement?.textContent ?? "";
  await act(async () => {
    chat.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await act(async () => root.unmount());
  host.remove();
  return { landed, badge };
}

test("list rail: the Chat badge counts one room with a mention, and pressing Chat opens that room", async () => {
  railRows = [room("general"), room("ops-alerts", { unreadCount: 1, mentionCount: 1 }), room("random")];
  const { landed, badge } = await pressChat({ pathname: "/inbox", door: false });
  expect(badge).toContain("1");
  expect(landed).toBe("/chat/ops-alerts");
});

test("door rail, already reading another room: pressing a badged Chat opens the room past 'N more' it counted", async () => {
  // Six mention rooms are listed under Chat with their own rows; the seventh
  // folds into "1 more" and is the only one the Chat badge counts.
  railRows = [
    room("here"),
    ...["a", "b", "c", "d", "e", "f"].map((id) => room(id, { unreadCount: 1, mentionCount: 1 })),
    room("line-lead", { kind: "dm", unreadCount: 1, mentionCount: 1 }),
  ];
  const { landed, badge } = await pressChat({ pathname: "/chat/here", door: true });
  expect(badge).toContain("1");
  expect(landed).toBe("/chat/line-lead");
});
