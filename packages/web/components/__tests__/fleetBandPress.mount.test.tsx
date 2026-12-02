// The board's bands (FleetBoard BandSection), in Classic and Minimal: a band
// holding one session looks like the session's own surface, so a press
// anywhere on it (its empty area beside the lone tile, its header label, its
// count) opens that session, the way pressing the tile does (ct-104785: 12
// presses on the band around a lone RUNNING tile opened nothing, and the
// person left for Feed to open it). A band of two or more opens nothing from
// its own area, and a tile press still opens exactly its session, once.
// Run: cd packages/web && bun test --isolate components/__tests__/fleetBandPress.mount.test.tsx
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  location: dom.window.location, history: dom.window.history, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement, HTMLAnchorElement: dom.window.HTMLAnchorElement,
  SVGElement: dom.window.SVGElement, Element: dom.window.Element, Node: dom.window.Node, DocumentFragment: dom.window.DocumentFragment,
  Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MouseEvent: dom.window.MouseEvent, PointerEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent, FocusEvent: dom.window.FocusEvent,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  indexedDB: new IDBFactory(), IDBKeyRange,
});
afterAll(() => { closeDomWindow(dom); restore(); });

const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => null }));
const inbox = { ...(await import("../../app/inbox/QueuePageClient")) };
mock.module("../../app/inbox/QueuePageClient", () => ({
  ...inbox,
  SessionPage: (props: { sessionId: string }) => <div data-session-page={props.sessionId} />,
}));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const cache = await import("../../store/idbCache");
let hydrated!: () => void;
const hydration = new Promise<void>((resolve) => { hydrated = resolve; });
const setHydrating = cache.setHydrating;
const hydrationSpy = spyOn(cache, "setHydrating").mockImplementation((value) => {
  setHydrating(value);
  if (!value) hydrated();
});
const { useInboxStore } = await import("../../store/inboxStore");
await hydration;
hydrationSpy.mockRestore();
const { ThemeContext } = await import("../ThemeProvider");
const { FleetBoard } = await import("../FleetBoard");
const { MemoryRouter } = await import("react-router");

const A = "jx7band00000000000000000000000sa1";
const B = "jx7band00000000000000000000000sb2";
const NOW = Date.now();
// A session producing right now: the RUNNING band.
const running = (id: string, title: string, startedAgo: number) => ({
  _id: id, session_id: `s-${id}`, user_id: "u1", title, agent_type: "claude_code", message_count: 6,
  updated_at: NOW, started_at: NOW - startedAgo, last_heartbeat: NOW, last_message_at: NOW,
  is_idle: false, agent_status: "working", is_connected: true,
});

// Every way the board opens a session in Classic/Minimal goes through wsShow
// with the conversation as the overlay; count those calls by the id they open.
const opened: string[] = [];
const realWsShow = useInboxStore.getState().wsShow;
useInboxStore.setState({
  wsShow: ((slot: any, pane: any, opts: any) => {
    if (pane?.kind === "conversation") opened.push(pane.ref);
    return realWsShow(slot, pane, opts);
  }) as any,
} as any);

async function mount(visualStyle: "classic" | "minimal", sessions: Record<string, any>) {
  useInboxStore.getState().wsHide("secondary", { remember: false });
  useInboxStore.setState({ currentUser: { _id: "u1", name: "Alex" }, clientStateInitialized: true, sessions } as any);
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle, setVisualStyle: () => {} } as any}>
      <MemoryRouter><FleetBoard /></MemoryRouter>
    </ThemeContext.Provider>,
  ));
  opened.length = 0;
  return { el, unmount: async () => { await act(async () => root.unmount()); el.remove(); } };
}

function runningBand(el: HTMLElement) {
  const header = [...el.querySelectorAll("section h3")].find((h) => h.textContent?.startsWith("RUNNING"));
  if (!header) throw new Error("no RUNNING band on the board");
  return { section: header.closest("section") as HTMLElement, header: header as HTMLElement, count: header.querySelector("span") as HTMLElement };
}

const press = (target: HTMLElement) => act(async () => {
  target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
});

for (const visualStyle of ["classic", "minimal"] as const) {
  test(`${visualStyle}: a press on the band around a lone session opens it (empty area, header, count)`, async () => {
    const { el, unmount } = await mount(visualStyle, { [A]: running(A, "Manuel - Deal review", 60_000) });
    try {
      const band = runningBand(el);
      expect(band.section.querySelectorAll("button[title]").length).toBe(1);

      await press(band.section);
      expect(opened).toEqual([A]);

      opened.length = 0;
      await press(band.header);
      expect(opened).toEqual([A]);

      opened.length = 0;
      await press(band.count);
      expect(opened).toEqual([A]);
    } finally { await unmount(); }
  }, 30_000);

  test(`${visualStyle}: the lone tile still opens its session exactly once`, async () => {
    const { el, unmount } = await mount(visualStyle, { [A]: running(A, "Manuel - Deal review", 60_000) });
    try {
      const tile = runningBand(el).section.querySelector("button[title]") as HTMLElement;
      await press(tile);
      expect(opened).toEqual([A]);
    } finally { await unmount(); }
  }, 30_000);

  test(`${visualStyle}: a band of two sessions opens nothing from its own area`, async () => {
    const { el, unmount } = await mount(visualStyle, {
      [A]: running(A, "Manuel - Deal review", 120_000),
      [B]: running(B, "Second running session", 60_000),
    });
    try {
      const band = runningBand(el);
      expect(band.section.querySelectorAll("button[title]").length).toBe(2);
      await press(band.section);
      await press(band.header);
      expect(opened).toEqual([]);
    } finally { await unmount(); }
  }, 30_000);
}
