// A long document is drawn a piece at a time, and a piece that is finished is not drawn again when the next arrives: the
// cost of the last piece must not grow with the pieces before it (49,900 paragraphs took 13 s when it did).
// Run: bun test components/docPreview/DocBlocks.pieces.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { DocPreviewData } from "./model";
import { parseDocPreview } from "./parse";
import { docxOf, p, r } from "./__tests__/docxFixture";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DocPreview: typeof import("./DocPreview").DocPreview;
let dom: import("jsdom").JSDOM;
let data: DocPreviewData = { blocks: [], notes: [], images: [], cut: false, left: [] };
/** How many times each piece's list of groups was walked to draw it: once for each render of that piece. */
const drawn = new Map<unknown[], number>();

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("./useDocPreview", () => ({ useDocPreview: () => ({ status: "ready", data }) }));
const real = { ...(await import("./layout")) };
mock.module("./layout", () => ({
  ...real,
  piecesOf: <T,>(items: readonly T[], ends: readonly number[]) =>
    real.piecesOf(items, ends).map((piece) => {
      Object.defineProperty(piece, "map", {
        value(...args: Parameters<T[]["map"]>) {
          drawn.set(piece, (drawn.get(piece) ?? 0) + 1);
          return Array.prototype.map.apply(piece, args);
        },
      });
      return piece;
    }),
}));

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
  drawn.clear();
});

test("each finished piece of a long document is drawn once, however many pieces arrive after it", async () => {
  data = await parseDocPreview(docxOf(Array.from({ length: 1_000 }, (_, i) => p(r(`Paragraph ${i}`))).join("")), "long.docx");
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  act(() => root!.render(<DocPreview url="https://x/doc.docx" name="doc.docx" />));
  for (let i = 0; i < 100; i++) await act(async () => void (await new Promise((done) => setTimeout(done, 0))));
  expect(document.querySelectorAll("[data-doc-preview] p").length).toBe(1_000);
  const counts = [...drawn.values()];
  expect(counts.length).toBeGreaterThan(5);
  expect(counts.every((n) => n === 1)).toBe(true);
});
