// ct-106134: the server is unreachable while the device itself is online (the
// Convex socket has been down past the grace, navigator.onLine is true). A
// person starting a session in that state must see it in words:
//   1. the header's sync status says "Server unreachable" as text, not only a
//      wordless dot that is `hidden` below md;
//   2. the status notice stack carries a card for it, as it does for Offline;
// (A pending bubble, stub id or not, already says "Server unreachable — your
// message is kept…" with Cancel on the base, so it is not tested here.)
// Run: bun test components/__tests__/serverUnreachableVisible.mount.test.tsx
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
Object.defineProperty(dom.window.navigator, "onLine", { configurable: true, get: () => true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// The socket is down; the OS says the device is online: the server is unreachable.
const convexClient = {
  query: async () => null,
  mutation: async () => null,
  connectionState: () => ({ isWebSocketConnected: false }),
  subscribeToConnectionState: () => () => {},
};
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => convexClient,
  useConvexConnectionState: () => convexClient.connectionState(),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T) => T = (React as any).act;
const { useInboxStore } = await import("../../store/inboxStore");
const { DISCONNECT_GRACE_MS } = await import("../../hooks/useAppOffline");
const { useStatusNoticeStore } = await import("../../hooks/useStatusNotice");
const { SyncStatusChip } = await import("../SyncStatusChip");
const { ConnectionBanner } = await import("../ConnectionBanner");
const { StatusNoticeStack } = await import("../StatusNoticeStack");

function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // Synchronous acts only: an awaited act hands its flush to setImmediate, which fake timers hold.
  act(() => root.render(<MemoryRouter>{node}</MemoryRouter>));
  return {
    host,
    advance: (ms: number) => act(() => { jest.advanceTimersByTime(ms); }),
    unmount: () => { act(() => root.unmount()); host.remove(); },
  };
}

/** Text nodes under `host` (aria-labels and titles excluded) that are not inside a
 *  `hidden` element: what a person on a narrow window can actually read. */
function visibleText(host: HTMLElement): string {
  const walker = document.createTreeWalker(host, dom.window.NodeFilter.SHOW_TEXT);
  let out = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    let hidden = false;
    for (let el = n.parentElement; el && el !== host; el = el.parentElement) {
      if (el.classList.contains("hidden") || el.classList.contains("sr-only")) { hidden = true; break; }
    }
    if (!hidden) out += n.textContent;
  }
  return out;
}

afterEach(() => {
  jest.useRealTimers();
  useStatusNoticeStore.getState().set("connection", null);
});

test("the header says Server unreachable in words a narrow window shows", () => {
  jest.useFakeTimers();
  const { host, advance, unmount } = mount(<SyncStatusChip />);
  advance(DISCONNECT_GRACE_MS + 50);
  // The state is reached: the chip's own label names it.
  expect(host.querySelector("[aria-label='Sync status: Server unreachable']")).not.toBeNull();
  // ...and it reads as text, not a wordless dot hidden below md.
  expect(visibleText(host)).toContain("Server unreachable");
  unmount();
});

test("an unreachable server with the device online posts a status notice card", () => {
  jest.useFakeTimers();
  const { host, advance, unmount } = mount(<><StatusNoticeStack /><ConnectionBanner /></>);
  advance(DISCONNECT_GRACE_MS + 50);
  expect(useStatusNoticeStore.getState().notices.has("connection")).toBe(true);
  expect(host.textContent).toContain("Server unreachable");
  unmount();
});
