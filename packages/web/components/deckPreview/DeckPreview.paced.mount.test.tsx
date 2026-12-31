// What is on the page after each turn of the pacer: a slide, however heavy, comes onto it a piece at a time and its words
// are on it once at every moment, many slides near the view are drawn within a budget of the nearest, and the rows of a big
// table come a piece at a time. A piece is one commit, so what a commit adds is what one frame is made to draw.
// Run: bun test components/deckPreview/DeckPreview.paced.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { DeckPreviewData } from "./model";
import { parseDeckPreview } from "./parse";
import { deckOf, masterOf, para, run, sp, table, tc, tr } from "./__tests__/deckFixture";
import { NEAR_UNITS, planOf } from "./slidePieces";
import { PIECE, rowWeight, shapeWeight } from "./weight";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DeckPreview: typeof import("./DeckPreview").DeckPreview;
let dom: import("jsdom").JSDOM;
let data: DeckPreviewData = { cx: 12_192_000, cy: 6_858_000, slides: [], layers: [], images: [], cut: false, left: [] };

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

test("when the view is resized the slides drawn are chosen again for where it is", async () => {
  data = await parseDeckPreview(deckOf({ slides: Array.from({ length: 40 }, (_, s) => Array.from({ length: 40 }, (_, i) => lines(i, `r${s}m`)).join("")) }), "resize.pptx");
  const observers = fakeObserver();
  /** What each resize observer of the page watches, and what it calls when that changes: only what was observed is told. */
  const sizes: Array<{ cb: () => void; seen: Set<Element> }> = [];
  const before = (globalThis as any).ResizeObserver;
  (globalThis as any).ResizeObserver = class {
    me: { cb: () => void; seen: Set<Element> };
    constructor(cb: () => void) { this.me = { cb, seen: new Set() }; sizes.push(this.me); }
    observe(el: Element) { this.me.seen.add(el); }
    disconnect() { this.me.seen.clear(); }
    unobserve(el: Element) { this.me.seen.delete(el); }
  };
  try {
    mount(card());
    const scroll = document.querySelector(".deck-preview-scroll")!;
    let offset = 0;
    (scroll as any).getBoundingClientRect = () => ({ top: offset, bottom: offset + 300, left: 0, right: 100, width: 100, height: 300 });
    sections().forEach((el, i) => ((el as any).getBoundingClientRect = () => ({ top: i * 120, bottom: i * 120 + 100, left: 0, right: 100, width: 100, height: 100 })));
    act(() => observers[0].cb(sections().map((target) => ({ target, isIntersecting: true }))));
    await settle();
    expect(drawnSlides()).toEqual([0, 1, 2, 3, 4]);
    // The window grows and the view now spans other slides, with none crossing the edge of the near set: when it stops changing the choice is made again.
    offset = 3000;
    act(() => sizes.forEach((o) => o.seen.has(scroll) && o.cb()));
    await act(async () => void (await new Promise((r) => setTimeout(r, 250))));
    await settle();
    expect(drawnSlides()).toEqual([24, 25, 26, 27, 28]);
  } finally {
    (globalThis as any).ResizeObserver = before;
  }
});

test("another deck in the card takes the place of the slides drawn, and the first commit after the swap draws none of it", async () => {
  const build = (tag: string) => parseDeckPreview(deckOf({ slides: Array.from({ length: 3 }, (_, s) => Array.from({ length: 40 }, (_, i) => lines(i, `${tag}${s}m`)).join("")) }), "swap.pptx");
  data = await build("a");
  mount(card());
  await settle();
  expect(sections().map((s) => s.querySelectorAll(".dk-sh").length)).toEqual([40, 40, 40]);
  data = await build("b");
  const at = () => document.querySelectorAll(".dk-sh").length;
  const log = commits(at);
  act(() => root!.render(card()));
  // What the first commit after the swap holds: the shapes of the old deck are gone, and none of the new one is in yet.
  expect(at()).toBe(0);
  expect(sectionOf(0).querySelector(".dk-outline")).not.toBeNull();
  await settle();
  log.stop();
  expect(sections().map((s) => s.querySelectorAll(".dk-sh").length)).toEqual([40, 40, 40]);
  expect(sectionOf(0).textContent).toContain("b0m0x");
  expect(Math.max(...log.seen.map((n, i) => n - (log.seen[i - 1] ?? 0)))).toBeLessThanOrEqual(3 * (Math.ceil(PIECE / 55) + 1));
});

