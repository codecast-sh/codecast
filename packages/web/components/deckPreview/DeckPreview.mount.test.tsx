// The slides in a DOM: what a deck draws as (a labelled region per slide, a heading for its title, pictures,
// tables, links, notes), which slides are drawn while the others hold their space, what each way of failing says,
// and what one broken file does to the card around it.
// Run: bun test components/deckPreview/DeckPreview.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { PreviewFailure } from "../filePreview/failure";
import type { DeckPreviewData } from "./model";
import { parseDeckPreview } from "./parse";
import { SAMPLE_TITLES, richDeck } from "./__tests__/sampleDeck";
import { deckOf, linkRel, para, run, sp, table, tc, title, tr } from "./__tests__/deckFixture";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DeckPreview: typeof import("./DeckPreview").DeckPreview;
let dom: import("jsdom").JSDOM;
let data: DeckPreviewData = { cx: 12_192_000, cy: 6_858_000, slides: [], layers: [], images: [], cut: false, left: [] };
/** When set, the hook answers with this instead of a ready file. */
let failed: PreviewFailure | null = null;
let loading = false;

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("./useDeckPreview", () => ({ useDeckPreview: () => (loading ? { status: "loading" } : failed ? { status: "failed", failure: failed } : { status: "ready", data }) }));

// The setup loads jsdom and React, which takes longer than the 5 second default on a busy machine.
setDefaultTimeout(120_000);
const made: string[] = [];
const revoked: string[] = [];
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
  // jsdom has no object URLs; the page makes one per image and must release each.
  (URL as any).createObjectURL = () => { const url = `blob:test/${made.length}`; made.push(url); return url; };
  (URL as any).revokeObjectURL = (url: string) => void revoked.push(url);
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ DeckPreview } = await import("./DeckPreview"));
});
afterAll(() => closeDomWindow(dom));
beforeEach(() => {
  failed = null;
  loading = false;
  made.length = 0;
  revoked.length = 0;
});
let root: import("react-dom/client").Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  delete (globalThis as any).IntersectionObserver;
});

function mount(node: import("react").ReactNode) {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  act(() => root!.render(node));
}
const card = (over: Partial<Parameters<typeof DeckPreview>[0]> = {}) => <DeckPreview url="https://x/deck.pptx" name="deck.pptx" {...over} />;
const rich = async () => (data = await parseDeckPreview(richDeck(), "rich.pptx"));
const drawn = () => document.querySelector("[data-deck-preview]")!;
const slideAt = (i: number) => drawn().querySelectorAll("section.dk-slide")[i]!;
const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0)))); };

test("every slide is a labelled region with its number and its title, and the title is a heading", async () => {
  await rich();
  mount(card());
  await settle();
  const slides = [...drawn().querySelectorAll("section.dk-slide")];
  expect(slides).toHaveLength(SAMPLE_TITLES.length);
  expect(slides.map((s) => s.getAttribute("aria-label"))).toEqual(SAMPLE_TITLES.map((title, i) => `Slide ${i + 1} of ${SAMPLE_TITLES.length}: ${title}`));
  expect(slides.map((s) => s.querySelector("h3")?.textContent)).toEqual(SAMPLE_TITLES);
  expect(slides.map((s) => s.querySelector(".dk-num")!.textContent)).toEqual(SAMPLE_TITLES.map((_, i) => String(i + 1)));
});

test("a slide is a box of the deck's own proportions, and its shapes are placed by percent of its width", async () => {
  await rich();
  mount(card());
  await settle();
  const frame = slideAt(0).querySelector(".dk-frame") as HTMLElement;
  expect(frame.style.aspectRatio).toBe("12192000 / 6858000");
  const first = slideAt(0).querySelector(".dk-sh") as HTMLElement;
  expect(first.style.left).toMatch(/cqw$/);
  expect(first.style.width).toMatch(/cqw$/);
});

