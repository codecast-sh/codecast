// ct-111184: the top-bar session search closes its results panel when the
// person leaves for another page. The panel is fixed at z-[240] over the page
// and the search lives in the persistent top bar, so a panel left open after
// a sidebar click sits over the new page and eats the clicks meant for it.
// Mounted in jsdom: type a query, see the panel, click a sidebar link that
// navigates, and the panel must be gone without pressing Escape.
// Run: bun test components/__tests__/globalSearchClosesOnNavigate.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { ConvexProvider } from "convex/react";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// No server: the panel shows whether or not the server tier ever answers.
const realRemote = { ...(await import("../../hooks/useRemoteSearch")) };
mock.module("../../hooks/useRemoteSearch", () => ({
  ...realRemote,
  useRemoteSearch: (query: string) => ({ debouncedQuery: query, searchError: null, contentData: undefined, titleData: undefined, contentLoaded: false }),
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  localStorage: dom.window.localStorage,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { GlobalSearch } = await import("../GlobalSearch");

const convex = offlineConvexClient("https://example.convex.cloud");
afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

// The sidebar: a link elsewhere in the shell that moves to another page.
function SidebarLink() {
  const navigate = useNavigate();
  return <button data-testid="nav-decisions" onClick={() => navigate("/decisions")}>Decisions</button>;
}
function Where() {
  return <span data-testid="path">{useLocation().pathname}</span>;
}

const PANEL = "div.fixed.left-1\\/2";

test("the session search panel closes when the person navigates to another page", async () => {
  useInboxStore.setState({ tabs: [], activeTabId: null } as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ConvexProvider client={convex}>
          <MemoryRouter initialEntries={["/inbox"]}>
            <header><GlobalSearch /></header>
            <nav><SidebarLink /></nav>
            <Where />
          </MemoryRouter>
        </ConvexProvider>,
      );
    });

    const input = container.querySelector<HTMLInputElement>('input[placeholder^="Search sessions"]')!;
    expect(input).not.toBeNull();
    await act(async () => {
      input.focus();
      const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, "deploy");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    expect(container.querySelector(PANEL) !== null).toBe(true); // the panel is open over the page

    // The person clicks Decisions in the sidebar, the way a real click lands:
    // pointer down, mouse down, focus leaves the field, mouse up, click.
    const link = container.querySelector<HTMLButtonElement>('[data-testid="nav-decisions"]')!;
    await act(async () => {
      for (const type of ["pointerdown", "mousedown"]) link.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true }));
      input.blur();
      link.focus();
      for (const type of ["pointerup", "mouseup", "click"]) link.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true }));
    });
    await act(() => new Promise<void>((r) => setTimeout(r, 50)));

    expect(container.querySelector('[data-testid="path"]')!.textContent).toBe("/decisions");
    // The miss: the results panel is still on screen over the Decisions page.
    const panelStillOpen = container.querySelector(PANEL) !== null;
    expect(panelStillOpen).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}, { timeout: 30_000 });