/** A layout of the near slides: where each one is, as the page would measure it, against a view from 0 to 300. */
function place(rects: (i: number) => [number, number]) {
  const scroll = document.querySelector(".deck-preview-scroll")!;
  (scroll as any).getBoundingClientRect = () => ({ top: 0, bottom: 300, left: 0, right: 100, width: 100, height: 300 });
  sections().forEach((el, i) => {
    const [top, bottom] = rects(i);
    (el as any).getBoundingClientRect = () => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top });
  });
}
const manySlides = (n: number) => parseDeckPreview(deckOf({ slides: Array.from({ length: n }, (_, s) => Array.from({ length: 40 }, (_, i) => lines(i, `s${s}m`)).join("")) }), "many.pptx");
const drawnSlides = () => sections().flatMap((s, i) => (s.querySelector(".dk-sh") ? [i] : []));
const allNear = (observers: ReturnType<typeof fakeObserver>) => act(() => observers[observers.length - 1].cb(sections().map((target) => ({ target, isIntersecting: true }))));

test("of the slides near the view the drawn ones are those in the view first, then the nearest to its middle", async () => {
  data = await manySlides(40);
  const observers = fakeObserver();
  mount(card());
  // Slide 3 is taller than the view and spans it (its middle is far from the view's), slides 30 to 39 lie just below it, close to its middle.
  place((i) => (i === 3 ? [-1500, 350] : i >= 30 && i < 40 ? [400 + (i - 30) * 10, 450 + (i - 30) * 10] : [100_000 + i, 100_050 + i]));
  allNear(observers);
  await settle();
  expect(drawnSlides()).toContain(3);
  expect(drawnSlides()).not.toContain(39);
  // Slides in the view: the ones nearest its middle, whatever their order in the deck.
  place((i) => (i >= 10 && i < 20 ? [(i - 10) * 28, (i - 10) * 28 + 20] : [100_000 + i, 100_050 + i]));
  allNear(observers);
  act(() => void document.querySelector(".deck-preview-scroll")!.dispatchEvent(new window.Event("scroll")));
  await act(async () => void (await new Promise((r) => setTimeout(r, 250))));
  await settle();
  const K = Math.floor(NEAR_UNITS / planOf(data.slides[0], data.layers).pieces.reduce((n, p) => n + p.weight, 0));
  expect(drawnSlides()).toEqual([15, 14, 16, 13, 17, 12, 18, 11].slice(0, K).sort((a, b) => a - b));
});

test("a slide that leaves is taken off the page, and one that comes back is drawn again from its outline a piece at a time", async () => {
  data = await manySlides(2);
  const observers = fakeObserver();
  mount(card());
  const tell = (on: boolean) => act(() => observers[0].cb([{ target: sectionOf(0), isIntersecting: on }]));
  tell(true);
  await settle();
  expect(sectionOf(0).querySelectorAll(".dk-sh")).toHaveLength(40);
  tell(false);
  await settle();
  expect(sectionOf(0).querySelectorAll(".dk-sh")).toHaveLength(0);
  expect(sectionOf(0).querySelector(".dk-outline")).not.toBeNull();
  tell(true);
  // Back near: nothing of it in the render that made it near, and then a piece at a time.
  expect(sectionOf(0).querySelectorAll(".dk-sh")).toHaveLength(0);
  const log = commits(() => sectionOf(0).querySelectorAll(".dk-sh").length);
  await settle();
  log.stop();
  expect(sectionOf(0).querySelectorAll(".dk-sh")).toHaveLength(40);
  expect(log.seen.length).toBeGreaterThan(3);
});

test("the title of a slide is on the page once while the rest of it comes in", async () => {
  const head = sp({ name: "Title", ph: 'type="title"', paras: para(run("TheTitle")) });
  data = await parseDeckPreview(deckOf({ slides: [head + Array.from({ length: 60 }, (_, i) => lines(i)).join("")] }), "titled.pptx");
  fakeObserver();
  const bad: string[] = [];
  const log = commits(() => sectionOf(0)?.querySelectorAll(".dk-sh").length ?? 0, () => {
    const n = occurrences(sectionOf(0)?.textContent ?? "", "TheTitle");
    if (n !== 1) bad.push(`${n} times with ${sectionOf(0)?.querySelectorAll(".dk-sh").length} drawn`);
  });
  mount(card());
  await settle();
  log.stop();
  expect(log.seen.length).toBeGreaterThan(3);
  expect(bad).toEqual([]);
});

