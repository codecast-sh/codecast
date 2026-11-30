// ct-103568: collapsing a section whose only card is the open session must
// change what the reader sees. With the peek, the card stays drawn under the
// header, so the press looked broken apart from the chevron and people pressed
// again. Pressing the header must change something beyond the chevron's turn
// (and the peek's faint dashed edge, which already proved too quiet).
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

const NOW = Date.now();
const id = (tag: string) => tag.padEnd(32, "0");
const A = id("alpha");
const B = id("bravo");

const row = (_id: string, title: string) => ({
  _id, title, session_id: `s-${_id.slice(0, 6)}`, user_id: "me", owned_by_me: true, status: "active",
  started_at: NOW - 3_600_000, updated_at: NOW - 60_000, last_heartbeat: NOW - 1_000, message_count: 12,
  is_idle: true, agent_status: "idle", project_path: "/src/project",
});

// Every status section collapsed, so whichever one files the two sessions is closed.
const ALL_COLLAPSED = { questions: true, pinned: true, new: true, needs_input: true, done: true, working: true, dormant: true, stopped: true };

beforeEach(() => {
  document.body.innerHTML = "";
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: { [A]: row(A, "Alpha"), [B]: row(B, "Bravo") },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    agentTasks: {},
    collapsedSections: { ...ALL_COLLAPSED },
    currentUser: { _id: "me", name: "Ashot" },
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
});

const cardOf = (host: HTMLElement, sessionId: string) => host.querySelector(`[data-session-id="${sessionId}"]`);

// The section as a reader sees it, with the chevron's turn, aria toggle state
// and the peek mark taken out: what differs past those is a visible change.
const seen = (section: Element) => {
  const clone = section.cloneNode(true) as Element;
  clone.querySelectorAll("svg").forEach((svg) => svg.setAttribute("class", (svg.getAttribute("class") ?? "").replace(/-?rotate-\S+/g, "").trim()));
  clone.querySelectorAll("[aria-expanded]").forEach((el) => el.removeAttribute("aria-expanded"));
  clone.querySelectorAll("[aria-label]").forEach((el) => el.setAttribute("aria-label", (el.getAttribute("aria-label") ?? "").replace(/^(Show|Hide) /, "")));
  [clone, ...clone.querySelectorAll(".inbox-peek")].forEach((el) => el.classList?.remove("inbox-peek"));
  return clone.outerHTML;
};

test("collapsing a section whose only card is the open session changes more than the chevron", async () => {
  useInboxStore.setState({ sessions: { [A]: row(A, "Alpha") }, collapsedSections: {} } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={A} /></MemoryRouter>));

  const header = [...host.querySelectorAll("[data-inbox-section]")]
    .find((el) => el.parentElement?.querySelector(`[data-session-id="${A}"]`)) as HTMLElement | undefined;
  expect(header).toBeDefined();
  const key = header!.getAttribute("data-inbox-section")!;
  const sectionOf = () => host.querySelector(`[data-inbox-section="${key}"]`)!.parentElement!;
  const toggle = (header!.tagName === "BUTTON" ? header : header!.querySelector("button")) as HTMLButtonElement;
  const open = seen(sectionOf());

  await act(async () => { toggle.click(); });
  expect(useInboxStore.getState().collapsedSections[key]).toBe(true);
  const closed = seen(sectionOf());

  expect(closed).not.toBe(open);

  await act(async () => root.unmount());
  host.remove();
});
