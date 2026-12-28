// ct-102651: after a person answers a decision, its page's Next decision
// button must open a decision still waiting on them, never a settled one, and
// say "No decisions waiting" when nothing waits. The Decisions list the page
// was opened from publishes an order that can hold answered and resolved rows
// (the report: sd-5034 answered, Next opened sd-4346, resolved four days
// earlier, at 1 of 393 with the sidebar badge at 0). The ‹ › pager keeps
// walking that whole list; only the Next decision button is about waiting.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-1" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, Event: dom.window.Event,
  localStorage: dom.window.localStorage, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true, CSS: { escape: (s: string) => s }, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const navigated: string[] = [];
// What the page's address holds: opened from the queue, unless a test says otherwise.
let address = "in=queue";
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (href: string) => { navigated.push(href); }, replace: (href: string) => { navigated.push(href); } }),
  useSearchParams: () => new URLSearchParams(address), usePathname: () => "/decisions/sd-1", useShellPathname: () => "/decisions/sd-1", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

// The sidebar's queue: what waits on the viewer. The answered decision has left it.
let queue: any[] = [];
const realQueue = { ...(await import("../../../hooks/useDecisionQueue")) };
mock.module("../../../hooks/useDecisionQueue", () => ({ ...realQueue, useDecisionQueue: () => queue }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { publishDecisionOrder } = await import("../../../lib/decisions/decisionSet");
const { DecisionDocument } = await import("../DecisionDocument");
const { MemoryRouter } = await import("react-router");

const NOW = Date.now();
const DAY = 86_400_000;
const dec = (n: number, over: Record<string, unknown> = {}) => ({
  _id: `d${n}`, short_id: `sd-${n}`, conversation_id: `c${n}`, session_id: `s${n}`, question: `Question ${n}?`,
  options: [{ label: `Yes ${n}` }, { label: `No ${n}` }], blocking: true, status: "pending", created_at: NOW - 60_000, ...over,
});
const waiting = (n: number) => ({ key: `decide:d${n}`, source: "decide", conversationId: `c${n}`, decisionId: `d${n}`, shortId: `sd-${n}`, question: `Question ${n}?`, options: [], blocking: true, createdAt: NOW - 60_000 });

beforeEach(() => {
  navigated.length = 0;
  address = "in=queue";
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" }, tasks: {}, decisionStacks: {}, decisionDetails: {},
    sessionDecisions: {
      // Just answered by the viewer.
      d1: dec(1, { status: "answered", answer_index: 0, resolved_at: NOW - 1_000 }),
      // Settled four days ago; the list's next row after d1.
      d2: dec(2, { status: "answered", answer_index: 1, created_at: NOW - 4 * DAY, resolved_at: NOW - 4 * DAY }),
      // Still waiting on the viewer.
      d3: dec(3),
      d9: dec(9),
    },
  } as any);
  // The Decisions list ("All") the page was opened from: settled rows included.
  publishDecisionOrder(["sd-1", "sd-2", "sd-9"]);
});

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><DecisionDocument id="d1" /></MemoryRouter>); });
  return { host, unmount: () => act(async () => root.unmount()) };
}
const nextButton = (host: Element) => host.querySelector("[data-decision-next-decision]") as HTMLButtonElement | null;

test("Next decision opens the decision still waiting, skipping a settled list neighbour", async () => {
  queue = [waiting(9)];
  const { host, unmount } = await mount();
  const btn = nextButton(host);
  expect(btn).not.toBeNull();
  expect(btn!.disabled).toBe(false);
  await act(async () => { btn!.click(); });
  expect(navigated).toEqual(["/decisions/sd-9?in=queue"]);
  await unmount();
}, 30_000);