test("bullets, numbers, a table with a joined cell, a picture, shapes, a placeholder mark, a hidden tag and notes are drawn", async () => {
  await rich();
  mount(card());
  await settle();
  const bullets = slideAt(1);
  expect([...bullets.querySelectorAll(".dk-bullet .dk-mark")].map((m) => m.textContent)).toEqual(["•", "•", "•", "•", "1.", "2."]);
  const table = slideAt(4).querySelector("table")!;
  expect([...table.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["Region", "Q1", "Q2", "Change"]);
  expect(table.querySelector("[colspan='3']")?.textContent).toBe("Total, all regions");
  expect(slideAt(3).querySelector("img")!.getAttribute("alt")).toBe("A blue to green gradient standing in for a chart");
  expect(slideAt(5).querySelectorAll(".dk-sh").length).toBeGreaterThanOrEqual(8);
  expect(slideAt(7).querySelector(".dk-ph")!.getAttribute("aria-label")).toBe("Chart");
  expect(slideAt(7).querySelector(".dk-hidden")!.textContent).toBe("Hidden");
  expect(slideAt(0).querySelector(".dk-hidden")).toBeNull();
  expect(slideAt(0).querySelector("details.dk-notes")!.textContent).toContain("Walk through the three regions.");
  expect(slideAt(1).querySelector("details")).toBeNull();
});

test("a slide keeps the deck's own background, whatever theme the app is in", async () => {
  await rich();
  mount(card());
  await settle();
  expect((slideAt(6).querySelector(".dk-frame") as HTMLElement).style.backgroundColor).toBe("rgb(31, 42, 68)");
  expect((slideAt(0).querySelector(".dk-frame") as HTMLElement).style.backgroundColor).toBe("rgb(255, 255, 255)");
});

test("a link opens in a new tab without telling the page it came from, and carries nothing but the vetted address", async () => {
  await rich();
  mount(card());
  await settle();
  const links = [...drawn().querySelectorAll("a")];
  expect(links).toHaveLength(1);
  expect(links[0].getAttribute("href")).toBe("https://example.com/dashboard");
  expect(links[0].getAttribute("target")).toBe("_blank");
  expect(links[0].getAttribute("rel")).toBe("noopener noreferrer nofollow");
});

test("text is text: markup in a deck is shown as the words it is, and nothing runs", async () => {
  const hostile = '<img src=x onerror="window.__ran = 1"><script>window.__ran = 2</script>';
  data = await parseDeckPreview(deckOf({ slides: [sp({ name: "t", ph: 'type="title"', paras: para(run(hostile.replace(/</g, "&lt;").replace(/>/g, "&gt;"))) })] }), "a.pptx");
  mount(card());
  await settle();
  expect(slideAt(0).querySelector("h3")!.textContent).toBe(hostile);
  expect(drawn().querySelector("script")).toBeNull();
  expect(drawn().querySelector("img")).toBeNull();
  expect((window as any).__ran).toBeUndefined();
});

test("a link to a script is no link", async () => {
  data = await parseDeckPreview(deckOf({ slides: [sp({ name: "t", ph: 'idx="1"', paras: para(`<a:r><a:rPr lang="en-US"><a:hlinkClick r:id="rIdBad"/></a:rPr><a:t>go</a:t></a:r>`) })], slideRels: { 0: linkRel("rIdBad", "javascript:alert(1)") } }), "a.pptx");
  mount(card());
  await settle();
  expect(drawn().querySelector("a")).toBeNull();
  expect(drawn().textContent).toContain("go");
});

test("the page and its components never set markup from a file: no dangerouslySetInnerHTML, innerHTML or eval anywhere in the preview", () => {
  const dir = import.meta.dir;
  const files = readdirSync(dir).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f));
  expect(files.length).toBeGreaterThan(15);
  for (const file of files) expect(readFileSync(join(dir, file), "utf8")).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
});

test("a picture is one object URL made from its bytes and let go when the card closes", async () => {
  await rich();
  mount(card());
  await settle();
  expect(made).toHaveLength(1);
  expect(slideAt(3).querySelector("img")!.getAttribute("src")).toBe(made[0]);
  expect(revoked).toEqual([]);
  act(() => root!.unmount());
  root = null;
  expect(revoked).toEqual(made);
});

