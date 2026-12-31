// What a thing weighs is what it costs to put on the page, and the page's cost is its elements: every kind of shape, paragraph,
// bullet, run and cell is drawn here, and the elements it made are counted against its weight. A kind that makes much more
// than its weight says (a table of 64 columns and one empty row made 67 elements for a weight of 2) is a hole a file can fill.
// The weight may be under the count by a constant, so that a change of markup does not reopen it, and over it by any amount.
// Run: bun test components/deckPreview/SlideView.elements.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { Cell, Para, Row, Shape, Slide } from "./model";
import { drawnWeight } from "./weight";

/** Elements the page may make for one unit of weight. */
const ELEMENTS_PER_UNIT = 2;

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let SlideDraw: typeof import("./SlideView").SlideDraw;
let dom: import("jsdom").JSDOM;

setDefaultTimeout(60_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MutationObserver", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: key.startsWith("get") ? (dom.window as any)[key].bind(dom.window) : (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  (globalThis as any).cancelAnimationFrame = (n: number) => clearTimeout(n);
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ SlideDraw } = await import("./SlideView"));
});
afterAll(() => closeDomWindow(dom));
let root: import("react-dom/client").Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
});

const box = { x: 0, y: 0, w: 1_000_000, h: 1_000_000 };
const para = (runs: Para["runs"], extra: Partial<Para> = {}): Para => ({ runs, sz: 18, c: "#000000", f: "sans", ...extra });
const text = (paras: Para[], extra = {}) => ({ paras, anchor: "t" as const, ins: [0, 0, 0, 0] as [number, number, number, number], ...extra });
const cell = (paras: Para[], extra: Partial<Cell> = {}): Cell => ({ paras, ...extra });
const row = (cells: Cell[]): Row => ({ h: 100_000, cells });
const many = <T,>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));

const KINDS: Array<[string, Shape]> = [
  ["a shape with nothing in it", { ...box, k: "sp", geom: "rect" }],
  ["a line", { ...box, k: "sp", geom: "line", ln: { c: "#000000", w: 1 } }],
  ["a line with words on it", { ...box, k: "sp", geom: "line", ln: { c: "#000000", w: 1 }, text: text([para([{ t: "a" }])]) }],
  ["a shape of one empty paragraph", { ...box, k: "sp", geom: "rect", text: text([para([])]) }],
  ["a shape of many empty paragraphs", { ...box, k: "sp", geom: "rect", text: text(many(50, () => para([]))) }],
  ["a paragraph of one run", { ...box, k: "sp", geom: "rect", text: text([para([{ t: "a" }])]) }],
  ["a cut paragraph", { ...box, k: "sp", geom: "rect", text: text([para([{ t: "a" }], { cut: true })]) }],
  ["a paragraph of many one-letter runs", { ...box, k: "sp", geom: "rect", text: text([para(many(100, (i) => ({ t: "a", b: i % 2 ? (true as const) : undefined })))]) }],
  ["a paragraph of links", { ...box, k: "sp", geom: "rect", text: text([para(many(100, () => ({ t: "a", href: "https://example.com/" })))]) }],
  ["a paragraph of equations", { ...box, k: "sp", geom: "rect", text: text([para(many(100, () => ({ t: "", eq: true as const })))]) }],
  ["a paragraph of slide numbers", { ...box, k: "sp", geom: "rect", text: text([para(many(100, () => ({ t: "", n: true as const })))]) }],
  ["bullets with one run", { ...box, k: "sp", geom: "rect", text: text(many(50, () => para([{ t: "a" }], { bu: { t: "-" }, ind: -300_000 })))}],
  ["bullets with many runs", { ...box, k: "sp", geom: "rect", text: text(many(10, () => para(many(20, () => ({ t: "a", i: true as const })), { bu: { t: "1." } })))}],
  ["a bullet with nothing after it", { ...box, k: "sp", geom: "rect", text: text(many(50, () => para([], { bu: { t: "-" } }))) }],
  ["a title", { ...box, k: "sp", geom: "rect", text: text(many(10, () => para([{ t: "a" }])), { head: true }) }],
  ["a picture", { ...box, k: "pic", at: 0, alt: "x" }],
  ["a picture of an ellipse with a line", { ...box, k: "pic", at: 0, alt: "x", geom: "ellipse", ln: { c: "#000", w: 1 } }],
  ["a mark in place of what is not drawn", { ...box, k: "ph", what: "chart", alt: "x" }],
  ["a table of 64 columns and one empty row", { ...box, k: "tbl", cols: many(64, () => 10_000), rows: [row([])] }],
  ["a table of 64 columns and no rows", { ...box, k: "tbl", cols: many(64, () => 10_000), rows: [] }],
  ["a table of 64 columns, one row of empty cells", { ...box, k: "tbl", cols: many(64, () => 10_000), rows: [row(many(64, () => cell([])))] }],
  ["a table of one column and many empty rows", { ...box, k: "tbl", cols: [10_000], rows: many(200, () => row([cell([para([])])])) }],
  ["a table of cells with a run each", { ...box, k: "tbl", cols: many(5, () => 10_000), rows: many(10, () => row(many(5, () => cell([para([{ t: "a" }])], { head: true })))) }],
  ["cells with many paragraphs", { ...box, k: "tbl", cols: [10_000, 10_000], rows: [row(many(2, () => cell(many(50, () => para([{ t: "a" }])))))] }],
];

/** The elements the page makes for one shape in a slide of its own, once the whole of it is drawn. */
async function elementsOf(shape: Shape): Promise<number> {
  const slide: Slide = { title: "", layers: [], shapes: [shape] };
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  const d = { cx: 12_192_000, urls: ["blob:x"], number: 1 };
  act(() => root!.render(<SlideDraw slide={slide} layers={[]} d={d} near />));
  // Turns of the event loop until the pieces are all in and the outline has gone.
  for (let i = 0; i < 400 && (document.querySelector(".dk-outline") || i < 2); i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  expect(document.querySelector(".dk-outline")).toBeNull();
  const n = document.getElementById("root")!.getElementsByTagName("*").length;
  root!.unmount();
  root = null;
  return n;
}

for (const [name, shape] of KINDS) {
  test(`${name}: the page makes no more elements than its weight allows`, async () => {
    const elements = await elementsOf(shape);
    const weight = drawnWeight(shape);
    expect(elements).toBeGreaterThan(0);
    expect(weight * ELEMENTS_PER_UNIT).toBeGreaterThanOrEqual(elements);
  });
}

test("the kinds hold what the page makes of a shape: each of the shapes of the model is among them", () => {
  const seen = new Set(KINDS.map(([, s]) => (s.k === "sp" ? (s.text ? "text" : s.geom) : s.k)));
  for (const k of ["rect", "line", "text", "pic", "tbl", "ph"]) expect(seen.has(k)).toBe(true);
});
