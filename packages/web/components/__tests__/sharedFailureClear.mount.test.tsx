// ct-107612: several sessions that fail together for the same reason (here
// six agents all Unresponsive) used to sit in Needs You as six separate Error
// cards. The only ways to clear them were a hover-only Close on each card or
// the multi-select bar, and a person cleared them one open-and-close at a
// time. The rail must offer one visible control, outside the cards, that names
// the shared failure and its count and stashes all six in one press (plus a
// confirm, if the standard confirm step asks for one), touching nothing else.
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  FocusEvent: dom.window.FocusEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  DocumentFragment: dom.window.DocumentFragment,
  NodeFilter: dom.window.NodeFilter,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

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
const { ThemeContext } = await import("../ThemeProvider");
const MODERN = { theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any;

const NOW = Date.now();
const HOUR = 3_600_000;
const id = (tag: string) => tag.padEnd(32, "0");

const base = (_id: string, title: string, extra: Record<string, unknown> = {}) => ({
  _id, title, session_id: `s-${_id.slice(0, 6)}`, user_id: "me", owned_by_me: true, status: "active",
  started_at: NOW - 30 * HOUR, updated_at: NOW - 22 * HOUR, last_heartbeat: NOW - 22 * HOUR, message_count: 40,
  project_path: "/src/project", ...extra,
});
// The incident's rows: agents that went quiet 22 hours ago mid-turn.
const unresponsive = (_id: string, title: string) =>
  base(_id, title, { agent_status: "idle", is_idle: false, is_unresponsive: true, last_role_is_user: true });

const STUCK = ["seo", "franklin", "agm", "delta", "echo", "foxtrot"].map((t) => id(t));
const TITLES = ["SEO-specialist, Leadgen", "Franklin bilag-tjek", "AGM AI OS update", "Delta", "Echo", "Foxtrot"];
// A different failure (a usage limit) and an ordinary settled turn: neither shares the cause.
const LIMITED = id("limited");
const ASKING = id("asking");

beforeEach(() => {
  document.body.innerHTML = "";
  __resetInboxPlacementCacheForTests();
  const sessions: Record<string, unknown> = {};
  STUCK.forEach((sid, i) => { sessions[sid] = unresponsive(sid, TITLES[i]); });
  sessions[LIMITED] = base(LIMITED, "Limited", { agent_status: "idle", is_idle: true, updated_at: NOW - HOUR, last_heartbeat: NOW - 1_000, pending_api_error: true, pending_api_error_kind: "limit" });
  sessions[ASKING] = base(ASKING, "Asking", { agent_status: "idle", is_idle: true, updated_at: NOW - HOUR, last_heartbeat: NOW - 1_000, settle_verdict: "needs_input" });
  useInboxStore.setState({
    sessions,
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    agentTasks: {},
    collapsedSections: {},
    currentUser: { _id: "me", name: "Ashot" },
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
});

const text = (el: Element) => (el.textContent ?? "") + " " + (el.getAttribute("aria-label") ?? "") + " " + (el.getAttribute("title") ?? "");

test("six sessions Unresponsive together clear with one visible control, and nothing else moves", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ThemeContext.Provider value={MODERN}>
      <MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>
    </ThemeContext.Provider>,
  ));

  // Precondition: the six are in the rail as Error rows today.
  for (const sid of STUCK) expect(host.querySelector(`[data-session-id="${sid}"]`)?.textContent ?? "").toMatch(/unresponsive/i);

  // The control: a button outside any one session's card (not a card's hover
  // toolbar, not the multi-select bar) that names the shared cause and count.
  const buttons = [...host.querySelectorAll("button, [role=button]")].filter((b) => !b.closest("[data-session-id]"));
  const control = buttons.find((b) => /unresponsive/i.test(text(b)) && /\b6\b/.test(text(b)))
    ?? buttons.find((b) => /\b6\b/.test(text(b)) && /unresponsive/i.test(text(b.parentElement?.parentElement ?? b)));
  expect(control, "no visible group control naming 'Unresponsive' and the count 6 outside the session cards").toBeDefined();

  await act(async () => { (control as HTMLElement).click(); });
  // The standard confirm step, if it asks.
  const confirm = [...document.querySelectorAll("[role=dialog] button, [role=alertdialog] button")]
    .find((b) => /stash|clear|confirm|close|dismiss/i.test(b.textContent ?? "") && !/cancel/i.test(b.textContent ?? ""));
  if (confirm) await act(async () => { (confirm as HTMLElement).click(); });

  const s = useInboxStore.getState().sessions as Record<string, any>;
  // All six go to Stashed: undoable, never killed or closed.
  for (const sid of STUCK) {
    expect(s[sid].inbox_stashed_at, `${s[sid].title} was not stashed`).toBeTruthy();
    expect(s[sid].inbox_killed_at ?? null).toBeNull();
  }
  // The other failure and the ask stay where they were.
  for (const sid of [LIMITED, ASKING]) {
    expect(s[sid].inbox_stashed_at ?? null).toBeNull();
    expect(s[sid].inbox_dismissed_at ?? null).toBeNull();
  }

  await act(async () => root.unmount());
  host.remove();
});

test("a lone Unresponsive row gets no group control", async () => {
  const lone = STUCK[0];
  useInboxStore.setState({ sessions: { [lone]: unresponsive(lone, TITLES[0]) } } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ThemeContext.Provider value={MODERN}>
      <MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>
    </ThemeContext.Provider>,
  ));
  expect(host.querySelector(`[data-session-id="${lone}"]`)).not.toBeNull();
  const buttons = [...host.querySelectorAll("button, [role=button]")].filter((b) => !b.closest("[data-session-id]"));
  expect(buttons.find((b) => /unresponsive/i.test(text(b)))).toBeUndefined();
  await act(async () => root.unmount());
  host.remove();
});