test("the scroll area takes the keyboard and is named", async () => {
  await rich();
  mount(card());
  const scroll = drawn().querySelector(".deck-preview-scroll")!;
  expect(scroll.getAttribute("tabindex")).toBe("0");
  expect(scroll.getAttribute("role")).toBe("region");
  expect(scroll.getAttribute("aria-label")).toBe("Presentation");
});

// ── Which slides are drawn ──────────────────────────────────────────────────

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
const manySlides = (n: number) => deckOf({ slides: Array.from({ length: n }, (_, i) => title(`Slide title ${i}`) + sp({ name: "Content", ph: 'idx="1"', paras: para(run(`body of slide ${i}`)) })) });

test("only the slides near the view are drawn; the others hold their space and keep their words for a screen reader", async () => {
  data = await parseDeckPreview(manySlides(20), "long.pptx");
  const observers = fakeObserver();
  mount(card());
  await settle();
  const slots = () => [...drawn().querySelectorAll("section.dk-slide")];
  // Before the page has said anything, the first few are drawn and the rest are outlines.
  expect(slots().map((s) => s.querySelector(".dk-sh") !== null)).toEqual(Array.from({ length: 20 }, (_, i) => i < 3));
  expect(observers).toHaveLength(1);
  expect(observers[0].options.rootMargin).toBe("150% 0px");
  expect(observers[0].seen.size).toBe(20);
  // Every slide, drawn or not, keeps its aspect ratio, so the scroll height does not move.
  expect(new Set(slots().map((s) => (s.querySelector(".dk-frame") as HTMLElement).style.aspectRatio)).size).toBe(1);
  // An undrawn slide still has its title and its words as text, and the same label.
  const far = slots()[15];
  expect(far.getAttribute("aria-label")).toBe("Slide 16 of 20: Slide title 15");
  expect(far.querySelector(".dk-outline h3")!.textContent).toBe("Slide title 15");
  expect(far.querySelector(".dk-outline")!.textContent).toContain("body of slide 15");
  // A slide that comes near is drawn, and one that leaves is undrawn again.
  const enter = (i: number, on: boolean) => act(() => observers[0].cb([{ target: slots()[i], isIntersecting: on }]));
  enter(15, true);
  // Not in the render that made it near: the pacer lets its first piece through in a turn of its own.
  expect(slots()[15].querySelector(".dk-sh")).toBeNull();
  expect(slots()[15].querySelector(".dk-outline")).not.toBeNull();
  await settle();
  expect(slots()[15].querySelector(".dk-sh")).not.toBeNull();
  expect(slots()[15].querySelector(".dk-outline")).toBeNull();
  enter(0, false);
  expect(slots()[0].querySelector(".dk-sh")).toBeNull();
  expect(slots()[0].querySelector(".dk-outline")!.textContent).toContain("body of slide 0");
  act(() => root!.unmount());
  root = null;
  expect(observers[0].seen.size).toBe(0);
});

test("a deck of a thousand slides is put on the page a piece at a time, every slide in the end and in order, and draws a few of them", async () => {
  data = await parseDeckPreview(manySlides(1000), "long.pptx");
  fakeObserver();
  mount(card());
  const first = drawn().querySelectorAll("section.dk-slide").length;
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(500);
  await settle();
  const slots = [...drawn().querySelectorAll("section.dk-slide")];
  expect(slots).toHaveLength(1000);
  expect(slots.map((s) => s.getAttribute("data-dk-slot"))).toEqual(Array.from({ length: 1000 }, (_, i) => String(i)));
  expect(drawn().querySelectorAll(".dk-sh").length).toBeLessThan(20);
});

// ── States ──────────────────────────────────────────────────────────────────

test("loading says so", () => {
  loading = true;
  mount(card());
  expect(document.body.textContent).toBe("Loading…");
});

test("an empty deck says so", async () => {
  data = await parseDeckPreview(deckOf({ slides: [] }), "a.pptx");
  mount(card());
  expect(document.body.textContent).toBe("Empty presentation");
});

