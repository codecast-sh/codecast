// A teammate's session the viewer opened from a link is in the rail only while
// it is on stage. The store remembers it as currentSessionId after the viewer
// goes to the home feed or another page; the rail must not keep it for that,
// since the viewer owns none of it (a shared Union session sat in a
// teammate's Needs You this way). The whole panel is mounted over a seeded
// store, because the contract is whether the card is on screen.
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

// Only the transports are faked; the panel, the cards and the store are real.
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} }),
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

const { useInboxStore, __resetInboxPlacementCacheForTests, sessionRowFromConversation } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, "0");
const MINE = id("mine");
const SHARED = id("shared");
const OWNED_ELSEWHERE = id("ownedelsewhere");

const base = (_id: string, title: string, extra: Record<string, unknown> = {}) => ({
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
  ...extra,
});

const teammateRows: Record<string, any> = {
  // What opening a link injects (getConversation's raw row).
  [SHARED]: sessionRowFromConversation(SHARED, { ...base(SHARED, "Teammate's shared session"), user_id: "jason", user: { name: "Jason" } }),
  // The same under the owners model: the teammate is its implicit owner.
  [OWNED_ELSEWHERE]: base(OWNED_ELSEWHERE, "Teammate's owned session", { user_id: "jason", owners_model: true, implicit_owner: "jason", owned_by_me: false }),
};

// The viewer opens the teammate's session from a link: the inbox injects the
// fetched row and makes it the current session (QueuePageClient).
function openFromLink(sid: string) {
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: { [MINE]: base(MINE, "My own session", { user_id: "me" }) },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    currentUser: { _id: "me", name: "Cam" },
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
  useInboxStore.getState().injectSession(teammateRows[sid]);
}

async function mountRail(activeSessionId: string | null) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={activeSessionId} /></MemoryRouter>));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}
const cardOf = (host: HTMLElement, sessionId: string) => host.querySelector(`[data-session-id="${sessionId}"]`);

beforeEach(() => { document.body.innerHTML = ""; });

for (const [label, sid] of [["seeded from a link", SHARED], ["under the owners model", OWNED_ELSEWHERE]] as const) {
  test(`a teammate's session ${label} is in the rail while on stage, and leaves it once the viewer looks elsewhere`, async () => {
    openFromLink(sid);
    expect(useInboxStore.getState().currentSessionId).toBe(sid);

    const onStage = await mountRail(sid);
    expect(cardOf(onStage.host, sid)).not.toBeNull();
    expect(cardOf(onStage.host, MINE)).not.toBeNull();
    await onStage.unmount();

    // The home feed or another page: nothing on stage, though the store still
    // remembers the session as current.
    const elsewhere = await mountRail(null);
    expect(useInboxStore.getState().currentSessionId).toBe(sid);
    expect(cardOf(elsewhere.host, sid)).toBeNull();
    expect(cardOf(elsewhere.host, MINE)).not.toBeNull();
    await elsewhere.unmount();
  });
}
