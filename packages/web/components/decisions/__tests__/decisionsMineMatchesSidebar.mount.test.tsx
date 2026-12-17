// ct-113731: the sidebar's Decisions count (useDecisionQueue) counts a session
// parked on a terminal question, but the Decisions page's Mine list read only
// `cast decide` rows, so it said "Nothing waits on you" beside "Decisions 1"
// and the person clicked through every tab (Answered three times) hunting for
// the 1. Mine must show what the sidebar counts.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { withTeamRoster } from "../../../test-helpers/teamRoster";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, Event: dom.window.Event,
  localStorage: dom.window.localStorage, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true, CSS: { escape: (s: string) => s }, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
});
Object.defineProperties(dom.window.HTMLElement.prototype, {
  offsetHeight: { get() { return this.hasAttribute("data-index") ? 40 : 4000; } },
  offsetWidth: { get: () => 1200 },
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

let search = new URLSearchParams("tab=mine");
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: (u: string) => { search = new URLSearchParams(u.split("?")[1] ?? ""); } }),
  useSearchParams: () => search, usePathname: () => "/decisions", useShellPathname: () => "/decisions", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { useDecisionQueue } = await import("../../../hooks/useDecisionQueue");
const { DecisionsList } = await import("../DecisionsPage");

const NOW = Date.now();
const ME = "u1";
// A Claude Code session of the viewer's, parked on a terminal question (AskUserQuestion): no `cast decide` row.
const asking = {
  _id: "c9", session_id: "s9", user_id: ME, agent_type: "claude_code", agent_status: "idle", is_idle: true,
  has_pending: false, message_count: 3, updated_at: NOW - 60_000, agent_status_updated_at: NOW - 60_000,
  last_role_is_user: false, title: "Pick a migration strategy", awaiting_input: true,
};

beforeEach(() => {
  search = new URLSearchParams("tab=mine");
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" },
    ...withTeamRoster([{ _id: ME, name: "Me" }], { team: "t1", clientState: { ...useInboxStore.getState().clientState, ui: {} } }),
    projects: {}, tasks: {}, savedViews: {}, questionResolutions: {},
    sessionDecisions: {},
    sessions: { [asking._id]: asking },
  } as any);
});

const host = document.createElement("div");
document.body.appendChild(host);
// What the sidebar's Decisions entry reads (Sidebar.tsx: useDecisionQueue().length).
function SidebarCount() {
  return <span data-sidebar-decisions>{useDecisionQueue().length}</span>;
}

test("Mine shows the terminal ask the sidebar counts, instead of 'Nothing waits on you' beside 'Decisions 1'", async () => {
  const root = createRoot(host);
  await act(async () => { root.render(<><SidebarCount /><DecisionsList /></>); });
  const sidebar = Number(host.querySelector("[data-sidebar-decisions]")?.textContent);
  expect(sidebar).toBe(1);
  const mineTab = [...host.querySelectorAll("[data-list-tabs] button")].find((b) => b.textContent?.startsWith("Mine"))?.textContent;
  const list = host.querySelector("[data-list-scroll]")?.parentElement?.textContent ?? host.textContent ?? "";
  // One reading of what the person saw: the sidebar's count, Mine's own count, and whether Mine called itself empty.
  expect({ sidebar, mineTab, saysNothingWaits: list.includes("Nothing waits on you"), listsTheSession: list.includes(asking.title) })
    .toEqual({ sidebar: 1, mineTab: "Mine1", saysNothingWaits: false, listsTheSession: true });
  await act(async () => root.unmount());
});
