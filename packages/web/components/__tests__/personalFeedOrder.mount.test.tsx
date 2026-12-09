// The personal Feed (inbox home Board/Feed toggle, "Chronological activity
// feed") lists sessions newest activity first, whatever the rail's Sort/Group
// shows, so the newest session is its first card without touching the rail
// (ct-107592). Its order key is the rail's "Sort: Recent activity" key:
// updated_at, falling back to started_at.
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  location: dom.window.location, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} disconnect() {} },
  indexedDB: new IDBFactory(), IDBKeyRange,
});
afterAll(() => { closeDomWindow(dom); restore(); });

const convexReact = { ...(await import("convex/react")) };
const client = { query: async () => null, mutation: async () => null };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useConvex: () => client, useMutation: () => async () => null }));
const navigation = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => ({ push() {}, replace() {} }) }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const cache = await import("../../store/idbCache");
let hydrated!: () => void;
const hydration = new Promise<void>((resolve) => { hydrated = resolve; });
const setHydrating = cache.setHydrating;
const hydrationSpy = spyOn(cache, "setHydrating").mockImplementation((value) => {
  setHydrating(value);
  if (!value) hydrated();
});
const { useInboxStore } = await import("../../store/inboxStore");
await hydration;
hydrationSpy.mockRestore();
const { ActivityFeed } = await import("../ActivityFeed");

const ME = "kd75bs3q5x39xnc7bsjv6wz8wd7z9zy7";
const NOW = Date.now();
const MIN = 60_000;
const session = (_id: string, title: string, minutesAgo: number, extra = {}) => ({
  _id, session_id: `s-${_id}`, user_id: ME, title, author_name: "Me", agent_type: "claude_code",
  updated_at: NOW - minutesAgo * MIN, started_at: NOW - (minutesAgo + 30) * MIN,
  message_count: 4, is_active: false, is_own: true, ...extra,
});

test("the personal Feed's first card is the session with the newest activity, not the rail's status order", async () => {
  // The rail's status order puts the pinned session first; by activity it is the oldest.
  const sessions = {
    pinnedOld: session("pinnedOld", "Pinned old session", 25, { is_pinned: true }),
    newest: session("newest", "Newest session", 1),
    middle: session("middle", "Middle session", 10),
  };
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" }, clientStateInitialized: true,
    clientState: { ui: { inbox_home: "feed", inbox_view_mode: "grouped" } },
    sessions, externalEvents: {},
  } as any);
  const el = document.createElement("div"); document.body.appendChild(el);
  const root = createRoot(el);
  try {
    await act(async () => root.render(<MemoryRouter><ActivityFeed mode="personal" /></MemoryRouter>));
    const text = el.textContent ?? "";
    const titles = ["Newest session", "Middle session", "Pinned old session"];
    for (const t of titles) expect(text).toContain(t);
    const order = [...titles].sort((a, b) => text.indexOf(a) - text.indexOf(b));
    expect(order).toEqual(["Newest session", "Middle session", "Pinned old session"]);
    // Choosing the Feed leaves the rail exactly as the person set it.
    expect(useInboxStore.getState().clientState.ui.inbox_view_mode).toBe("grouped");
  } finally {
    await act(async () => root.unmount()); el.remove();
  }
}, 30_000);
