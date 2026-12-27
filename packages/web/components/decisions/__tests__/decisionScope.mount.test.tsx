// What stands beside an open decision is what its address holds: nothing for
// one opened from a link, the named decisions for a set, the Decisions list
// only for a row opened from it.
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

let address = "";
const replaced: string[] = [];
mock.module("next/link", () => ({ default: ({ href, children, replace: _r, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
const navigation = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: (href: string) => { replaced.push(href); } }),
  useSearchParams: () => new URLSearchParams(address), usePathname: () => "/decisions/sd-1", useParams: () => ({}),
}));
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));
const list = { ...(await import("../DecisionList")) };
mock.module("../DecisionList", () => ({ ...list, DecisionList: () => <div data-the-list /> }));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionsPage } = await import("../DecisionsPage");

const dec = (n: number, over: Record<string, unknown> = {}) => ({
  _id: `d${n}`, short_id: `sd-${n}`, conversation_id: `c${n}`, session_id: `s${n}`, question: `Question ${n}?`,
  options: [{ label: `Yes ${n}` }, { label: `No ${n}` }], blocking: true, status: "pending", created_at: Date.now() - 60_000, ...over,
});
beforeEach(() => {
  replaced.length = 0;
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" }, tasks: {}, decisionStacks: {}, decisionDetails: { d1: { _id: "d1", decision: dec(1), asked_users: [], ladder: [], hops: [] } },
    sessionDecisions: { d1: dec(1), d2: dec(2, { status: "answered", answer_index: 0 }), d3: dec(3) },
  } as any);
});

async function mount(search: string, id: string | undefined = "sd-1") {
  address = search;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><DecisionsPage id={id} /></MemoryRouter>); });
  return { host, unmount: () => act(async () => root.unmount()) };
}

test("a plain link holds the decision alone", async () => {
  const { host, unmount } = await mount("");
  expect(host.querySelector("[data-the-list]")).toBeNull();
  expect(host.querySelector("[data-decision-set]")).toBeNull();
  expect(host.textContent).toContain("Question 1?");
  await unmount();
}, 30_000);

test("a set lists its own decisions in order, the open one lit and an answered one saying its answer", async () => {
  const { host, unmount } = await mount("set=sd-2,sd-1");
  expect(host.querySelector("[data-the-list]")).toBeNull();
  const rows = [...host.querySelectorAll("[data-decision-set-row]")];
  expect(rows.map((r) => r.getAttribute("href"))).toEqual(["/decisions/sd-2?set=sd-2,sd-1", "/decisions/sd-1?set=sd-2,sd-1"]);
  expect(rows.map((r) => r.getAttribute("aria-current"))).toEqual([null, "page"]);
  expect(rows[0].textContent).toContain("Yes 2");
  expect(host.querySelector("[data-decision-set]")!.textContent).not.toContain("Question 3?");
  await unmount();
}, 30_000);

test("a row opened from the list keeps the list", async () => {
  const { host, unmount } = await mount("in=queue");
  expect(host.querySelector("[data-the-list]")).not.toBeNull();
  await unmount();
}, 30_000);

test("a set named without a decision opens at its first", async () => {
  address = "set=sd-3,sd-1";
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><DecisionsPage /></MemoryRouter>); });
  expect(replaced).toEqual(["/decisions/sd-3?set=sd-3,sd-1"]);
  await act(async () => root.unmount());
}, 30_000);
