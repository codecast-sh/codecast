import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-105558: once an answer starts or wakes agents, the bar at the bottom of
// the decision page (DecisionNext) names each of them with its live state, and
// one click opens that session. Here the answer woke the asking session, which
// is now working: the bar must name it and say so, not only offer an unnamed
// "Open the session" beside "No decisions waiting".
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/d-started" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLAnchorElement: dom.window.HTMLAnchorElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  Event: dom.window.Event,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} };

// Every way a fix might open a session is recorded: the shared open path, a router push, a link's href.
const opened: string[] = [];
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => Object.assign(async () => null, { withOptimisticUpdate: () => async () => null }),
  useAction: () => async () => null,
  useConvex: () => ({ query: async () => null, mutation: async () => null, action: async () => null }),
}));
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...realNav,
  useRouter: () => ({ push: (p: string) => opened.push(p), replace: (p: string) => opened.push(p), prefetch() {}, back() {}, forward() {}, refresh() {} }),
  usePathname: () => "/decisions/d-started",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));
const realOpen = { ...(await import("../../../hooks/useOpenSession")) };
mock.module("../../../hooks/useOpenSession", () => ({ ...realOpen, useOpenSession: () => (id: string) => opened.push(id) }));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const ME = "u-me";
const ASKER = "c-asker";
const TITLE = "Fix the login race";
const now = Date.now();

test("a settled decision's bar names the agent its answer woke, with its live state, and opens it in one click", async () => {
  const decision: any = {
    _id: "d-started", short_id: "dc-1", conversation_id: ASKER, session_id: "s-asker",
    question: "Gate the runs or leave the load?", options: [{ label: "Gate the runs" }, { label: "Leave the load" }],
    kind: "single", blocking: true, status: "answered", answer_index: 0, answered_by: ME,
    created_at: now - 120_000, resolved_at: now - 5_000, user_id: ME, workspace: `user:${ME}`,
  };
  const session: any = {
    _id: ASKER, session_id: "s-asker", title: TITLE, short_title: TITLE, status: "active",
    user_id: ME, workspace: `user:${ME}`, agent_type: "claude_code",
    is_idle: false, has_pending: false, is_connected: true, agent_status: "working",
    thread_state: "Gating the runs", thread_state_status: "working", thread_state_at: now - 2_000,
    updated_at: now - 1_000, started_at: now - 600_000, last_heartbeat: now - 1_000, message_count: 12,
  };
  const st = useInboxStore.getState() as any;
  useInboxStore.setState({
    currentUser: { ...(st.currentUser ?? {}), _id: ME, name: "Me" },
    sessionDecisions: { ...st.sessionDecisions, [decision._id]: decision },
    sessions: { ...st.sessions, [ASKER]: session },
  } as any);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<MemoryRouter initialEntries={["/decisions/d-started"]}><DecisionDocument id={decision._id} pager={false} /></MemoryRouter>));

  const bar = container.querySelector("[data-decision-next]") as HTMLElement | null;
  expect(bar).not.toBeNull();
  const text = bar!.textContent ?? "";
  // The started agent is named in the bar, with its live state.
  expect(text).toContain(TITLE);
  expect(text).toMatch(/working/i);

  // One click on that entry opens that session, not another page.
  const entry = Array.from(bar!.querySelectorAll("a, button")).find((el) => el.textContent?.includes(TITLE)) as HTMLElement | undefined;
  expect(entry).toBeDefined();
  const href = entry!.getAttribute("href");
  if (href) opened.push(href);
  await act(() => { entry!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
  expect(opened.some((o) => o.includes(ASKER))).toBe(true);

  await act(() => root.unmount());
}, 60_000);
