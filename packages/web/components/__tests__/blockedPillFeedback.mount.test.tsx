// The header's blocked pill force-opens the blocker banner and scrolls the
// list to it. When the banner is already open, or the list already at the top,
// that changes nothing on screen, so a person looking elsewhere sees no sign
// the press did anything and presses again (ct-105226: three presses in seven
// seconds). Every press must replay a visible cue on the banner itself.
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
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
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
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
const BLOCKED = "blocked".padEnd(32, "0");

function seed() {
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: {
      [BLOCKED]: {
        _id: BLOCKED,
        session_id: "s-blocked",
        title: "Parked on a usage limit",
        status: "active",
        started_at: NOW - 3_600_000,
        updated_at: NOW - 60_000,
        message_count: 12,
        is_idle: true,
        agent_status: "idle",
        agent_type: "claude_code",
        project_path: "/src/project",
        user_id: "me",
        pending_api_error: true,
        pending_api_error_kind: "limit",
        pending_api_error_at: NOW - 60_000,
      },
    },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    currentUser: { _id: "me", name: "Cam" },
    clientStateInitialized: true,
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
}

// The banner, and the cue it carries: an attention animation (a glow, flash,
// highlight or pulse class, or a data-attention stamp). A cue that plays again
// is a new node (remounted) or a new stamp.
const bannerOf = (host: HTMLElement) =>
  host.querySelector<HTMLElement>("[data-blocked-banner], .cc-blocked-banner-in");
const cueOf = (el: HTMLElement | null) =>
  !el ? null : el.getAttribute("data-attention") ?? (/(glow|flash|highlight|attention|pulse)/.exec(el.className)?.[0] ?? null);

test("every press of the blocked pill replays a visible cue on the banner", async () => {
  seed();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));

  let prevNode: HTMLElement | null = null;
  let prevCue: string | null = null;
  for (let press = 1; press <= 3; press++) {
    const pill = host.querySelector<HTMLElement>("[data-blocked-pill]");
    expect(pill, `press ${press}: the pill is shown`).not.toBeNull();
    await act(async () => { pill!.click(); });
    const banner = bannerOf(host);
    expect(banner, `press ${press}: the banner is open`).not.toBeNull();
    const cue = cueOf(banner);
    expect(cue, `press ${press}: the banner carries an attention cue`).not.toBeNull();
    const replayed = banner !== prevNode || cue !== prevCue;
    expect(replayed, `press ${press}: the cue plays again rather than sitting unchanged from the last press`).toBe(true);
    prevNode = banner;
    prevCue = cue;
  }

  await act(async () => root.unmount());
  host.remove();
});
