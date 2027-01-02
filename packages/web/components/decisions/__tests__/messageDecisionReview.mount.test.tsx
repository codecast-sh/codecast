import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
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

const pushed: string[] = [];
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: (href: string) => { pushed.push(href); }, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(), usePathname: () => "/inbox", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
const asked = new Set<string>();
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: (_q: unknown, args: any) => { if (args?.decision_id) asked.add(args.decision_id); return { data: undefined }; } }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { MessageDecisionReview } = await import("../MessageDecisionReview");
const { startReview } = await import("../../../lib/decisions/startReview");
const { MemoryRouter } = await import("react-router");

const NOW = Date.now();
const dec = (n: number, over: Record<string, unknown> = {}) => ({
  _id: `d${n}`, short_id: `sd-${n}`, conversation_id: "c1", session_id: "s1", question: `Question ${n}?`,
  options: [{ label: `Yes ${n}` }, { label: `No ${n}` }], blocking: true, status: "pending", created_at: NOW - 60_000, ...over,
});
beforeEach(() => {
  pushed.length = 0;
  asked.clear();
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" }, tasks: {}, decisionStacks: {}, decisionDetails: {},
    // d4 was asked of somebody else and d5 is answered: both still belong to the message's set.
    sessionDecisions: { d1: dec(1), d2: dec(2), d3: dec(3), d4: dec(4, { asked_user_ids: ["u2"], in_queue: false }), d5: dec(5, { status: "answered" }) },
  } as any);
});

async function mount(content: string, conversationId?: string) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><MessageDecisionReview content={content} conversationId={conversationId} messageId="m1" /></MemoryRouter>); });
  return { host, unmount: () => act(async () => root.unmount()) };
}
const button = (host: Element, text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text);
// What stays at the bottom of the transcript while the card scrolls.
const dock = (host: Element) => host.querySelector("[data-decision-card] > [data-decision-dock]")?.textContent;

const tabs = (host: Element) => [...host.querySelectorAll('[role="tab"]')].map((b) => b.textContent);
const cards = (host: Element) => [...host.querySelectorAll("[data-decision-card]")].map((c) => c.getAttribute("data-decision-card"));
const pick = (host: Element, id: string) => act(async () => {
  host.querySelector(`[data-decision-tab="${id}"]`)!.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
});
const go = async (host: Element) => {
  await act(async () => { button(host, "Go through them")!.click(); });
  expect(pushed).toEqual([]);
  expect(button(host, "Collapse")?.getAttribute("aria-expanded")).toBe("true");
};

test("counts every named open decision and opens them inline as tabs, in the message's order", async () => {
  const { host, unmount } = await mount("Fix cards: sd-4, @[Question 3 sd-3], sd-5, sd-1 and sd-2. Then sd-1 again; ct-9 is a task.");
  expect(host.textContent).toContain("4 open decisions");
  expect(host.textContent).toContain("3 asked of you");
  expect(host.textContent).toContain("1 answered");
  // The same open ones, as a page that holds only them.
  expect(host.querySelector("[data-message-decision-page]")!.getAttribute("href")).toBe("/decisions/sd-4?set=sd-4,sd-3,sd-1,sd-2");
  await go(host);
  expect(tabs(host)).toEqual(["Question 4?", "Question 3?", "Question 1?", "Question 2?"]);
  // One card at a time, the first one open.
  expect(cards(host)).toEqual(["sd-4"]);
  await pick(host, "sd-1");
  expect(cards(host)).toEqual(["sd-1"]);
  expect(host.textContent).not.toContain("Question 5");
  await act(async () => { button(host, "Collapse")!.click(); });
  expect(host.textContent).not.toContain("Question 3");
  await unmount();
});

test("an open review holds its choices in the dock, and its page link and Collapse beside the tabs", async () => {
  const { host, unmount } = await mount("Review sd-1 and sd-3.");
  await go(host);
  expect(dock(host)).toMatch(/Yes 1.*No 1/s);
  const strip = host.querySelector("[data-decision-strip]")!;
  expect(strip.querySelectorAll('[role="tab"]').length).toBe(2);
  expect(strip.querySelector("[data-message-decision-page]")!.getAttribute("href")).toBe("/decisions/sd-1?set=sd-1,sd-3");
  expect(strip.contains(button(host, "Collapse")!)).toBe(true);
  expect(host.textContent).not.toContain("open decisions");
  await unmount();
});

test("a review starts under the pinned prompt, and a tab picked deep in a card goes back up to it", () => {
  const pane = document.body.appendChild(document.createElement("div"));
  pane.style.overflowY = "auto";
  pane.style.setProperty("--conv-sticky-h", "36px");
  const review = pane.appendChild(document.createElement("div"));
  let at = 900; // the review's top in the pane's content
  review.getBoundingClientRect = () => ({ top: at - pane.scrollTop }) as DOMRect;
  startReview(review, true)?.();
  expect(pane.scrollTop).toBe(0); // its top already shows: picking a tab moves nothing
  startReview(review)?.();
  expect(pane.scrollTop).toBe(860);
  pane.scrollTop = 2400;
  startReview(review, true)?.();
  expect(pane.scrollTop).toBe(860);
  pane.remove();
});

