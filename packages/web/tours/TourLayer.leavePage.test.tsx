// A tour that is already running on its page never pulls the person back to
// it when they choose to open another page. The inbox tour's modal is up on
// /inbox; the org intro card's "See it" opens /org; TourLayer must not push
// /inbox over it (ct-106856, replay rp-37174: /org?panel= then /inbox 0.1 s
// later). A tour started off its page still goes there once: that is the
// mount test's job.
// Run: bun tours/TourLayer.leavePage.test.tsx
import assert from "node:assert/strict";
import { closeDomWindow } from "../test-helpers/domGlobals";

const pushes: string[] = [];
let pathname = "/inbox";

async function run() {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const { mock } = await import("bun:test");
  mock.module("next/navigation", () => ({
    usePathname: () => pathname,
    useRouter: () => ({ push: (href: string) => { pushes.push(href); pathname = href; } }),
    useSearchParams: () => ({ get: () => null }),
  }));
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { useInboxStore } = await import("../store/inboxStore");
  const { TourLayer } = await import("./TourLayer");
  const { startTour, endTour } = await import("./engine");
  useInboxStore.getState().updateClientTips({ completed: [], dismissed: [] });

  const root = createRoot(document.getElementById("root")!);
  const render = () => act(async () => root.render(React.createElement(TourLayer)));
  const settle = (ms = 150) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

  // The inbox tour's modal is up, on its own page.
  assert.equal(startTour("inbox"), true);
  await render(); await settle();
  assert.deepEqual(pushes, [], "a tour on its own page navigates nowhere");

  // The person presses "See it" on the org intro card: the app opens /org.
  pathname = "/org";
  await render(); await settle();
  assert.equal(pathname, "/org", `the org page the person asked for stays open (TourLayer pushed ${JSON.stringify(pushes)})`);
  assert.deepEqual(pushes, []);

  endTour("skipped");
  await act(async () => root.unmount());
  closeDomWindow(dom);
  console.log("TourLayer leave page: ok");
}

await run();
