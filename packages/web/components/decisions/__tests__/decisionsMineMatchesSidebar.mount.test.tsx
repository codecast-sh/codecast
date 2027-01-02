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
const pushed: string[] = [];
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (u: string) => { pushed.push(u); }, replace: (u: string) => { search = new URLSearchParams(u.split("?")[1] ?? ""); } }),
  useSearchParams: () => search, usePathname: () => "/decisions", useShellPathname: () => "/decisions", useParams: () => ({}),
}));
const { getFunctionName } = await import("convex/server");
// A workspace nobody has answered a decision in: the live team feed and the older pages both answer with nothing.
const NO_ANSWERS = { rows: [], capped: false };
const client = {
  query: async (fn: any) => (getFunctionName(fn) === "decisionTeamList:listAnsweredPage" ? { page: [], isDone: true, continueCursor: "" } : null),
  mutation: async () => null,
};
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }), useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => client }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: (fn: any, args: any) => ({ data: args !== "skip" && getFunctionName(fn) === "decisionTeamList:listForTeam" ? NO_ANSWERS : undefined }) }));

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

// An authored `cast decide` ask of the viewer, blocking, in their queue: what both lists held before.
const authored = {
  _id: "d1", short_id: "sd-1", conversation_id: "c1", session_id: "s1", user_id: ME, asked_user_ids: [ME], in_queue: true,
  question: "Ship the migration tonight?", options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW - 120_000,
};
const ask = (id: string, over: Record<string, any>) => ({ ...authored, _id: id, short_id: `sd-${id}`, conversation_id: `c-${id}`, question: `Question ${id}?`, ...over });
// Each authored row where who owns it (passed to, held by, first asked) and whether it waits in the viewer's queue
// part ways: Mine once read the first and the sidebar the second, so these said "Decisions 1" beside "Nothing waits
// on you", or the other way round.
const fixtures: Array<[string, Record<string, any>, Record<string, any>, number]> = [
  ["one authored decision only", { [authored._id]: authored }, {}, 1],
  ["one terminal ask only", {}, { [asking._id]: asking }, 1],
  ["one of each", { [authored._id]: authored }, { [asking._id]: asking }, 2],
  ["a blocking ask of a teammate and me", { m: ask("m", { asked_user_ids: ["u2", ME] }) }, {}, 1],
  ["a blocking ask a role holds", { r: ask("r", { holder: { kind: "role", id: "r1" } }) }, {}, 1],
  ["an advisory ask of me", { a: ask("a", { blocking: false }) }, {}, 0],
  ["an ask I passed to a teammate", { p: ask("p", { passed_to: { kind: "user", id: "u2" }, in_queue: false }) }, {}, 0],
  ["a trial ask in my queue", { t: ask("t", { trial: true }) }, {}, 1],
  ["one I parked", { k: ask("k", { in_queue: false, snoozed_until: NOW + 86_400_000 }) }, {}, 0],
];
for (const [name, sessionDecisions, sessions, count] of fixtures) {
  test(`the sidebar's count equals Mine's count and rows: ${name}`, async () => {
    useInboxStore.setState({ sessionDecisions, sessions } as any);
    const root = createRoot(host);
    await act(async () => { root.render(<><SidebarCount /><DecisionsList /></>); });
    const sidebar = Number(host.querySelector("[data-sidebar-decisions]")?.textContent);
    const mineTab = [...host.querySelectorAll("[data-list-tabs] button")].find((b) => b.textContent?.startsWith("Mine"))?.textContent;
    expect({ sidebar, mineTab, rows: host.querySelectorAll("[data-decision-row]").length, saysNothingWaits: (host.textContent ?? "").includes("Nothing waits on you") })
      .toEqual({ sidebar: count, mineTab: count ? `Mine${count}` : "Mine", rows: count, saysNothingWaits: count === 0 });
    await act(async () => root.unmount());
  });
}

test("replay rp-40237: Answered shows its own empty state, and Mine still holds the sidebar's 1", async () => {
  const root = createRoot(host);
  await act(async () => { root.render(<><SidebarCount /><DecisionsList /></>); });
  const tab = (name: string) => [...host.querySelectorAll("[data-list-tabs] button")].find((b) => b.textContent?.startsWith(name)) as HTMLElement;
  await act(async () => { tab("Answered").click(); });
  expect({ answeredEmpty: !!host.querySelector("[data-answered-feed-empty]"), sidebar: host.querySelector("[data-sidebar-decisions]")?.textContent })
    .toEqual({ answeredEmpty: true, sidebar: "1" });
  await act(async () => { tab("Mine").click(); });
  expect({ mineTab: tab("Mine").textContent, rows: host.querySelectorAll("[data-decision-row]").length, listsTheSession: (host.textContent ?? "").includes(asking.title) })
    .toEqual({ mineTab: "Mine1", rows: 1, listsTheSession: true });
  await act(async () => root.unmount());
});

test("the terminal ask's row opens its waiting session", async () => {
  pushed.length = 0;
  const root = createRoot(host);
  await act(async () => { root.render(<DecisionsList />); });
  const row = host.querySelector("[data-decision-terminal]")?.closest("[data-decision-row]") as HTMLElement | null;
  expect(row).not.toBeNull();
  await act(async () => { row!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  expect(pushed).toEqual([`/conversation/${asking._id}`]);
  await act(async () => root.unmount());
});