test("decisions all asked of someone else still get the bar", async () => {
  useInboxStore.setState({ sessionDecisions: { d6: dec(6, { asked_user_ids: ["u2"], in_queue: false }), d7: dec(7, { asked_user_ids: ["u2"], in_queue: false }) } } as any);
  const { host, unmount } = await mount("Waiting on Jason: sd-6 and sd-7.");
  expect(host.textContent).toContain("2 open decisions");
  expect(host.textContent).toContain("0 asked of you");
  await go(host);
  expect(host.textContent).toMatch(/Question 6.*Question 7/s);
  await unmount();
});

test("no bar once every named decision is answered", async () => {
  useInboxStore.setState({ sessionDecisions: { d1: dec(1, { status: "answered" }), d2: dec(2, { status: "answered" }) } } as any);
  const { host, unmount } = await mount("Fix cards: sd-1 and sd-2.");
  expect(host.textContent).toBe("");
  await unmount();
});

test("one named decision gets no bar", async () => {
  const { host, unmount } = await mount("Only sd-1 is open, and ct-4 is a task.");
  expect(host.textContent).toBe("");
  await unmount();
});

test("a named decision outside the viewer's queue counts once its page row arrives", async () => {
  useInboxStore.setState({ sessionDecisions: { d8: dec(8) } } as any);
  const { host, unmount } = await mount("Waiting on you: sd-9: I recommend Ship. sd-8: I recommend Ship.");
  expect(host.textContent).toBe("");
  await act(async () => { useInboxStore.setState({ decisionDetails: { d9: { _id: "d9", decision: dec(9), asked_users: [{ _id: "u1", name: "Me" }] } } } as any); });
  expect(host.textContent).toContain("2 open decisions");
  await go(host);
  expect(host.textContent).toMatch(/Question 9.*Question 8/s);
  await unmount();
});

const card = (host: Element, id: string) => host.querySelector(`[data-decision-card="${id}"]`);
const chip = (host: Element, id: string) => card(host, id)?.querySelector("[data-decision-asked-of]")?.textContent;
const settle = (n: number, over: Record<string, unknown> = {}) => act(async () => {
  useInboxStore.setState({ sessionDecisions: { ...useInboxStore.getState().sessionDecisions, [`d${n}`]: dec(n, { status: "answered", answer_index: 0, ...over }) } } as any);
});

test("a card says whose question it is, and loads the names a list row lacks", async () => {
  const { host, unmount } = await mount("Review sd-4 and sd-1.");
  await go(host);
  expect(chip(host, "sd-4")).toBe("for someone else");
  expect([...asked]).toContain("sd-4");
  expect([...asked]).not.toContain("sd-1");
  await act(async () => { useInboxStore.setState({ decisionDetails: { d4: { _id: "d4", decision: dec(4), asked_users: [{ _id: "u2", name: "Cam" }] } } } as any); });
  expect(chip(host, "sd-4")).toBe("for Cam");
  await pick(host, "sd-1");
  expect(card(host, "sd-1")).not.toBeNull();
  expect(chip(host, "sd-1")).toBeUndefined();
  await unmount();
});

test("an answered card stays with its answer and leads to the next open one, and the bar stays after the last one until it is collapsed", async () => {
  const { host, unmount } = await mount("Review sd-1, sd-5 and sd-3.");
  await go(host);
  expect(host.textContent).toMatch(/Question 1.*Question 3/s);
  expect(host.textContent).not.toMatch(/Question [245]/);
  await settle(1);
  expect(card(host, "sd-1")!.textContent).toContain("answered");
  expect(card(host, "sd-1")!.textContent).toContain("Yes 1");
  // The answer takes the choices' place, with the way on beside it.
  expect(dock(host)).toContain("Yes 1");
  expect(dock(host)).not.toContain("No 1");
  expect(dock(host)).toContain("Next decision");
  expect(host.querySelector('[data-decision-tab="sd-1"]')!.hasAttribute("data-settled")).toBe(true);
  expect(cards(host)).toEqual(["sd-1"]);
  await act(async () => { button(host, "Next decision")!.click(); });
  expect(cards(host)).toEqual(["sd-3"]);
  expect(button(host, "Next decision")).toBeUndefined();
  await settle(3);
  expect(button(host, "Next decision")).toBeUndefined();
  expect(host.querySelectorAll("[data-decision-tab][data-settled]").length).toBe(2);
  expect(card(host, "sd-3")!.textContent).toContain("Yes 3");
  await act(async () => { button(host, "Collapse")!.click(); });
  expect(host.textContent).toBe("");
  await unmount();
});

test("an open review keeps its questions when a newer message names them again", async () => {
  const content = "Review sd-1 and sd-3.";
  const first = { _id: "m1", role: "assistant", content };
  useInboxStore.setState({ messages: { c1: [first] } } as any);
  const { host, unmount } = await mount(content, "c1");
  await go(host);
  await act(async () => { useInboxStore.setState({ messages: { c1: [first, { _id: "m2", role: "assistant", content: "Still waiting on sd-1 and sd-3." }] } } as any); });
  expect(card(host, "sd-1")).not.toBeNull();
  await act(async () => { button(host, "Collapse")!.click(); });
  expect(host.textContent).toBe("");
  await unmount();
});
