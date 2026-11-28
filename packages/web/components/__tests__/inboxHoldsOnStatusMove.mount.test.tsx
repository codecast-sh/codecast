// The inbox holds still when a status update moves the open session's row.
//
// docs/line/principles.md CC-design-1: "a status update never shifts content,
// moves the window or scrolls the reader". When the session the person has
// open changes state on its own (its agent finished, it started waiting on
// them), its row moves to another section. The list must stay where the
// reader left it; the "open session" pill is how they get back to the row.
//
// ct-102990 ("Views jump or scroll on their own"): today the panel's beacon
// follows the moved row and scrolls the list to it.
//
// Run: bun test components/__tests__/inboxHoldsOnStatusMove.mount.test.tsx
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/inbox",
  pretendToBeVisual: true,
});
// Every observed row reads as in view, as the open row is when the reader is
// looking at it.
class InViewObserver {
  constructor(private cb: (entries: any[]) => void) {}
  observe(el: Element) {
    this.cb([{ isIntersecting: true, target: el, boundingClientRect: { top: 0 }, rootBounds: { top: 0 } }]);
  }
  unobserve() {}
  disconnect() {}
}
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: InViewObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const scrollToCalls: unknown[] = [];
dom.window.HTMLElement.prototype.scrollTo = (...args: unknown[]) => { scrollToCalls.push(args); };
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
const scrolledTo: Element[] = [];
const scrollModule = await import("../../lib/scrollRowIntoView");
mock.module("../../lib/scrollRowIntoView", () => ({
  ...scrollModule,
  scrollRowIntoView: (_container: HTMLElement, el: Element) => { scrolledTo.push(el); },
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const { useInboxStore, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, "0");
const OPEN = id("open");
const OTHER = id("other");

function row(_id: string, extra: Record<string, unknown>) {
  return {
    _id,
    session_id: `s-${_id.slice(0, 6)}`,
    user_id: "me",
    owned_by_me: true,
    status: "active",
    started_at: NOW - 3_600_000,
    updated_at: NOW - 60_000,
    last_heartbeat: NOW - 1_000,
    message_count: 12,
    is_connected: true,
    is_idle: false,
    agent_status: "working",
    project_path: "/src/project",
    session_error: null,
    ...extra,
  };
}

// Section headers sit beside the cards, so a row's section is the nearest
// header above it in document order.
function sectionOf(host: HTMLElement, sessionId: string): string | null {
  const card = host.querySelector(`[data-session-id="${sessionId}"]`);
  if (!card) return null;
  let section: string | null = null;
  for (const h of host.querySelectorAll("[data-inbox-section]")) {
    if (h.compareDocumentPosition(card) & 4 /* FOLLOWING */) section = h.getAttribute("data-inbox-section");
  }
  return section;
}

test("a status update that moves the open session's row to another section does not scroll the inbox", async () => {
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: {
      [OPEN]: row(OPEN, { title: "Open session", updated_at: NOW - 5_000 }),
      [OTHER]: row(OTHER, { title: "Other session", updated_at: NOW - 6_000 }),
    },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    collapsedSections: {},
    currentUser: { _id: "me", name: "Ashot" },
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={OPEN} /></MemoryRouter>));
  const before = sectionOf(host, OPEN);
  expect(before).not.toBeNull();

  // Opening the session may bring its row into view once; that is the
  // person's own act. What follows is not.
  scrolledTo.length = 0;
  scrollToCalls.length = 0;

  // The agent finished a while ago and the session settles as Done: nobody
  // in this window did anything. (A just-finished session reads Working until
  // its activity settles, so its last activity is set in the past.)
  await act(async () => {
    useInboxStore.setState((st: any) => ({
      sessions: {
        ...st.sessions,
        [OPEN]: { ...st.sessions[OPEN], agent_status: "done", is_idle: true, thread_state_status: "done", updated_at: Date.now() - 600_000 },
      },
    }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  const after = sectionOf(host, OPEN);
  // Precondition: the update really moved the row to another section.
  expect(after).not.toBeNull();
  expect(after).not.toBe(before);

  // The miss: the list scrolled to follow the row.
  expect(scrolledTo.length).toBe(0);
  expect(scrollToCalls.length).toBe(0);

  await act(async () => root.unmount());
  host.remove();
});
