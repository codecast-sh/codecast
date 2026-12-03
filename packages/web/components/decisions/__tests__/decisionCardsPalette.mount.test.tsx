// ct-105328: on the Decisions page in Cards mode the cards are drawn by
// DecisionQueueList, while the list behind them stays hidden. The header's
// command palette button must act on what the person sees: either the top
// card shown, or no target at all (the global palette). It must never open
// the actions palette over a decision whose card is not on screen, which is
// what left a person clicking a palette line that went nowhere (rp-34946).
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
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

let search = new URLSearchParams("tab=team");
const pushed: string[] = [];
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (u: string) => pushed.push(u), replace: (u: string) => { pushed.push(u); search = new URLSearchParams(u.split("?")[1] ?? ""); } }),
  useSearchParams: () => search, usePathname: () => "/decisions", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionsList } = await import("../DecisionsPage");
const { MemoryRouter } = await import("react-router");

const NOW = Date.now();
const H = 3_600_000;
const WS = "team:t1";
const dec = (id: string, over: Record<string, unknown> = {}) => ({
  _id: id, short_id: `sd-${id.slice(1)}`, conversation_id: "c1", session_id: "s1", question: `Question ${id}`, options: [{ label: "Ship" }, { label: "Hold" }],
  blocking: true, status: "pending", created_at: NOW - H, in_queue: false, team_workspace: WS, category: "scope", ...over,
});
// d1 and d2 are flows' decisions (a run asked them about a problem), d3 and d4 sessions' questions.
const flow = (over: Record<string, unknown>) => ({ workflow_run_id: "r1", task_id: "t9", gate_node_id: "decide", team_workspace: undefined, line_workspace: WS, ...over });
const fixture = () => ({
  d1: dec("d1", flow({ holder: { kind: "user", id: "u2" }, problem_severity: 9, problem_findings: 12, problem_reach: 3 })),
  d2: dec("d2", flow({ asked_user_ids: [] })),
  d3: dec("d3", { holder: { kind: "user", id: "u1" }, in_queue: true, created_at: NOW - 30 * H }),
  d4: dec("d4", { holder: { kind: "user", id: "u2" }, blocking: false, category: "approach" }),
});
const savedViews: any[] = [];
beforeEach(() => {
  search = new URLSearchParams("tab=team");
  pushed.length = 0;
  savedViews.length = 0;
  // The store's own decision actions (another file in a run may have stubbed them): the palette's paint is theirs.
  const real = useInboxStore.getInitialState();
  useInboxStore.setState({
    passDecision: real.passDecision, unassignDecision: real.unassignDecision, escalateDecision: real.escalateDecision, answerDecision: real.answerDecision,
    currentUser: { _id: "u1", name: "Me" },
    ...withTeamRoster([{ _id: "u1", name: "Me" }, { _id: "u2", name: "Sam" }, { _id: "u3", name: "Jo" }], { team: "t1", clientState: { ...useInboxStore.getState().clientState, ui: {} } }),
    projects: {}, tasks: {}, savedViews: {},
    sessionDecisions: fixture(),
    createSavedView: (opts: any) => savedViews.push(opts),
  } as any);
});
const host = document.createElement("div");
document.body.appendChild(host);

test("in Cards mode the header's palette button acts on the top card shown, or on nothing", async () => {
  search = new URLSearchParams("tab=mine&mode=cards");
  const st = useInboxStore.getState().sessionDecisions as any;
  // Three decisions the viewer holds; the list behind the cards orders them
  // differently from the card queue.
  useInboxStore.setState({ sessionDecisions: {
    ...st,
    d5: dec("d5", { holder: { kind: "user", id: "u1" }, blocking: false, category: "approach", created_at: NOW - 60_000, question: "Newest advisory ask" }),
    d6: dec("d6", { holder: { kind: "user", id: "u1" }, created_at: NOW - 50 * H, question: "Oldest blocking ask" }),
  } } as any);
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><DecisionsList /></MemoryRouter>); });
  const cards = [...host.querySelectorAll<HTMLElement>("[data-decision-card]")].map((c) => c.dataset.decisionCard);
  expect(cards.length).toBeGreaterThan(0);
  const button = host.querySelector<HTMLButtonElement>("button[title='Command palette']")!;
  await act(async () => { button.click(); });
  const palette = useInboxStore.getState().palette;
  const targets = (palette.targets ?? []).map((t: any) => t.short_id);
  // Either the global palette (no targets) or exactly the top card.
  expect({ cards, targets: targets.length === 0 ? [] : targets }).toEqual({ cards, targets: targets.length === 0 ? [] : [cards[0]] });
  await act(async () => root.unmount());
});
