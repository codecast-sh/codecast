import { afterAll, expect, test } from "bun:test";
import "fake-indexeddb/auto";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-106252: "Open app" on the marketing nav is this compat Link to the lazy
// /inbox route. React Router navigates inside a transition, so while the inbox
// chunk loads React keeps the marketing screen up, never shows the route's
// Suspense fallback, and the link shows no pending state. A person clicked,
// saw nothing for ~3.8s, and clicked again. A click must answer visibly while
// the route's code is still loading.

const dom = new JSDOM(`<!doctype html><div id="root"></div>`, { url: "https://codecast.sh/" });
const keys = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "localStorage", "IS_REACT_ACT_ENVIRONMENT"];
for (const k of keys) {
  Object.defineProperty(globalThis, k, { value: k === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as any)[k], configurable: true, writable: true });
}
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const { lazy, Suspense } = React;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route } = await import("react-router");
const Link = (await import("../compat/next-link")).default;

test("clicking a link to a lazy app route gives a visible response while its code loads", async () => {
  // The inbox chunk never arrives within the test: the slow-network moment.
  const Inbox = lazy(() => new Promise<{ default: () => null }>(() => {}));
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/"]}>
        <Suspense fallback={<div data-route-fallback>Loading…</div>}>
          <Routes>
            <Route path="/" element={<main data-marketing><Link href="/inbox">Open app</Link></main>} />
            <Route path="/inbox" element={<Inbox />} />
          </Routes>
        </Suspense>
      </MemoryRouter>,
    );
  });
  const link = container.querySelector("a")!;
  expect(link.textContent).toBe("Open app");

  await act(async () => {
    link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 50));
  });

  // Any honest response counts: the route's loading screen replaced the
  // marketing page, or something on screen says it is busy (the link's own
  // pending state, a progress bar, a status).
  const fallbackShown = !!container.querySelector("[data-route-fallback]") && !container.querySelector("[data-marketing]");
  const busy = !!document.querySelector('[aria-busy="true"], [role="progressbar"], [role="status"], [data-pending="true"], [data-status="pending"]');
  expect({ fallbackShown, busy, stillOnMarketing: !!container.querySelector("[data-marketing]") })
    .not.toEqual({ fallbackShown: false, busy: false, stillOnMarketing: true });
  await act(async () => root.unmount());
});