test("a slide's own shapes are told from those of its layers: the words of a shape not yet on the page are in the outline once", async () => {
  const layer = Array.from({ length: 5 }, (_, i) => lines(i, "layer")).join("");
  data = await parseDeckPreview(deckOf({ slides: [Array.from({ length: 30 }, (_, i) => lines(i, "own")).join("")], master: masterOf(layer) }), "layers.pptx");
  expect(data.slides[0].layers.length).toBeGreaterThan(0);
  fakeObserver();
  const bad: string[] = [];
  const log = commits(() => sectionOf(0)?.querySelectorAll(".dk-sh").length ?? 0, () => {
    const text = sectionOf(0)?.textContent ?? "";
    for (let i = 0; i < 30; i++) if (occurrences(text, `own${i}x`) !== 1) bad.push(`own${i}x ${occurrences(text, `own${i}x`)} times with ${sectionOf(0).querySelectorAll(".dk-sh").length} drawn`);
  });
  mount(card());
  await settle();
  log.stop();
  expect(log.seen.length).toBeGreaterThan(3);
  expect(bad).toEqual([]);
  expect(sectionOf(0).querySelectorAll(".dk-sh")).toHaveLength(35);
});

test("the observer watches a screen and a half beyond the scroll area, not the window", async () => {
  data = await manySlides(3);
  const observers = fakeObserver();
  mount(card());
  expect(observers[0].options.rootMargin).toBe("150% 0px");
  expect(observers[0].options.root).toBe(document.querySelector(".deck-preview-scroll"));
});

test("a long deck is put on the page in pieces, and no more than a piece of slides at once", async () => {
  data = await parseDeckPreview(deckOf({ slides: Array.from({ length: 450 }, (_, i) => sp({ box: [0, 0, 100, 100], paras: para(run(`n${i}`)) })) }), "long.pptx");
  fakeObserver();
  const log = commits(() => sections().length);
  mount(card());
  expect(sections()).toHaveLength(100);
  await settle();
  log.stop();
  expect(sections()).toHaveLength(450);
  const adds = log.seen.map((n, i) => n - (log.seen[i - 1] ?? 0)).filter((n) => n > 0);
  expect(Math.max(...adds)).toBeLessThanOrEqual(200);
  expect(adds.length).toBeGreaterThanOrEqual(2);
});

test("when the view is still it is chosen again once, after the last scroll; and the card lets go of the scroll area when it closes", async () => {
  data = await manySlides(10);
  const observers = fakeObserver();
  const delays = new Map<unknown, number>();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  (globalThis as any).setTimeout = (f: any, ms?: number, ...rest: any[]) => {
    const id = realSet(f, ms, ...rest);
    if (ms === 120) delays.set(id, 120);
    return id;
  };
  (globalThis as any).clearTimeout = (id: any) => {
    delays.delete(id);
    return realClear(id);
  };
  try {
    mount(card());
    allNear(observers);
    const scroll = document.querySelector(".deck-preview-scroll")!;
    const scrolled = () => act(() => void scroll.dispatchEvent(new window.Event("scroll")));
    scrolled();
    scrolled();
    scrolled();
    // Three scrolls wait on one timer: each takes the one before it out.
    expect(delays.size).toBe(1);
    act(() => root!.unmount());
    root = null;
    expect(delays.size).toBe(0);
    // And the card no longer listens.
    scroll.dispatchEvent(new window.Event("scroll"));
    expect(delays.size).toBe(0);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

test("another deck in the card forgets the slides that were near: one with fewer slides is read without trouble", async () => {
  data = await manySlides(30);
  const observers = fakeObserver();
  mount(card());
  allNear(observers);
  await settle();
  data = await manySlides(3);
  act(() => root!.render(card()));
  await settle();
  // The page tells which of the new deck's slides are near: the old ones, which are not there any more, must not be asked for.
  act(() => observers[observers.length - 1].cb([{ target: sectionOf(1), isIntersecting: true }]));
  await settle();
  expect(sections()).toHaveLength(3);
  expect(drawnSlides()).toContain(1);
});