test("each way of failing says what went wrong in the words the other previews use", () => {
  const says = (failure: PreviewFailure) => {
    failed = failure;
    mount(card());
    return document.body.textContent;
  };
  expect(says({ message: "x", code: "encrypted" })).toBe("This presentation is password protected");
  expect(says({ message: "x", code: "too-large", limitBytes: 10 * 1024 * 1024 })).toBe("Too large to preview (over 10 MB)");
  expect(says({ message: "x", code: "too-large" })).toBe("Too large to preview");
  expect(says({ message: "x", code: "invalid" })).toBe("Can't read this file");
  expect(says({ message: "x", code: "download" })).toContain("Couldn't load this file");
  expect(says({ message: "x", code: "timeout" })).toContain("Took too long to open");
});

test("a failure another try can fix has Retry, and one it cannot does not; Download sits beside both", () => {
  const buttons = (failure: PreviewFailure) => {
    failed = failure;
    mount(card({ actions: <button>Download</button> }));
    return [...document.querySelectorAll("button")].map((b) => b.textContent);
  };
  expect(buttons({ message: "x", code: "download" })).toEqual(["Retry", "Download"]);
  expect(buttons({ message: "x", code: "timeout" })).toEqual(["Retry", "Download"]);
  expect(buttons({ message: "x", code: "encrypted" })).toEqual(["Download"]);
  expect(buttons({ message: "x", code: "too-large" })).toEqual(["Download"]);
  expect(buttons({ message: "x", code: "invalid" })).toEqual(["Download"]);
});

test("a caller can draw a failure in its own style", () => {
  failed = { message: "x", code: "invalid" };
  mount(card({ failure: ({ message }) => <p id="mine">{message}</p> }));
  expect(document.getElementById("mine")!.textContent).toBe("Can't read this file");
});

test("a deck cut in its text or shapes, with every slide there, does not say that slides are missing", async () => {
  await rich();
  data = { ...data, cut: true };
  mount(card({ actions: <button>Download</button> }));
  await settle();
  expect(drawn().textContent).toContain("Some of this presentation is not shown");
  expect(drawn().textContent).not.toContain("first part");
  data = { ...data, cut: true, stopped: true };
  mount(card());
  expect(drawn().textContent).toContain("Showing the first part of this presentation");
  expect(drawn().textContent).not.toContain("is not shown");
});

