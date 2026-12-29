// A setup page left open behind other tabs must cost nothing: its demo holds
// no timer while the tab is hidden, and goes on when the tab is shown again.
// Run: bun test "app/(marketing)/setup/hiddenTab.mount.test.tsx"
import "fake-indexeddb/auto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let dom: import("jsdom").JSDOM;
let visibility: "visible" | "hidden" = "visible";
const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
const timers = new Map<number, () => void>();

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/setup/browser" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (dom.window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  (dom.window as any).HTMLElement.prototype.scrollTo = () => {};
  Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
});
afterAll(() => {
  Object.assign(globalThis, { setTimeout: real.set, clearTimeout: real.clear });
  closeDomWindow(dom as any);
});

const show = (to: "visible" | "hidden") => act(() => {
  visibility = to;
  document.dispatchEvent(new (window as any).Event("visibilitychange"));
});
/** Fire everything due, as a clock would. */
const tick = () => act(() => {
  const due = [...timers.values()];
  timers.clear();
  for (const fn of due) fn();
});

for (const tool of ["browser", "computer"] as const) {
  test(`the ${tool} demo stands still in a hidden tab and goes on when it is shown`, async () => {
    const { HeroStage } = await import(`../features/${tool}/HeroStage`);
    let id = 0;
    Object.assign(globalThis, {
      setTimeout: (fn: () => void) => { timers.set(++id, fn); return id; },
      clearTimeout: (n: number) => void timers.delete(n),
    });
    visibility = "visible";
    timers.clear();
    const box = document.getElementById("root")!;
    const root = createRoot(box);
    act(() => root.render(React.createElement(HeroStage)));
    const first = box.innerHTML;
    tick();
    expect(box.innerHTML).not.toBe(first);

    show("hidden");
    for (let i = 0; i < 40; i++) tick();
    expect(timers.size).toBe(0);
    const resting = box.innerHTML;
    tick();
    expect(box.innerHTML).toBe(resting);

    show("visible");
    expect(timers.size).toBeGreaterThan(0);
    tick();
    expect(box.innerHTML).not.toBe(resting);
    act(() => root.unmount());
  });
}
