// A press on the conversation page reads no layout (ct-112479).
//
// The page sits inside resizable panel groups (DashboardLayout: the sidebar
// group, and inside it the group holding the conversation and the session-list
// rail). react-resizable-panels listens for every pointerdown on the document
// and measures each group and separator to find out whether the press landed
// on a resize handle, before it knows whether the press was anywhere near one.
// A read of layout on a page whose layout is out of date makes the browser lay
// out the whole page first: on a long, streaming transcript that froze the
// page for 1.4 s on one press (replay rp-39613, `#document.onpointerdown`,
// 1,385 ms forced layout), and the clicks made during it landed on nothing.
//
// A press on a transcript paragraph, far from any separator, must read no
// layout at all. A press on a separator still may: that is a resize.
// Run: bun test components/__tests__/pressReadsNoLayout.mount.test.tsx
import { JSDOM } from "jsdom";
import { afterAll, expect, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/conversation/x", pretendToBeVisual: true });
const w = dom.window as any;
// jsdom lays nothing out; the panels need a DOMRect to measure into.
class Rect { constructor(public x = 0, public y = 0, public width = 0, public height = 0) {} get left() { return this.x; } get top() { return this.y; } get right() { return this.x + this.width; } get bottom() { return this.y + this.height; } toJSON() { return this; } }
w.DOMRect ??= Rect;
class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
w.ResizeObserver = NoopResizeObserver;
const restoreGlobals = replaceGlobals({
  window: w,
  document: w.document,
  navigator: w.navigator,
  HTMLElement: w.HTMLElement,
  Element: w.Element,
  Node: w.Node,
  Event: w.Event,
  DOMRect: w.DOMRect,
  CustomEvent: w.CustomEvent,
  getComputedStyle: w.getComputedStyle.bind(w),
  requestAnimationFrame: (cb: any) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: any) => clearTimeout(id),
  ResizeObserver: NoopResizeObserver,
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: w.MutationObserver,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// Every read that makes the browser lay out the page when it is dirty, named
// with the first frame outside this test.
let counting = false;
const layoutReads: string[] = [];
const readSite = (name: string) => `${name} ${new Error().stack!.split("\n").slice(3).find((l) => !l.includes("pressReadsNoLayout"))?.trim() ?? "?"}`;
const note = (name: string) => { if (counting) layoutReads.push(readSite(name)); };
const GETTERS: Array<[any, string]> = [
  [w.HTMLElement.prototype, "offsetWidth"], [w.HTMLElement.prototype, "offsetHeight"],
  [w.HTMLElement.prototype, "offsetLeft"], [w.HTMLElement.prototype, "offsetTop"],
  [w.Element.prototype, "clientWidth"], [w.Element.prototype, "clientHeight"],
  [w.Element.prototype, "scrollWidth"], [w.Element.prototype, "scrollHeight"],
  [w.Element.prototype, "scrollTop"], [w.Element.prototype, "scrollLeft"],
];
for (const [proto, name] of GETTERS) {
  const desc = Object.getOwnPropertyDescriptor(proto, name);
  if (!desc?.get) continue;
  Object.defineProperty(proto, name, { ...desc, get() { note(name); return desc.get!.call(this); } });
}
for (const [owner, name] of [[w.Element.prototype, "getBoundingClientRect"], [w.Element.prototype, "getClientRects"], [w, "getComputedStyle"], [globalThis, "getComputedStyle"]] as Array<[any, string]>) {
  const real = owner[name];
  owner[name] = function (this: unknown, ...args: unknown[]) { note(name); return real.apply(this, args); };
}

const React = await import("react");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;
const { createRoot } = await import("react-dom/client");
const { Group, Panel, Separator } = await import("react-resizable-panels");

// The conversation page's shell, as DashboardLayout lays it out.
function Shell() {
  return (
    <Group orientation="horizontal" id="sidebar-group">
      <Panel id="sidebar" defaultSize={20}><nav>Inbox</nav></Panel>
      <Separator className="cc-split" id="sidebar-sep" />
      <Panel id="main" minSize={10}>
        <Group orientation="horizontal" id="rail-group">
          <Panel id="right-content" minSize={10}>
            <div className="transcript">
              {Array.from({ length: 200 }, (_, i) => <p key={i} id={`m${i}`}>Message {i}: I like the fact that you did this kind of research.</p>)}
            </div>
          </Panel>
          <Separator className="cc-split" id="rail-sep" />
          <Panel id="session-list" defaultSize={25}><ul><li>Session</li></ul></Panel>
        </Group>
      </Panel>
    </Group>
  );
}

const root = createRoot(w.document.getElementById("root"));
await act(async () => { root.render(<Shell />); });
await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

function press(target: Element, at: { clientX?: number; clientY?: number; pointerType?: string } = {}) {
  const Ctor = w.PointerEvent ?? w.MouseEvent;
  const init = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: 600, clientY: 400, pointerType: "mouse", ...at };
  layoutReads.length = 0;
  counting = true;
  let claimed: boolean;
  try {
    // The panels call preventDefault on a press they take as the start of a resize.
    claimed = !target.dispatchEvent(new Ctor("pointerdown", init));
  } finally {
    counting = false;
  }
  target.dispatchEvent(new Ctor("pointerup", init));
  return Object.assign([...layoutReads], { claimed });
}

test("the shell mounted its panel groups and separators", () => {
  expect(w.document.querySelectorAll("[data-separator]").length + w.document.querySelectorAll("[role=separator]").length).toBeGreaterThan(0);
  expect(w.document.getElementById("m150")).not.toBeNull();
});

test("a press on a transcript paragraph, far from any separator, reads no layout", () => {
  const reads = press(w.document.getElementById("m150")!);
  expect({ layoutReadsOnPress: reads }).toEqual({ layoutReadsOnPress: [] });
});

// jsdom lays every element out at 0,0 with no size, so each separator's hit
// region is the 10px square around the origin. A press there is on a resize handle.
test("a press on a separator still starts a resize", () => {
  expect(press(w.document.getElementById("rail-sep")!, { clientX: 0, clientY: 0 }).claimed).toBe(true);
});

test("a press beside a separator, after the mouse moved there, still starts a resize", () => {
  const paragraph = w.document.getElementById("m0")!;
  paragraph.dispatchEvent(new w.PointerEvent("pointermove", { bubbles: true, clientX: 3, clientY: 0, pointerType: "mouse", buttons: 0 }));
  expect(press(paragraph, { clientX: 3, clientY: 0 }).claimed).toBe(true);
});

test("a touch press, which never hovers, still hit-tests", () => {
  expect(press(w.document.getElementById("m0")!, { clientX: 3, clientY: 0, pointerType: "touch" }).claimed).toBe(true);
});
