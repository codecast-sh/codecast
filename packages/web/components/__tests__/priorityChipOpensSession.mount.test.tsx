// ct-102654: a click on the priority chip of a session card opens that
// session, not the priority's page. Going from a priority to its session used
// to take a detour: the chip linked to /priorities/<id>, where the person had
// to pick the session out of a list (once opening the wrong one first). The
// priority's page stays one step away through the hover card's Open button.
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
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// Only the transports are faked; the panel, the cards, the hooks and the
// store are real.
const { getFunctionName } = await import("convex/server");
const asked: string[] = [];
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  // Records each query the panel subscribes to, by name.
  useQueries: (reqs: Record<string, { query: unknown }>) => {
    for (const r of Object.values(reqs ?? {})) {
      try { asked.push(getFunctionName(r.query as never)); } catch {}
    }
    return {};
  },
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
const FIRST = id("first");
const OTHER = id("other");

function row(_id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    _id, session_id: `s-${_id.slice(0, 6)}`, user_id: "me", owned_by_me: true, status: "active", title,
    started_at: NOW - 3_600_000, updated_at: NOW - 60_000, last_heartbeat: NOW - 1_000, message_count: 12,
    is_connected: true, is_idle: true, agent_status: "idle", project_path: "/src/project", session_error: null,
    ...extra,
  };
}

const priority = (_id: string, ai_rank: number) => ({
  _id, short_id: _id, title: _id, ai_rank, person_pos: null, workspace: "team:t1", last_active_at: 0, user_id: "me", status: "active",
  steps: [{ key: "s1", title: "One", tier: "critical", tier_set_by: "pass", refs: [], done: false }],
});

test("a plain click on a session card's priority chip opens that session, not the priority page", async () => {
  __resetInboxPlacementCacheForTests();
  const rows = [
    row(OTHER, "Another session on the same priority", { priority_id: "p1", priority_step_key: "s1" }),
    row(FIRST, "Reply to the complaint", { priority_id: "p1", priority_step_key: "s1" }),
  ];
  useInboxStore.setState({
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    priorities: { p1: priority("p1", 1) },
    priorityRanks: {},
    conversations: {}, pending: {}, pendingMessages: {}, sessionDecisions: {},
    currentUser: { _id: "me", name: "Jason" },
    teams: [{ _id: "t1", name: "Team", role: "admin", features: { priorities: true } }],
    clientState: { ui: { inbox_scope: "mine", show_old: true, inbox_view_mode: "grouped", active_team_id: "t1" } },
  } as any);
  const opened: string[] = [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/inbox"]}>
      <SessionListPanel activeSessionId={null} onSessionSelect={(sid: string) => opened.push(sid)} />
    </MemoryRouter>,
  ));
  const a = host.querySelector(`[data-session-id="${FIRST}"] [data-priority-rank] a`) as HTMLAnchorElement | null;
  expect(a).not.toBeNull();
  const click = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => { a!.dispatchEvent(click); });
  // The browser would follow the anchor unless the click was taken over.
  const followsTo = click.defaultPrevented ? null : a!.getAttribute("href");
  expect({ opened, followsTo: followsTo?.startsWith("/priorities") ? followsTo : null })
    .toEqual({ opened: [FIRST], followsTo: null });
  await act(async () => root.unmount());
  host.remove();
});
