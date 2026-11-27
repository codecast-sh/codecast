import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-102637: a replay (rp-28071) caught a setInterval callback forcing 2.35 s
// of layout, the page frozen while it ran. The transcript list's size drift
// heal runs once a second and reads the scroller's offsetParent, scrollHeight
// and every mounted row's offsetHeight inside the timer callback itself, after
// whatever DOM writes the sync apply just made: each tick is a forced layout
// over the whole page. A timer may decide whether to measure; the measuring
// belongs in an idle callback after a frame, where the layout is already clean.
//
// The heal itself must survive: a row whose believed height is wrong is still
// corrected within two ticks.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const win = dom.window as unknown as Window & typeof globalThis;

// Timer callbacks run under a flag; every layout read made under it counts.
let inTimer = 0;
let readsInTimer = 0;
const readsBy: Record<string, number> = {};
const intervals = new Map<number, { cb: () => void; ms: number }>();
let nextId = 1;
const fakeSetInterval = (cb: () => void, ms: number) => {
  const id = nextId++;
  intervals.set(id, { cb, ms });
  return id;
};
const fakeClearInterval = (id: number) => { intervals.delete(id); };
const fireIntervals = (ms: number) => {
  for (const { cb, ms: every } of [...intervals.values()]) {
    if (every !== ms) continue;
    inTimer++;
    try { cb(); } finally { inTimer--; }
  }
};

const ROW_REAL = 80;
const ROW_GUESS = 40;
const VIEW = 600;

const proto = win.HTMLElement.prototype;
function countRead(name: string) {
  if (inTimer > 0) { readsInTimer++; readsBy[name] = (readsBy[name] ?? 0) + 1; }
}
function layoutGetter(name: string, value: (el: HTMLElement) => unknown) {
  Object.defineProperty(proto, name, {
    configurable: true,
    get(this: HTMLElement) { countRead(name); return value(this); },
  });
}
layoutGetter("offsetParent", (el) => el.ownerDocument.body);
layoutGetter("offsetHeight", (el) => (el.dataset.index !== undefined ? ROW_REAL : VIEW));
layoutGetter("offsetWidth", () => 800);
layoutGetter("clientHeight", () => VIEW);
layoutGetter("clientWidth", () => 800);
layoutGetter("scrollHeight", () => 200 * ROW_REAL);
const realRect = proto.getBoundingClientRect;
proto.getBoundingClientRect = function (this: HTMLElement) {
  countRead("getBoundingClientRect");
  const r = realRect.call(this);
  return { ...r.toJSON(), height: VIEW, width: 800, bottom: VIEW, right: 800 } as DOMRect;
};

const restoreGlobals = replaceGlobals({
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  MutationObserver: win.MutationObserver,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  requestIdleCallback: (cb: (d: { didTimeout: boolean; timeRemaining: () => number }) => void) =>
    setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0),
  cancelIdleCallback: (id: number) => clearTimeout(id),
  setInterval: fakeSetInterval,
  clearInterval: fakeClearInterval,
  IS_REACT_ACT_ENVIRONMENT: true,
});
(win as any).setInterval = fakeSetInterval;
(win as any).clearInterval = fakeClearInterval;

const { createRoot } = await import("react-dom/client");
const { useBottomAnchoredList } = await import("../useBottomAnchoredList");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

let list: ReturnType<typeof useBottomAnchoredList> | null = null;
function List() {
  const l = useBottomAnchoredList({
    count: 200,
    getItemKey: (i) => `row-${i}`,
    estimateSize: () => ROW_GUESS,
    cacheNamespace: "ct-102637",
  });
  list = l;
  return (
    <div ref={l.containerRef} style={{ height: VIEW, overflowY: "auto" }}>
      <div style={{ height: l.totalSize, position: "relative" }}>
        {l.virtualizer.getVirtualItems().map((v) => {
          const { key, ...props } = l.rowProps(v);
          return <div key={key} {...props}>row {v.index}</div>;
        })}
      </div>
    </div>
  );
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 20)));

test("the size drift tick reads no layout in its timer callback, and still heals", async () => {
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<List />); });
  await flush();

  const mounted = list!.virtualizer.getVirtualItems();
  expect(mounted.length).toBeGreaterThan(0);
  // Every mounted row is believed at its guess (no ResizeObserver reports in
  // jsdom), while the DOM says it is taller: exactly the drift the tick heals.
  const probe = mounted[0];
  list!.virtualizer.resizeItem(probe.index, ROW_GUESS);
  // Let the landing's programmatic scroll settle (isScrollingResetDelay).
  await act(() => new Promise((r) => setTimeout(r, 300)));

  // A sync apply just wrote to the DOM; then the one-second timers fire.
  win.document.body.appendChild(win.document.createElement("p"));
  for (let tick = 0; tick < 2; tick++) {
    await act(async () => { fireIntervals(1000); });
    await flush();
  }

  const healed = list!.virtualizer.getVirtualItems().find((v) => v.index === probe.index);
  console.log(`layout reads inside 1 s timer callbacks: ${readsInTimer}`, readsBy);

  expect(healed?.size).toBe(ROW_REAL);
  expect(readsInTimer).toBe(0);

  await act(async () => { root.unmount(); });
});