test("a deck that was cut says so and offers Download beside it, and one that was not says nothing", async () => {
  await rich();
  data = { ...data, cut: true, stopped: true };
  mount(card({ actions: <button>Download</button> }));
  await settle();
  expect(drawn().textContent).toContain("Showing the first part of this presentation");
  expect([...drawn().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
  data = { ...data, cut: false, stopped: undefined };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().textContent).not.toContain("Showing the first part");
  expect(drawn().textContent).not.toContain("is not shown");
});

test("a deck cut before its first whole slide is not called empty", () => {
  data = { ...data, slides: [], cut: true, stopped: true };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().textContent).toContain("Showing the first part of this presentation");
  expect(document.body.textContent).not.toContain("Empty presentation");
  expect([...drawn().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
});

test("what the deck holds and the page does not draw is said in one line with Download beside it, and a deck that holds nothing of it says nothing", async () => {
  await rich();
  data = { ...data, left: ["comments", "shapes"] };
  mount(card({ actions: <button>Download</button> }));
  await settle();
  const note = drawn().querySelector("[data-deck-left]");
  expect(note?.textContent).toBe("Comments and shapes aren't shown");
  expect(note?.parentElement?.parentElement?.querySelector("button")?.textContent).toBe("Download");
  data = { ...data, left: [] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().querySelector("[data-deck-left]")).toBeNull();
  expect(drawn().textContent).not.toContain("aren't shown");
});

test("a deck that was cut and left things out says both, in one line", async () => {
  await rich();
  data = { ...data, cut: true, stopped: true, left: ["comments"] };
  mount(card({ actions: <button>Download</button> }));
  await settle();
  const line = drawn().querySelector("[data-deck-cut]")!.parentElement!.parentElement!;
  expect(line.textContent).toContain("Showing the first part of this presentation \u00b7 Comments aren't shown");
  expect(line.querySelector("button")?.textContent).toBe("Download");
});

test("a deck with shapes drawn in a plainer form says so, beside what is left out", async () => {
  await rich();
  mount(card());
  await settle();
  expect(drawn().querySelector("[data-deck-simpler]")!.textContent).toBe("Some shapes are drawn in a simpler form");
  data = { ...data, left: ["comments"] };
  mount(card());
  expect(drawn().querySelector("[data-deck-simpler]")!.parentElement!.textContent).toBe("Comments aren't shown \u00b7 Some shapes are drawn in a simpler form");
  data = { ...data, left: [], simpler: undefined };
  mount(card());
  expect(drawn().querySelector("[data-deck-simpler]")).toBeNull();
});

test("a bullet and a list number start where the paragraph does, as wide as the indent, so the words begin at the margin", async () => {
  const at = '<a:pPr marL="457200" indent="-457200"><a:buAutoNum type="arabicPeriod"/></a:pPr>';
  data = await parseDeckPreview(deckOf({ slides: [sp({ txBox: true, box: [0, 0, 6096000, 1000000], paras: para(run("First"), at) + para(run("Second"), at) })] }), "a.pptx");
  mount(card());
  await settle();
  const marks = [...slideAt(0).querySelectorAll<HTMLElement>(".dk-mark")];
  expect(marks.map((m) => m.textContent)).toEqual(["1.", "2."]);
  for (const m of marks) {
    // The indent is taken off once, by the paragraph: the mark has no margin of its own.
    expect(m.style.marginLeft).toBe("");
    expect(m.style.minWidth).toBe("3.75cqw");
    expect(m.parentElement!.style.paddingLeft).toBe("0cqw");
  }
});

test("the words on a line are drawn with it, in the box the line crosses", async () => {
  const ln = '<a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>';
  const words = para(run("Phase two starts"));
  data = await parseDeckPreview(deckOf({ slides: [sp({ box: [1219200, 0, 6096000, 0], geom: "line", ln, paras: words }), sp({ box: [1219200, 0, 0, 3000000], geom: "line", ln, paras: words })] }), "a.pptx");
  mount(card());
  await settle();
  for (const i of [0, 1]) {
    expect(slideAt(i).querySelector<HTMLElement>(".dk-line")!.style.borderTop).toContain("solid");
    expect(slideAt(i).querySelector(".dk-text")!.textContent).toBe("Phase two starts");
  }
  expect(slideAt(0).querySelector(".dk-text")!.parentElement!.style.left).toBe("10cqw");
  // A line that stands straight up leaves no width to wrap in.
  expect([0, 1].map((i) => slideAt(i).querySelector(".dk-text")!.classList.contains("dk-nowrap"))).toEqual([false, true]);
});

test("a box that does not wrap keeps each paragraph on one line, a bulleted one included, and an ordinary box wraps", async () => {
  const css = document.createElement("style");
  css.textContent = readFileSync(new URL("./deckPreview.css", import.meta.url), "utf8");
  document.head.append(css);
  try {
    const bullet = '<a:pPr marL="342900" indent="-342900"><a:buChar char="-"/></a:pPr>';
    const paras = para(run("Two words")) + para(run("Two more"), bullet);
    const box = (body: string) => sp({ txBox: true, box: [0, 0, 100000, 100000], paras, body });
    data = await parseDeckPreview(deckOf({ slides: [box('wrap="none"'), box("")] }), "a.pptx");
    mount(card());
    await settle();
    const spaces = (i: number) => [slideAt(i).querySelector(".dk-p")!, slideAt(i).querySelector(".dk-bullet .dk-run")!].map((e) => getComputedStyle(e).whiteSpace);
    expect(spaces(0)).toEqual(["pre", "pre"]);
    expect(spaces(1)).toEqual(["pre-wrap", "pre-wrap"]);
  } finally {
    css.remove();
  }
});

test("a slide number field shows the number the deck gives the slide", async () => {
  const field = sp({ txBox: true, box: [0, 0, 100, 100], paras: '<a:p><a:fld id="{2}" type="slidenum"><a:rPr/><a:t>7</a:t></a:fld></a:p>' });
  data = await parseDeckPreview(deckOf({ slides: [field, field] }), "a.pptx");
  mount(card());
  await settle();
  expect([0, 1].map((i) => slideAt(i).querySelector(".dk-text")!.textContent)).toEqual(["1", "2"]);
  data = { ...data, slides: data.slides.map((s, i) => ({ ...s, number: 5 + i })) };
  mount(card());
  await settle();
  expect([0, 1].map((i) => slideAt(i).querySelector(".dk-text")!.textContent)).toEqual(["5", "6"]);
});

test("a deck with no slides that left something out is not called empty", () => {
  data = { ...data, slides: [], cut: false, stopped: undefined, left: ["other"] };
  mount(card({ actions: <button>Download</button> }));
  expect(document.body.textContent).not.toContain("Empty presentation");
  expect(drawn().textContent).toContain("Some content isn't shown");
  expect([...drawn().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
});

test("a slide the page cannot draw takes down only itself, and a deck it cannot draw only its own card", async () => {
  await rich();
  const errors = console.error;
  console.error = () => {};
  try {
    // A shape of a kind the page has never heard of: that slide's body throws, the others stay.
    data = { ...data, slides: data.slides.map((s, i) => (i === 1 ? { ...s, shapes: [null as never] } : s)) };
    mount(<div><span id="beside">beside</span>{card()}</div>);
    await settle();
    expect(slideAt(0).querySelector("h3")!.textContent).toBe("Quarterly review");
    expect(slideAt(1).querySelector(".dk-broken")).not.toBeNull();
    expect(slideAt(2).querySelector("h3")!.textContent).toBe("Two columns");
    // A slide the page cannot even label takes the card.
    data = { ...data, slides: [null as never] };
    mount(<div><span id="beside">beside</span>{card()}</div>);
    await settle();
  } finally {
    console.error = errors;
  }
  expect(document.getElementById("beside")!.textContent).toBe("beside");
  expect(document.body.textContent).toContain("Can't read this file");
});

// ── Text in a flipped shape, and text that runs top to bottom ───────────────

const box = { x: 0, y: 0, w: 1_000_000, h: 500_000 };
const words = (t: string) => ({ paras: [{ runs: [{ t }], sz: 18, c: "#000000", f: "sans" as const }], anchor: "t" as const, ins: [0, 0, 0, 0] as [number, number, number, number] });
async function drawOne(shape: Record<string, unknown>) {
  data = { cx: 12_192_000, cy: 6_858_000, layers: [], images: [], cut: false, left: [], slides: [{ title: "", layers: [], shapes: [shape as never] }] };
  mount(card());
  await settle();
  return slideAt(0).querySelector(".dk-sh") as HTMLElement;
}

test("text is never mirrored: a horizontal flip leaves it as it is, a vertical flip turns it upside down, both turn it as the box does", async () => {
  const turn = async (flips: Record<string, true>) => {
    const sh = await drawOne({ k: "sp", ...box, ...flips, geom: "rect", text: words("Hello") });
    return { box: sh.style.transform, text: (sh.querySelector(".dk-text") as HTMLElement).style.transform };
  };
  expect(await turn({})).toEqual({ box: "", text: "" });
  // Mirrored with the box: undone in the text, which then reads as it should.
  expect(await turn({ fh: true })).toEqual({ box: "scaleX(-1)", text: "scaleX(-1)" });
  // Flipped over with the box: a half turn is what PowerPoint draws, which is the flip and a mirror on top of it.
  expect(await turn({ fv: true })).toEqual({ box: "scaleY(-1)", text: "scaleX(-1)" });
  // Both flips are a half turn of the box, and so of the text.
  expect(await turn({ fh: true, fv: true })).toEqual({ box: "scaleX(-1) scaleY(-1)", text: "" });
});

test("a mark for something the page cannot draw is never mirrored or turned over, and a picture keeps both its flips", async () => {
  const mark = async (flips: Record<string, true>) => (await drawOne({ k: "ph", ...box, ...flips, what: "chart" })).querySelector<HTMLElement>(".dk-ph")!.style.transform;
  expect(await mark({})).toBe("");
  expect(await mark({ fh: true })).toBe("scaleX(-1)");
  expect(await mark({ fv: true })).toBe("scaleY(-1)");
  expect(await mark({ fh: true, fv: true })).toBe("scaleX(-1) scaleY(-1)");
  const png = Uint8Array.from([137, 80, 78, 71]);
  data = { cx: 12_192_000, cy: 6_858_000, layers: [], images: [{ bytes: png, type: "image/png" } as never], cut: false, left: [], slides: [{ title: "", layers: [], shapes: [{ k: "pic", ...box, fh: true, fv: true, at: 0, alt: "p" } as never] }] };
  mount(card());
  await settle();
  const sh = slideAt(0).querySelector<HTMLElement>(".dk-sh")!;
  expect(sh.style.transform).toBe("scaleX(-1) scaleY(-1)");
  expect(sh.querySelector<HTMLElement>(".dk-img")!.style.transform).toBe("");
});

test("text that runs top to bottom is drawn so, and the other way up for vert270", async () => {
  const style = async (vert: 90 | 270 | "ea" | undefined, flips: Record<string, true> = {}) => {
    const sh = await drawOne({ k: "sp", ...box, ...flips, geom: "rect", text: { ...words("Tall"), ...(vert ? { vert } : {}) } });
    const t = sh.querySelector<HTMLElement>(".dk-text")!;
    return { mode: t.style.writingMode, transform: t.style.transform, orientation: t.style.textOrientation };
  };
  expect(await style(undefined)).toEqual({ mode: "", transform: "", orientation: "" });
  // vert and vert270 turn every character on its side, East Asian ones too, and eaVert leaves them upright.
  expect(await style(90)).toEqual({ mode: "vertical-rl", transform: "", orientation: "sideways" });
  expect(await style("ea")).toEqual({ mode: "vertical-rl", transform: "", orientation: "" });
  expect(await style(270)).toEqual({ mode: "vertical-rl", transform: "rotate(180deg)", orientation: "sideways" });
  expect(await style(270, { fh: true })).toEqual({ mode: "vertical-rl", transform: "scaleX(-1) rotate(180deg)", orientation: "sideways" });
});

test("a paragraph that ends a cut body is drawn with an ellipsis after its text, in a bullet too, and the others are not", async () => {
  const para = (text: string, extra = {}) => ({ runs: [{ t: text }], sz: 18, c: "#000000", f: "sans" as const, ...extra });
  const sh = await drawOne({ k: "sp", ...box, geom: "rect", text: { paras: [para("one"), para("two"), para("three", { cut: true }), para("bullet", { cut: true, bu: { t: "-" } })], anchor: "t", ins: [0, 0, 0, 0] } });
  expect([...sh.querySelectorAll(".dk-p")].map((p) => p.textContent)).toEqual(["one", "two", "three\u2026", "-bullet\u2026"]);
});

test("a cropped picture is drawn larger than its box and moved, so that only the part kept shows, and an uncropped one fills its box", async () => {
  const png = Uint8Array.from([137, 80, 78, 71]);
  const draw = async (crop: [number, number, number, number] | undefined) => {
    data = { cx: 12_192_000, cy: 6_858_000, layers: [], images: [{ bytes: png, type: "image/png" } as never], cut: false, left: [], slides: [{ title: "", layers: [], shapes: [{ k: "pic", ...box, at: 0, alt: "p", ...(crop ? { crop } : {}) } as never] }] };
    mount(card());
    await settle();
    return slideAt(0).querySelector<HTMLElement>(".dk-img")!.style;
  };
  const whole = await draw(undefined);
  expect([whole.width, whole.height, whole.left, whole.top]).toEqual(["100%", "100%", "0px", "0px"]);
  // A fifth cut from the left and a quarter from the top: the picture is a quarter and a third larger than the box.
  const cut = await draw([0.2, 0.25, 0, 0]);
  expect([cut.width, cut.height]).toEqual(["125%", "133.3333%"]);
  expect([cut.left, cut.top]).toEqual(["-25%", "-33.3333%"]);
});
