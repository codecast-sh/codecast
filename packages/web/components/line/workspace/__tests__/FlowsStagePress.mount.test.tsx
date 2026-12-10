// ct-108043: a press on the Flows tab (Volume → Flows) drew the whole Flows view
// (flow list, map, activity, queue) inside the click's own task, freezing the
// page for ~470 ms on a real team (replay rp-37939, 6:21.5, script in
// DIV#root.onclick). The address moves through the store (tab routing writes the
// active tab's path, and a store update renders synchronously), so the view
// follows the URL in the same task as the press. The press must give the page
// back first: the map is drawn in a later task, not before the click returns.
import { afterAll, expect, mock, test } from "bun:test";
import React, { act, useSyncExternalStore } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/flows?view=volume", pretendToBeVisual: true });
const matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400, matchMedia }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  matchMedia,
  localStorage: dom.window.localStorage,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
Object.defineProperties(dom.window.HTMLElement.prototype, {
  offsetHeight: { get() { return this.hasAttribute("data-index") ? 40 : 4000; } },
  offsetWidth: { get: () => 1200 },
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The address as the app's tab routing holds it: a store the router writes and the page reads synchronously.
let search = "view=volume";
const subs = new Set<() => void>();
const go = (to: string) => { search = to.split("?")[1] ?? ""; subs.forEach((f) => f()); };
const useSearch = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => search);
mock.module("../../../../hooks/useSyncCollection", () => ({
  useSyncCollection: () => ({ ready: true }),
  useFeederError: () => {},
  entityIdArgs: () => "skip",
  applyCollectionFeed: () => {},
  keyRowsBy: (rows: any[]) => rows ?? [],
}));
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: go, replace: go }),
  usePathname: () => "/flows",
  useSearchParams: () => { const s = useSearch(); return React.useMemo(() => new URLSearchParams(s), [s]); },
}));
mock.module("../../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined }) }));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useAction: () => async () => ({ ok: false }), useConvex: () => ({ query: async () => null, mutation: async () => null, action: async () => null }) }));

const { useInboxStore } = await import("../../../../store/inboxStore");
const { LineWorkspace } = await import("../LineWorkspace");

const ME = "u1";
const WS = "team:team1";
const now = Date.now();
const DAY = 86_400_000;
const project = { _id: "p1", short_id: "pr-1", title: "Codecast", workspace: WS, team_id: "team1", line_profile: { finders: [], root: "/repo", default: false, changed_at: now - 1000 } };
const n = (node_id: string, i: number, status = "completed") => ({ node_id, status, started_at: now - 2 * DAY + i * 60_000, completed_at: now - 2 * DAY + i * 60_000 + 30_000 });
const nodes = [{ id: "ground", h: "aaaa1111" }, { id: "prove", h: "bbbb2222" }, { id: "decide", h: "cccc3333" }];
const run = (id: string, at: number) => ({
  _id: id, status: "completed", task_id: "t1", workflow_slug: "line", workflow_name: "line", workspace: WS, team_id: "team1", project_id: "p1", graph_hash: "1111", graph_nodes: nodes,
  node_statuses: [n("start", 0), n("ground", 1), n("prove", 2), n("decide", 3)], created_at: at, updated_at: at + 1000,
});
const liveFlow = {
  _id: "lf1", workspace: WS, team_id: "team1", flow: { id: "w1", slug: "line", label: "Line" }, sources: null, on: true,
  caps: { hands_per_day: null }, hands_today: 0, load: { working: 0, cap: 4 }, waiting: null, watcher: null, changed_by: null, changed_at: null,
  queue: [], running: [], hold: null,
};
const space = { key: WS as any, spaces: [], pick: () => {} };

test("a press on the Flows tab gives the page back before drawing the Flows view", async () => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" },
    clientStateInitialized: true,
    clientState: { ...(useInboxStore.getState() as any).clientState, ui: {} },
    teams: [{ _id: "team1", name: "Team", features: { line: true } }], teamMembers: [], signals: {},
    projects: { p1: project },
    tasks: { t1: { _id: "t1", short_id: "ct-1", title: "Sidebar freezes on resume", status: "in_progress", workspace: WS, team_id: "team1", project_id: "p1", created_at: now - 3 * DAY, updated_at: now } },
    workflowRuns: { a: run("a", now - 2 * DAY) },
    liveFlows: { lf1: liveFlow },
  } as any);
  try { localStorage.setItem("codecast.flows.stageView", "loop"); } catch { /* none */ }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(LineWorkspace, { space })); });
  const tab = host.querySelector<HTMLElement>("[data-flows-view='flows']");
  expect(tab).not.toBeNull();
  expect(host.querySelector("[data-flows-view='volume']")?.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector(".fs-app")).toBeNull();

  // The press as the browser delivers it: one task. Microtasks queued by it run inside that task, so they count as the press.
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  tab!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, button: 0 }));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const drawnInPress = !!host.querySelector(".fs-app");
  // Then the page has the next tasks to draw it in.
  for (let i = 0; i < 50 && !host.querySelector(".fs-app"); i++) await new Promise((r) => setTimeout(r, 20));
  const drawnAfter = !!host.querySelector(".fs-app");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  expect({ drawnInPress, drawnAfter }).toEqual({ drawnInPress: false, drawnAfter: true });
  await act(async () => { root.unmount(); });
}, 30_000);
