// ct-104326: before the workspace's flow map reaches the store, the Signals
// list must not tell the person they have no sources and send them to setup.
// Only a flow map that arrived with no sources earns "Connect a source".
import { afterAll, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/flows?view=signals", pretendToBeVisual: true });
class NoResize { observe() {} unobserve() {} disconnect() {} }
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
  ResizeObserver: NoResize,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
const nav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({ ...nav, useRouter: () => ({ push() {}, replace() {}, prefetch() {} }), usePathname: () => "/flows", useSearchParams: () => new URLSearchParams("view=signals") }));
// No server: every query is still on its way.
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));

const { useInboxStore } = await import("../../../../../../store/inboxStore");
const { SETUP_HREF } = await import("../../../../../ops/parts");
const { SignalsView } = await import("../SignalsView");

const WS = "user:u1";
const props = {
  space: WS,
  workspace: { now: Date.now() } as any,
  selection: { view: "signals" } as any,
  select: () => {},
  href: () => "/flows?view=signals",
} as any;

async function mount(flowMaps: Record<string, unknown>, flowMapFeed?: unknown) {
  useInboxStore.setState({ currentUser: { _id: "u1", name: "Me" }, flowMaps } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(SignalsView, { ...props, flowMapFeed })); });
  const out = { error: !!host.querySelector("[data-signals-error]"), table: host.querySelector("[data-signals]")?.getAttribute("data-signals") ?? null, empty: !!host.querySelector("[data-signals-empty]"), setup: !!host.querySelector(`a[href="${SETUP_HREF}"]`), text: host.textContent ?? "" };
  await act(async () => { root.unmount(); });
  host.remove();
  return out;
}

test("a flow map not in the store yet is not 'no sources': no setup link", async () => {
  const cold = await mount({});
  expect(cold.text).not.toContain("No sources counted yet");
  expect(cold.empty).toBe(false);
  expect(cold.setup).toBe(false);
});

test("a flow map that arrived with no sources still offers setup", async () => {
  const none = { _id: WS, workspace: WS, rolledAt: Date.now(), sources: [], lanes: [], header: {}, off: { running: 0, stalled: 0, steps: [] } };
  const got = await mount({ [WS]: none });
  expect(got.empty).toBe(true);
  expect(got.setup).toBe(true);
});

test("a feeder that answered with no map offers setup", async () => {
  const got = await mount({}, { ready: true, retry() {} });
  expect(got.empty).toBe(true);
  expect(got.setup).toBe(true);
});

test("a feeder error with no cached map says the sources could not load, not 'no sources'", async () => {
  const got = await mount({}, { ready: false, error: new Error("Could not find public function"), retry() {} });
  expect(got.error).toBe(true);
  expect(got.empty).toBe(false);
  expect(got.setup).toBe(false);
});

test("a cached map with sources paints its table before the query answers, and through an error", async () => {
  const src = { key: "sdk:a", name: "codecast-web", group: "events", state: "flowing", lastAt: Date.now(), today: 1, normal: 1, days: [], route: "filed", outcomes: { total: 0 }, unfiled: 0, escapes: 0, opens: {} };
  const map = { _id: WS, workspace: WS, rolledAt: Date.now(), sources: [src], lanes: [], header: {}, off: { running: 0, stalled: 0, steps: [] } };
  expect((await mount({ [WS]: map })).table).toBe("1");
  expect((await mount({ [WS]: map }, { ready: false, error: new Error("down"), retry() {} })).table).toBe("1");
});