test("a waiting list neighbour still opens next, so working down a list keeps its order", async () => {
  publishDecisionOrder(["sd-1", "sd-3", "sd-9"]);
  queue = [waiting(9), waiting(3)];
  const { host, unmount } = await mount();
  await act(async () => { nextButton(host)!.click(); });
  expect(navigated).toEqual(["/decisions/sd-3?in=queue"]);
  await unmount();
}, 30_000);

test("a session waiting on a permission prompt is still next: the button opens that session", async () => {
  queue = [{ key: "permission:c50", source: "permission", conversationId: "c50", question: "Allow Bash?", options: [], blocking: true, createdAt: NOW - 60_000 }];
  const { host, unmount } = await mount();
  const btn = nextButton(host);
  expect(btn!.disabled).toBe(false);
  expect(btn!.textContent).toContain("Next decision");
  await act(async () => { btn!.click(); });
  expect(navigated).toEqual(["/conversation/c50"]);
  await unmount();
}, 30_000);

test("with nothing waiting, the button says so instead of opening settled history", async () => {
  queue = [];
  const { host, unmount } = await mount();
  const btn = nextButton(host);
  expect(btn).not.toBeNull();
  expect(btn!.textContent).toContain("No decisions waiting");
  expect(btn!.disabled).toBe(true);
  await unmount();
}, 30_000);

test("N opens the waiting decision, and does nothing while typing, held down, with a modifier, or with nothing waiting", async () => {
  queue = [waiting(9)];
  const { host, unmount } = await mount();
  expect(nextButton(host)!.querySelector("kbd")!.textContent).toBe("N");
  const input = host.appendChild(document.createElement("input"));
  const press = (init: KeyboardEventInit, target: EventTarget = window) =>
    act(async () => { target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "n", bubbles: true, ...init })); });
  await press({}, input);
  await press({ repeat: true });
  await press({ metaKey: true });
  await press({ key: "N", shiftKey: true });
  expect(navigated).toEqual([]);
  await press({});
  expect(navigated).toEqual(["/decisions/sd-9?in=queue"]);
  // Caps Lock sends "N" without shift.
  await press({ key: "N" });
  expect(navigated).toEqual(["/decisions/sd-9?in=queue", "/decisions/sd-9?in=queue"]);
  await unmount();

  queue = [];
  const empty = await mount();
  expect(nextButton(empty.host)!.querySelector("kbd")).toBeNull();
  navigated.length = 0;
  await press({});
  expect(navigated).toEqual([]);
  await empty.unmount();
}, 30_000);

const press = (key: string) => act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key })); });

test("a decision opened alone leads nowhere else: no pager, no next, and the keys do nothing", async () => {
  address = "";
  queue = [waiting(9), waiting(3)];
  const { host, unmount } = await mount();
  expect(host.textContent).toContain("Question 1?");
  expect(host.querySelector("[data-decision-pager]")).toBeNull();
  expect(nextButton(host)).toBeNull();
  expect(host.querySelector("[data-decision-next-session]")).not.toBeNull();
  await press("n");
  await press("ArrowRight");
  expect(navigated).toEqual([]);
  await unmount();
}, 30_000);

test("a set stays inside itself: next is its own next open decision, never the queue's", async () => {
  address = "set=sd-3,sd-1,sd-2";
  queue = [waiting(9)];
  const { host, unmount } = await mount();
  expect(host.querySelector("[data-decision-pager]")!.getAttribute("data-decision-pager")).toBe("2/3");
  // sd-2 after it is settled, so next comes round to sd-3.
  await act(async () => { nextButton(host)!.click(); });
  expect(navigated).toEqual(["/decisions/sd-3?set=sd-3,sd-1,sd-2"]);
  await unmount();
}, 30_000);

test("a set with nothing left open says so while the queue still waits", async () => {
  address = "set=sd-1,sd-2";
  queue = [waiting(9)];
  const { host, unmount } = await mount();
  expect(nextButton(host)!.disabled).toBe(true);
  expect(nextButton(host)!.textContent).toContain("All answered");
  await unmount();
}, 30_000);
