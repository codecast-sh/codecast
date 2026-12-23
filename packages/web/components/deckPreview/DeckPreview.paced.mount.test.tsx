// What is on the page after each turn of the pacer: a slide, however heavy, comes onto it a piece at a time and its words
// are on it once at every moment, many slides near the view are drawn within a budget of the nearest, and the rows of a big
// table come a piece at a time. A piece is one commit, so what a commit adds is what one frame is made to draw.
// Run: bun test components/deckPreview/DeckPreview.paced.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { DeckPreviewData } from "./model";
import { parseDeckPreview } from "./parse";
import { deckOf, para, run, sp, table, tc, tr } from "./__tests__/deckFixture";
import { NEAR_UNITS, planOf } from "./slidePieces";
import { PIECE, rowWeight, shapeWeight } from "./weight";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DeckPreview: typeof import("./DeckPreview").DeckPreview;
let dom: import("jsdom").JSDOM;
let data: DeckPreviewData = { cx: 12_192_000, cy: 6_858_000, slides: [], layers: [], images: [], cut: false };

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
/** What waits in the pacer's line: each piece that asked and has neither run nor been taken out. */
let waiting = 0;
const pace = { ...(await import("../filePreview/pace")) };
mock.module("../filePreview/pace", () => ({
  ...pace,
  paced: (weight: number, run: () => void) => {
    waiting++;
    let open = true;
    const stop = pace.paced(weight, () => {
      open = false;
      waiting--;
      run();
    });
    return () => {
      if (open) waiting--;
      open = false;
      stop();
    };
  },
}));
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
  delete (globalThis as any).IntersectionObserver;
});
beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  waiting = 0;
});

