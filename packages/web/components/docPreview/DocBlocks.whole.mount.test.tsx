// A document is drawn to its end and in order, whatever is nested in what: lists, tables and boxes in cells, light and heavy.
// A list waits for what is inside its pieces, so one that misses the end of it holds everything below it for good.
// The documents are random and the same on every run: a failure names the seed that made it.
// Run: bun test components/docPreview/DocBlocks.whole.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { Block, DocPreviewData, ListInfo, Para } from "./model";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DocPreview: typeof import("./DocPreview").DocPreview;
let dom: import("jsdom").JSDOM;
let data: DocPreviewData = { blocks: [], notes: [], images: [], cut: false, left: [] };

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("./useDocPreview", () => ({ useDocPreview: () => ({ status: "ready", data }) }));

setDefaultTimeout(120_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "getComputedStyle", "getSelection"]) {
    Object.defineProperty(globalThis, key, { value: key.startsWith("get") ? (dom.window as any)[key].bind(dom.window) : (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  (globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  (globalThis as any).cancelAnimationFrame = (n: number) => clearTimeout(n);
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ DocPreview } = await import("./DocPreview"));
});
afterAll(() => closeDomWindow(dom));
let root: import("react-dom/client").Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
});

/** Waits on the clock, outside `act`: inside it React holds every update back until the scope ends, and the commits would run together. */
async function wait(ms: number) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  await new Promise((done) => setTimeout(done, ms));
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
}

let seed = 1;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
/** Paragraphs made so far, each marked with its number, and the line breaks in them (a line break is a unit of drawing). */
let made = 0;
let units = 0;

function para(list?: ListInfo): Para {
  const n = rnd() < 0.08 ? int(300, 900) : int(0, 30);
  units += n;
  return { k: "p", ...(list ? { list } : {}), runs: [{ k: "t", text: `<${made++}>${"x\n".repeat(n)}` }] };
}

function some(depth: number): Block[] {
  const kind = rnd();
  if (depth > 3 || kind < 0.5 || units > 30_000) return [para()];
  if (kind < 0.7) return Array.from({ length: int(1, 40) }, () => para({ ordered: false, level: int(0, 3), label: "-" }));
  if (kind < 0.8) return [{ k: "box", blocks: many(depth + 1, int(1, 8)) }];
  return [{ k: "table", rows: Array.from({ length: int(1, 14) }, () => ({ cells: Array.from({ length: int(1, 5) }, () => ({ blocks: many(depth + 1, int(0, 4)) })) })) }];
}
const many = (depth: number, n: number): Block[] => Array.from({ length: n }, () => some(depth)).flat();
const drawn = () => [...document.getElementById("root")!.textContent!.matchAll(/<(\d+)>/g)].map((m) => Number(m[1]));

/** Waits until every paragraph is on the page, or until none has come for `still` ms. */
async function settle(still: number) {
  let last = -1;
  for (let since = Date.now(); drawn().length < made && Date.now() - since < still; await wait(2)) {
    if (drawn().length === last) continue;
    last = drawn().length;
    since = Date.now();
  }
}

for (const strict of [false, true]) {
  test(`every random document is drawn to its end and in order${strict ? " (StrictMode)" : ""}`, async () => {
    let heavy = 0;
    for (let s = 1; s <= 20; s++) {
      seed = s * 7919;
      made = 0;
      units = 0;
      const blocks = many(0, int(1, 25));
      const notes = s % 2 ? [] : Array.from({ length: int(1, 6) }, (_, i) => ({ n: i + 1, blocks: many(2, 2) }));
      data = { blocks, notes, images: [], cut: false, left: [] };
      if (units > 2_000) heavy++;
      document.body.innerHTML = "<div id='root'></div>";
      root = createRoot(document.getElementById("root")!);
      const preview = <DocPreview url="https://x/doc.docx" name="doc.docx" />;
      act(() => root!.render(strict ? <React.StrictMode>{preview}</React.StrictMode> : preview));
      await settle(3_000);
      expect({ seed: s, drawn: drawn() }).toEqual({ seed: s, drawn: Array.from({ length: made }, (_, i) => i) });
      act(() => root!.unmount());
      root = null;
    }
    // Most of them are more than one frame of drawing, or nothing here waited for anything.
    expect(heavy).toBeGreaterThan(10);
  });
}
