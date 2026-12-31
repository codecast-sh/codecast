// Random decks (groups in groups, tables, inherited placeholders, pictures whose part is missing, shapes the page
// only marks) read and drawn: every slide of the model, and every text in it, reaches the page once and in order,
// with and without StrictMode (which draws everything twice and must not double a thing).
// Run: bun test components/deckPreview/DeckPreview.random.test.tsx
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { DeckPreviewData, Shape } from "./model";
import { parseDeckPreview } from "./parse";
import { deckOf, frameOf, grp, imageRel, para, pic, run, sp, table, tc, tr } from "./__tests__/deckFixture";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DeckPreview: typeof import("./DeckPreview").DeckPreview;
let dom: import("jsdom").JSDOM;
let data: DeckPreviewData;

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("./useDeckPreview", () => ({ useDeckPreview: () => ({ status: "ready", data }) }));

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
  (URL as any).createObjectURL = () => "blob:test/0";
  (URL as any).revokeObjectURL = () => {};
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ DeckPreview } = await import("./DeckPreview"));
});
afterAll(() => closeDomWindow(dom));
let root: import("react-dom/client").Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
});

/** A small, repeatable random number generator. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function randomDeck(seed: number) {
  const r = rng(seed);
  const pick = (n: number) => Math.floor(r() * n);
  let token = 0;
  const word = () => `w${seed}x${token++}`;
  const text = (paras = 1 + pick(3)) => Array.from({ length: paras }, () => para(run(word()) + (r() < 0.4 ? run(` ${word()}`, 'b="1"') : ""), r() < 0.3 ? `<a:pPr lvl="${pick(3)}"/>` : "")).join("");
  const box = (): [number, number, number, number] => [pick(8_000_000), pick(4_000_000), 300_000 + pick(3_000_000), 300_000 + pick(2_000_000)];
  const cell = () => tc(word(), r() < 0.2 ? 'gridSpan="2"' : "");
  const shape = (depth: number): string => {
    const n = pick(depth < 3 ? 9 : 7);
    switch (n) {
      case 0: return sp({ name: "Title", ph: 'type="title"', paras: text(1) });
      case 1: return sp({ name: "Body", ph: 'idx="1"', paras: text() });
      case 2: return sp({ name: "Box", box: box(), geom: ["rect", "ellipse", "roundRect", "star5"][pick(4)], paras: text() });
      case 3: return sp({ name: "Empty", ph: 'idx="1"', paras: para("") });
      case 4: return table(box(), [1_000_000, 1_000_000], Array.from({ length: 1 + pick(3) }, () => tr([cell(), cell()])));
      case 5: return pic("rIdGone", box(), word());
      case 6: return frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", box());
      default: {
        const b = box();
        const inner = Array.from({ length: 1 + pick(3) }, () => shape(depth + 1)).join("");
        return grp(b, r() < 0.5 ? b : [0, 0, 1000 + pick(1000), 1000 + pick(1000)], inner, r() < 0.3 ? `rot="${pick(21_600_000)}"` : "");
      }
    }
  };
  const slides = Array.from({ length: 2 + pick(5) }, () => Array.from({ length: pick(7) }, () => shape(0)).join(""));
  const notes: Record<number, string> = {};
  slides.forEach((_, i) => { if (r() < 0.4) notes[i] = word(); });
  const rels: Record<number, string> = {};
  slides.forEach((_, i) => { if (r() < 0.5) rels[i] = imageRel("rIdGone", "../media/missing.png"); });
  return deckOf({ slides, notes, slideRels: rels });
}

/** The words of a shape, in the order the page draws them. */
function wordsOf(s: Shape, number: number): string[] {
  const paras = s.k === "sp" ? (s.text?.paras ?? []) : s.k === "tbl" ? s.rows.flatMap((row) => row.cells.flatMap((c) => c.paras)) : [];
  return paras.map((p) => p.runs.map((x) => (x.eq ? "Equation" : x.n ? String(number) : x.t)).join(""));
}

for (const strict of [false, true]) {
  test(`random decks draw every slide and every text once and in order${strict ? ", in StrictMode" : ""}`, async () => {
    let words = 0;
    for (let seed = 1; seed <= 25; seed++) {
      data = await parseDeckPreview(randomDeck(seed), `r${seed}.pptx`);
      document.body.innerHTML = "<div id='root'></div>";
      root = createRoot(document.getElementById("root")!);
      const card = <DeckPreview url="https://x/d.pptx" name="d.pptx" />;
      act(() => root!.render(strict ? <React.StrictMode>{card}</React.StrictMode> : card));
      for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));

      const sections = [...document.querySelectorAll("section.dk-slide")];
      expect(sections).toHaveLength(data.slides.length);
      data.slides.forEach((slide, i) => {
        const frame = sections[i].querySelector(".dk-frame")!.cloneNode(true) as HTMLElement;
        frame.querySelectorAll(".dk-mark, .dk-ph").forEach((m) => m.remove());
        const expected = [...slide.layers.flatMap((l) => data.layers[l].flatMap((s) => wordsOf(s, i + 1))), ...slide.shapes.flatMap((s) => wordsOf(s, i + 1))].join("");
        words += expected.length;
        expect(frame.textContent).toBe(expected);
        expect(sections[i].getAttribute("aria-label")).toStartWith(`Slide ${i + 1} of ${data.slides.length}`);
        expect(sections[i].querySelector("details")?.textContent ?? "").toBe(slide.notes ? `Notes${slide.notes}` : "");
      });
      act(() => root!.unmount());
      root = null;
    }
    // The generator really made decks with words in them.
    expect(words).toBeGreaterThan(1000);
  });
}