function mount(node: import("react").ReactNode) {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  act(() => root!.render(node));
}
const card = () => <DeckPreview url="https://x/deck.pptx" name="deck.pptx" />;
const drawn = () => document.querySelector("[data-deck-preview]")!;
const sections = () => [...drawn().querySelectorAll("section.dk-slide")];
const turn = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
/** Turns of the event loop until nothing on the page changes for a while. */
async function settle(limit = 600) {
  let last = "";
  let quiet = 0;
  for (let i = 0; i < limit && quiet < 8; i++) {
    await turn();
    const now = String(drawn().getElementsByTagName("*").length);
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
}
/** What the page held after each commit that changed it. */
function commits(count: () => number, check?: () => void) {
  const seen: number[] = [];
  const observer = new MutationObserver(() => {
    seen.push(count());
    check?.();
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { seen, stop: () => observer.disconnect() };
}

type Seen = { cb: (e: any[]) => void; seen: Set<Element>; options: any };
function fakeObserver() {
  const all: Seen[] = [];
  (globalThis as any).IntersectionObserver = class {
    me: Seen;
    constructor(cb: (e: any[]) => void, options: any) { this.me = { cb, seen: new Set(), options }; all.push(this.me); }
    observe(el: Element) { this.me.seen.add(el); }
    unobserve(el: Element) { this.me.seen.delete(el); }
    disconnect() { this.me.seen.clear(); }
  };
  return all;
}

/** A shape of 24 line breaks: 55 units, and one line of text in the outline. */
const lines = (i: number, tag = "m") => sp({ name: `S${i}`, box: [(i % 10) * 1_000_000, Math.floor(i / 10) * 400_000, 900_000, 300_000], paras: para(run(`${tag}${i}x`) + "<a:br/>".repeat(24)) });
const occurrences = (text: string, what: string) => text.split(what).length - 1;
const sectionOf = (i: number) => sections()[i];

test("a heavy slide comes onto the page a piece at a time, its words are on the page once at every moment, and its outline goes with the last piece", async () => {
  const shapes = 150;
  data = await parseDeckPreview(deckOf({ slides: [Array.from({ length: shapes }, (_, i) => lines(i)).join(""), lines(0, "second")] }), "heavy.pptx");
  expect(shapeWeight(data.slides[0].shapes[0])).toBe(55);
  fakeObserver();
  const bad: string[] = [];
  const at = () => sectionOf(0)?.querySelectorAll(".dk-sh").length ?? 0;
  const log = commits(at, () => {
    const section = sectionOf(0);
    if (!section) return;
    const text = section.textContent ?? "";
    const n = at();
    for (let i = 0; i < shapes; i++) if (occurrences(text, `m${i}x`) !== 1) bad.push(`m${i}x ${occurrences(text, `m${i}x`)} times with ${n} drawn`);
    if ((section.querySelector(".dk-outline") !== null) !== (n < shapes)) bad.push(`outline ${section.querySelector(".dk-outline") !== null} with ${n} drawn`);
  });
  mount(card());
  // The render that makes the slide near draws none of it.
  expect(at()).toBe(0);
  expect(sectionOf(0).querySelector(".dk-outline")).not.toBeNull();
  await settle();
  log.stop();
  expect(bad).toEqual([]);
  expect(at()).toBe(shapes);
  expect(sectionOf(0).querySelector(".dk-outline")).toBeNull();
  const adds = log.seen.map((n, i) => n - (log.seen[i - 1] ?? 0)).filter((n) => n !== 0);
  // Each commit adds one piece: whole shapes of at most PIECE units.
  expect(Math.max(...adds)).toBeLessThanOrEqual(Math.floor(PIECE / 55));
  expect(adds.length).toBeGreaterThanOrEqual(Math.ceil(shapes / Math.floor(PIECE / 55)));
  expect(adds.reduce((a, b) => a + b, 0)).toBe(shapes);
});

test("a deck of slides all near the view draws the nearest to the middle within the budget, and a slide that leaves takes its waiting pieces with it", async () => {
  const slidesN = 40;
  data = await parseDeckPreview(deckOf({ slides: Array.from({ length: slidesN }, (_, s) => Array.from({ length: 40 }, (_, i) => lines(i, `s${s}m`)).join("")) }), "many.pptx");
  const weight = planOf(data.slides[0], data.layers).pieces.reduce((n, p) => n + p.weight, 0);
  const pieces = planOf(data.slides[0], data.layers).pieces.length;
  const K = Math.floor(NEAR_UNITS / weight);
  expect(K).toBeGreaterThanOrEqual(3);
  expect(K).toBeLessThanOrEqual(6);
  const observers = fakeObserver();
  mount(card());
  const scroll = document.querySelector(".deck-preview-scroll")!;
  let offset = 0;
  (scroll as any).getBoundingClientRect = () => ({ top: offset, bottom: offset + 300, left: 0, right: 100, width: 100, height: 300 });
  sections().forEach((el, i) => ((el as any).getBoundingClientRect = () => ({ top: i * 120, bottom: i * 120 + 100, left: 0, right: 100, width: 100, height: 100 })));
  const shapesIn = () => sections().map((s) => s.querySelectorAll(".dk-sh").length);
  const near = (on: number[], off: number[]) => act(() => observers[0].cb([...on.map((i) => ({ target: sectionOf(i), isIntersecting: true })), ...off.map((i) => ({ target: sectionOf(i), isIntersecting: false }))]));
  near(Array.from({ length: slidesN }, (_, i) => i), []);
  // No slide has a piece drawn by the render that made it near, and a few turns in, the first ones are partly drawn.
  expect(shapesIn().reduce((a, b) => a + b, 0)).toBe(0);
  await turn();
  await turn();
  // The view moves far away before they are done: the slides that left must not be drawn on.
  offset = 3000;
  const log = commits(() => shapesIn().reduce((a, b) => a + b, 0));
  near(Array.from({ length: 12 }, (_, i) => 20 + i), Array.from({ length: 20 }, (_, i) => i));
  // The slides that left have taken their pieces out of the line: only the slides drawn now, and the deck's own paging, wait.
  expect(waiting).toBeLessThanOrEqual(K);
  await settle();
  expect(waiting).toBe(0);
  log.stop();
  const order = [26, 25, 27, 24, 28, 23, 29];
  const expected = order.slice(0, K).sort((a, b) => a - b);
  expect(shapesIn().flatMap((n, i) => (n > 0 ? [i] : []))).toEqual(expected);
  expect(shapesIn().every((n) => n === 0 || n === 40)).toBe(true);
  // Every slide that is not drawn still has its words.
  expect(sectionOf(0).querySelector(".dk-outline")!.textContent).toContain("s0m0x");
  expect(sectionOf(30).querySelector(".dk-outline")!.textContent).toContain("s30m0x");
  // What came onto the page after the jump is the pieces of the slides drawn and nothing for those that left.
  const commitsAfter = log.seen.length;
  expect(commitsAfter).toBeLessThanOrEqual(K * pieces + K + 2);
});

test("the rows of a big table come a piece at a time after its frame, and their words are on the page once at every moment", async () => {
  const rowsN = 80;
  const cells = (r: number) => [0, 1, 2].map((c) => tc(`[${r}.${c}]`));
  data = await parseDeckPreview(deckOf({ slides: [table([0, 0, 9_000_000, 5_000_000], [3_000_000, 3_000_000, 3_000_000], Array.from({ length: rowsN }, (_, r) => tr(cells(r), 100_000)))] }), "table.pptx");
  const table0 = data.slides[0].shapes[0];
  expect(table0.k === "tbl" && rowWeight(table0.rows[0])).toBe(1 + 3 * 7);
  fakeObserver();
  const rows = () => sectionOf(0)?.querySelectorAll("tr").length ?? 0;
  const bad: string[] = [];
  const log = commits(rows, () => {
    const section = sectionOf(0);
    if (!section) return;
    const text = section.textContent ?? "";
    for (let r = 0; r < rowsN; r++) for (let c = 0; c < 3; c++) if (occurrences(text, `[${r}.${c}]`) !== 1) bad.push(`[${r}.${c}] ${occurrences(text, `[${r}.${c}]`)} times with ${rows()} rows`);
  });
  mount(card());
  // Not a row, not even the frame, in the render that makes the slide near.
  expect(rows()).toBe(0);
  expect(sectionOf(0).querySelector(".dk-sh")).toBeNull();
  await settle();
  log.stop();
  expect(bad).toEqual([]);
  expect(rows()).toBe(rowsN);
  expect(sectionOf(0).querySelector(".dk-outline")).toBeNull();
  const adds = log.seen.map((n, i) => n - (log.seen[i - 1] ?? 0)).filter((n) => n > 0);
  expect(Math.max(...adds)).toBeLessThanOrEqual(Math.ceil(PIECE / 22));
  expect(adds.length).toBeGreaterThanOrEqual(5);
  expect(adds.reduce((a, b) => a + b, 0)).toBe(rowsN);
});

test("many tables on one slide come one after the other and not all at once", async () => {
  const tables = 30;
  const one = (t: number) => table([0, t * 100_000, 900_000, 90_000], [450_000, 450_000], Array.from({ length: 20 }, (_, r) => tr([tc(`t${t}r${r}a`), tc(`t${t}r${r}b`)], 4_000)));
  data = await parseDeckPreview(deckOf({ slides: [Array.from({ length: tables }, (_, t) => one(t)).join("")] }), "tables.pptx");
  fakeObserver();
  const rows = () => sectionOf(0)?.querySelectorAll("tr").length ?? 0;
  const log = commits(rows);
  mount(card());
  expect(rows()).toBe(0);
  await settle();
  log.stop();
  expect(rows()).toBe(tables * 20);
  const adds = log.seen.map((n, i) => n - (log.seen[i - 1] ?? 0)).filter((n) => n > 0);
  expect(Math.max(...adds)).toBeLessThanOrEqual(Math.ceil(PIECE / 15) + 1);
});

test("when the view comes to rest the slides drawn are chosen again for where it is, and another deck in the card starts over", async () => {
  const build = (tag: string) => parseDeckPreview(deckOf({ slides: Array.from({ length: 40 }, (_, s) => Array.from({ length: 40 }, (_, i) => lines(i, `${tag}${s}m`)).join("")) }), "rest.pptx");
  data = await build("a");
  const observers = fakeObserver();
  mount(card());
  const scroll = document.querySelector(".deck-preview-scroll")!;
  let offset = 0;
  (scroll as any).getBoundingClientRect = () => ({ top: offset, bottom: offset + 300, left: 0, right: 100, width: 100, height: 300 });
  sections().forEach((el, i) => ((el as any).getBoundingClientRect = () => ({ top: i * 120, bottom: i * 120 + 100, left: 0, right: 100, width: 100, height: 100 })));
  const drawnSlides = () => sections().flatMap((s, i) => (s.querySelector(".dk-sh") ? [i] : []));
  act(() => observers[0].cb(sections().map((target) => ({ target, isIntersecting: true }))));
  await settle();
  expect(drawnSlides()).toEqual([0, 1, 2, 3, 4]);
  // The view moves with no slide crossing the edge of the near set: nothing is told, and when it stops the choice is made again.
  offset = 3000;
  act(() => void scroll.dispatchEvent(new window.Event("scroll")));
  await act(async () => void (await new Promise((r) => setTimeout(r, 250))));
  await settle();
  expect(drawnSlides()).toEqual([24, 25, 26, 27, 28]);
  // Another deck in the same card: what was near is forgotten, and the first slides are drawn until the page says more.
  data = await build("b");
  act(() => root!.render(card()));
  await settle();
  expect(drawnSlides()).toEqual([0, 1, 2]);
  expect(sectionOf(0).textContent).toContain("b0m0x");
});
