// ct-105790: a click on the sidebar session list's empty space (below the last
// row, under the CLOSED header) did nothing, so the person clicked again (a
// replay recorded seven such clicks). The chosen behaviour: that click moves
// keyboard focus from the composer into the session list, and changes nothing
// else. A click on a row still opens it. The whole panel is mounted over a
// seeded store, because the contract is where focus lands.
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/inbox",
  pretendToBeVisual: true,
});
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));

const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
}));

mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const { useInboxStore, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, "0");
const A = id("alpha");
const B = id("beta");

const row = (_id: string, title: string) => ({
  _id,
  session_id: `s-${_id.slice(0, 6)}`,
  title,
  status: "active",
  started_at: NOW - 3_600_000,
  updated_at: NOW - 60_000,
  message_count: 12,
  is_idle: true,
  agent_status: "idle",
  project_path: "/src/project",
  user_id: "me",
});

function seed() {
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: { [A]: row(A, "Live call player design"), [B]: row(B, "News spotlight design") },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    currentUser: { _id: "me", name: "Cam" },
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
}

beforeEach(() => { document.body.innerHTML = ""; });

// A real browser click: press, release, click, all targeted at the element.
function clickOn(el: Element) {
  const opts = { bubbles: true, cancelable: true, button: 0, view: dom.window as any };
  el.dispatchEvent(new dom.window.MouseEvent("mousedown", opts));
  el.dispatchEvent(new dom.window.MouseEvent("mouseup", opts));
  el.dispatchEvent(new dom.window.MouseEvent("click", opts));
}

test("a click on the session list's empty space moves focus from the composer into the list", async () => {
  seed();
  // The composer, which holds focus most of the time.
  const composer = document.createElement("textarea");
  document.body.appendChild(composer);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={A} /></MemoryRouter>));

  const card = host.querySelector(`[data-session-id="${A}"]`);
  expect(card).not.toBeNull();
  // The list's scroll area: the scrolling element that holds the rows. Its
  // own box below the last row is the empty space the person clicked.
  const list = [...host.querySelectorAll<HTMLElement>(".overflow-y-auto")].find((el) => el.contains(card));
  expect(list).toBeDefined();

  composer.focus();
  expect(document.activeElement).toBe(composer);

  const before = { current: useInboxStore.getState().currentSessionId };
  await act(async () => clickOn(list!));

  // Focus left the composer and landed in the session list.
  expect(document.activeElement).not.toBe(composer);
  expect(list!.contains(document.activeElement)).toBe(true);
  // And nothing else changed: no navigation.
  expect(useInboxStore.getState().currentSessionId).toBe(before.current);

  await act(async () => root.unmount());
  host.remove();
});
