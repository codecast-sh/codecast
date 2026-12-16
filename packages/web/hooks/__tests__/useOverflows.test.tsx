// The clamp a long body starts with must be in the DOM before the first
// paint: a transcript row painted at full height, the virtualizer measured it,
// then it clamped, and near the tail of a conversation the swing remounted rows
// in a loop that shook the view. It must also not be read inside the commit:
// a read there lays out the page the commit just changed (ct-112330), so the
// first answer comes from a ResizeObserver delivery, after the browser's
// layout and before its paint, and is drawn inside that delivery.
// The observer here answers only when the test delivers, as the browser does
// once it has laid the page out.
import { test, expect, afterAll } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
// Layout is done: every observer hears about what it observes.
const observers = new Set<{ cb: ResizeObserverCallback; targets: Set<Element> }>();
(globalThis as any).ResizeObserver = class {
  o = { cb: (() => {}) as ResizeObserverCallback, targets: new Set<Element>() };
  constructor(cb: ResizeObserverCallback) { this.o.cb = cb; observers.add(this.o); }
  observe(el: Element) { this.o.targets.add(el); }
  unobserve(el: Element) { this.o.targets.delete(el); }
  disconnect() { this.o.targets.clear(); }
};
// Delivered as the browser does, outside any act(): an answer set without
// flushSync would wait for a later task, and the check after it would miss it.
const laidOut = () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    for (const o of [...observers]) { const targets = [...o.targets]; if (targets.length) o.cb(targets.map((target) => ({ target })) as any, {} as any); }
  } finally {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  }
};
let reads = 0;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(dom.window.Element.prototype, "scrollHeight", { configurable: true, get() { reads++; return Math.ceil(((this as Element).textContent?.length ?? 0) / 90) * 20; } });
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { CollapsibleBody } = await import("../../components/CollapsibleBody");

test("a long body reads nothing in its mount commit and is clamped inside the first delivery after layout", async () => {
  const root = createRoot(document.getElementById("root")!);
  reads = 0;
  await act(async () => { root.render(React.createElement(CollapsibleBody, null, "x".repeat(90 * 30))); });
  const clip = document.querySelector("[data-collapsible-body]")!.parentElement as HTMLElement;
  expect(reads).toBe(0);
  expect(clip.style.maxHeight).toBe("");
  // No task runs between the delivery and the check: the paint that follows
  // it already shows the clamp.
  laidOut();
  expect(reads).toBeGreaterThan(0);
  expect(clip.style.maxHeight).toBe("180px");
  expect(document.body.textContent).toContain("Expand");
  await act(async () => root.unmount());
});

test("a short body stays open", async () => {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(React.createElement(CollapsibleBody, null, "short")); });
  laidOut();
  const clip = document.querySelector("[data-collapsible-body]")!.parentElement as HTMLElement;
  expect(clip.style.maxHeight).toBe("");
  await act(async () => root.unmount());
});
