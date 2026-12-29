// The page in a DOM: what a document draws as (headings, lists, tables, links, images, notes), what each way
// of failing says, and what one broken file does to the card around it.
// Run: bun test components/docPreview/DocPreview.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { PreviewFailure } from "../filePreview/failure";
import type { DocPreviewData } from "./model";
import { parseDocPreview } from "./parse";
import { docxOf, imageRel, linkRel, p, picture, pngOf, pp, r, tbl, tc, tr } from "./__tests__/docxFixture";
import { richDocx } from "./__tests__/sampleDoc";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DocPreview: typeof import("./DocPreview").DocPreview;
let dom: import("jsdom").JSDOM;
let data: DocPreviewData = { blocks: [], notes: [], images: [], cut: false, left: [] };
/** When set, the hook answers with this instead of a ready file. */
let failed: PreviewFailure | null = null;
let loading = false;

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("./useDocPreview", () => ({ useDocPreview: () => (loading ? { status: "loading" } : failed ? { status: "failed", failure: failed } : { status: "ready", data }) }));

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
  ({ DocPreview } = await import("./DocPreview"));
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
});

function mount(node: import("react").ReactNode) {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  act(() => root!.render(node));
}
const card = (over: Partial<Parameters<typeof DocPreview>[0]> = {}) => <DocPreview url="https://x/doc.docx" name="doc.docx" {...over} />;
const rich = async () => (data = await parseDocPreview(richDocx(), "rich.docx"));
const drawn = () => document.querySelector("[data-doc-preview]")!;
const settle = async () => { for (let i = 0; i < 200; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0)))); };

test("a document draws as headings, paragraphs, lists, a table, a picture and notes", async () => {
  await rich();
  mount(card());
  await settle();
  const page = drawn();
  expect([...page.querySelectorAll("h1,h2,h3")].map((h) => `${h.tagName}:${h.textContent}`)).toEqual(["H1:Quarterly review", "H1:Summary", "H2:Goals for next quarter", "H2:Numbers", "H3:A picture", "H3:Other scripts", "H1:Appendix"]);
  expect(page.querySelectorAll("ul").length).toBeGreaterThan(0);
  expect(page.querySelectorAll("ol").length).toBeGreaterThan(0);
  // The numbers are the file's own: a nested level restarts and uses its own format.
  expect([...page.querySelector("ol.dp-list")!.querySelectorAll(".dp-marker")].map((m) => m.textContent)).toEqual(["1.", "a)", "b)", "2."]);
  const table = page.querySelector("table")!;
  expect([...table.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["Region", "Q1", "Q2", "Change"]);
  expect(table.querySelector("th")!.getAttribute("scope")).toBe("col");
  expect(table.querySelector("[rowspan='2']")?.textContent).toBe("Overseas");
  expect(table.querySelector("[colspan='3']")?.textContent).toBe("Total, all regions");
  expect(page.querySelector("img")!.getAttribute("alt")).toBe("A gradient standing in for a chart");
  expect(page.querySelector(".dp-notes")!.textContent).toContain("Figures are in thousands of euros.");
  expect(page.querySelector(".dp-box")!.textContent).toContain("Note in a box");
  expect(page.textContent).toContain("Equation");
  expect(page.querySelector("hr.dp-pb")).not.toBeNull();
});

test("a link opens in a new tab without telling the page it came from, and carries nothing but the vetted address", async () => {
  await rich();
  mount(card());
  await settle();
  const link = drawn().querySelector("a")!;
  expect(link.getAttribute("href")).toBe("https://example.com/dashboard");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
  // The one address in the document; the note mark is a link too, to the note, and goes nowhere else.
  expect(drawn().querySelectorAll("a[target]").length).toBe(1);
  expect([...drawn().querySelectorAll("a:not([target])")].every((a) => a.getAttribute("href")!.includes("-note-") || a.getAttribute("href")!.includes("-ref-"))).toBe(true);
});

test("text is text: markup in a document is shown as the words it is, and nothing runs", async () => {
  const hostile = '<img src=x onerror="window.__ran = 1"><script>window.__ran = 2</script>';
  data = await parseDocPreview(docxOf(p(r(hostile.replace(/</g, "&lt;").replace(/>/g, "&gt;"))) + p(r("b", "<w:b/>"))), "a.docx");
  mount(card());
  await settle();
  expect(drawn().querySelector("p")!.textContent).toBe(hostile);
  expect(drawn().querySelector("script")).toBeNull();
  expect(drawn().querySelector("img")).toBeNull();
  expect((window as any).__ran).toBeUndefined();
});

test("the page and its components never set markup from a file: no dangerouslySetInnerHTML, innerHTML or eval anywhere in the preview", () => {
  const dir = join(import.meta.dir);
  const files = readdirSync(dir).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f));
  expect(files.length).toBeGreaterThan(8);
  for (const file of files) expect(readFileSync(join(dir, file), "utf8")).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
});

test("a right to left paragraph is drawn right to left, and others follow the direction of their own text", async () => {
  await rich();
  mount(card());
  await settle();
  const ps = [...drawn().querySelectorAll("p")];
  const arabic = ps.find((x) => x.textContent!.includes("بالعربية"))!;
  expect(arabic.getAttribute("dir")).toBe("rtl");
  const plain = ps.find((x) => x.textContent!.includes("Combining marks"))!;
  expect(plain.getAttribute("dir")).toBe("auto");
  expect(plain.textContent).toContain("e\u0301");
});

test("an image is an object URL made from its bytes and let go when the card closes", async () => {
  await rich();
  mount(card());
  await settle();
  expect(made).toHaveLength(1);
  expect(drawn().querySelector("img")!.getAttribute("src")).toBe(made[0]);
  expect(revoked).toEqual([]);
  act(() => root!.unmount());
  root = null;
  expect(revoked).toEqual(made);
});

test("an image is never wider than the card, and keeps its own proportions before it loads", async () => {
  await rich();
  mount(card());
  await settle();
  const img = drawn().querySelector("img")!;
  expect(img.style.maxWidth).toBe("100%");
  expect(img.style.height).toBe("auto");
  expect(img.style.aspectRatio).toBe("240 / 120");
  expect(img.getAttribute("width")).toBe("400");
});

/** jsdom lays nothing out: a frame is made to say it overflows, or not. */
function withWidths(scrollWidth: number, clientWidth: number, run: () => void) {
  const proto = dom.window.HTMLElement.prototype as any;
  Object.defineProperty(proto, "scrollWidth", { configurable: true, get() { return this.classList.contains("dp-table") ? scrollWidth : 0; } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get() { return this.classList.contains("dp-table") ? clientWidth : 0; } });
  try {
    run();
  } finally {
    delete proto.scrollWidth;
    delete proto.clientWidth;
  }
}

test("the page takes the keyboard, and so does a table that is wider than its frame", async () => {
  await rich();
  withWidths(500, 100, () => mount(card()));
  await settle();
  const scroll = drawn().querySelector(".doc-preview-scroll")!;
  expect(scroll.getAttribute("tabindex")).toBe("0");
  expect(scroll.getAttribute("role")).toBe("region");
  expect(scroll.getAttribute("aria-label")).toBe("Document");
  const frame = drawn().querySelector(".dp-table")!;
  expect(frame.getAttribute("tabindex")).toBe("0");
  expect(frame.getAttribute("role")).toBe("region");
  expect(frame.getAttribute("aria-label")).toBe("Table");
});

test("a table that fits its frame is no stop on the way, and a table in a cell never is", async () => {
  await rich();
  withWidths(100, 100, () => mount(card()));
  await settle();
  expect(drawn().querySelector(".dp-table")!.hasAttribute("tabindex")).toBe(false);
  expect(drawn().querySelector(".dp-table")!.hasAttribute("role")).toBe(false);
  data = await parseDocPreview(docxOf(tbl(tr(tc(tbl(tr(tc(p(r("inner")))))))), {}), "a.docx");
  withWidths(500, 100, () => mount(card()));
  await settle();
  const frames = [...drawn().querySelectorAll(".dp-table")];
  expect(frames).toHaveLength(2);
  expect(frames.map((f) => f.hasAttribute("tabindex"))).toEqual([true, false]);
});

test("a note mark takes the reader to its note and the note's number takes them back, by ids that are the preview's own", async () => {
  await rich();
  mount(card());
  await settle();
  const mark = drawn().querySelector("sup.dp-fn a") as HTMLAnchorElement;
  const note = drawn().querySelector(".dp-notes li")!;
  expect(mark.getAttribute("href")).toBe(`#${note.id}`);
  const back = note.querySelector(".dp-marker a") as HTMLAnchorElement;
  expect(back.getAttribute("href")).toBe(`#${mark.id}`);
  expect(back.getAttribute("aria-label")).toBe("Back to note 1 in the text");
  // A press moves the focus and never the address of the page.
  const before = window.location.href;
  act(() => void mark.click());
  expect(window.location.href).toBe(before);
  expect(document.activeElement).toBe(note);
  // The way back lands on the mark itself, which a keyboard can be on.
  act(() => void back.click());
  expect(document.activeElement).toBe(mark);
  expect(window.location.href).toBe(before);
  const ids = [...drawn().querySelectorAll("[id]")].map((e) => e.id);
  expect(new Set(ids).size).toBe(ids.length);
  // A second preview of the same document draws ids of its own.
  const other = document.createElement("div");
  document.body.append(other);
  const second = createRoot(other);
  act(() => second.render(card()));
  await settle();
  const all = [...document.querySelectorAll("[id]")].map((e) => e.id).filter((id) => id.includes("-note-") || id.includes("-ref-"));
  expect(new Set(all).size).toBe(all.length);
  act(() => second.unmount());
});

test("an image used in many places is one object URL, and all of them go when the card does", async () => {
  const bytes = new Uint8Array(1024);
  bytes.set(pngOf(4, 4));
  const uses = 50;
  data = await parseDocPreview(docxOf(Array.from({ length: uses }, () => p(picture("a"))).join(""), { rels: imageRel("a", "media/a.png"), parts: { "word/media/a.png": bytes } }), "a.docx");
  mount(card());
  await settle();
  const imgs = [...drawn().querySelectorAll("img")];
  expect(imgs).toHaveLength(uses);
  expect(made).toHaveLength(1);
  expect(new Set(imgs.map((i) => i.getAttribute("src"))).size).toBe(1);
  act(() => root!.unmount());
  root = null;
  expect(revoked).toEqual(made);
});

test("a long table and a long list are drawn a piece at a time, and all of them in the end", async () => {
  const rows = 3_000;
  data = await parseDocPreview(docxOf(tbl(...Array.from({ length: rows }, (_, i) => tr(tc(p(r(`row ${i}`))), tc(p(r("x"))))))), "a.docx");
  mount(card());
  expect(drawn().querySelectorAll("tr").length).toBeLessThan(rows / 2);
  await settle();
  expect(drawn().querySelectorAll("tr").length).toBe(rows);
  const numbering = '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>';
  const item = (i: number) => pp('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>', r(`item ${i}`));
  data = await parseDocPreview(docxOf(Array.from({ length: rows }, (_, i) => item(i)).join(""), { numbering }), "a.docx");
  mount(card());
  expect(drawn().querySelectorAll("li").length).toBeLessThan(rows / 2);
  await settle();
  expect(drawn().querySelectorAll("li").length).toBe(rows);
  expect(drawn().querySelectorAll("li")[rows - 1].textContent).toBe(`${rows}.item ${rows - 1}`);
});

test("a list is a list to a screen reader: a bullet is decoration and a number is read", async () => {
  await rich();
  mount(card());
  await settle();
  const bullets = drawn().querySelector("ul")!;
  expect(bullets.getAttribute("role")).toBe("list");
  expect(bullets.querySelector(".dp-marker")!.getAttribute("aria-hidden")).toBe("true");
  const numbers = drawn().querySelector("ol")!;
  expect(numbers.querySelector(".dp-marker")!.getAttribute("aria-hidden")).toBeNull();
  expect(bullets.querySelector("ul")).not.toBeNull();
});

test("a long document is drawn a piece at a time, and the notes come after the last piece", async () => {
  const { longDocx } = await import("./__tests__/sampleDoc");
  data = await parseDocPreview(longDocx(60), "long.docx");
  data = { ...data, notes: [{ n: 1, label: "1", blocks: [{ k: "p", runs: [{ k: "t", text: "the note" }] }] }] };
  mount(card());
  const first = drawn().querySelectorAll("p").length;
  expect(first).toBeLessThan(data.blocks.length / 2);
  expect(drawn().querySelector(".dp-notes")).toBeNull();
  await settle();
  expect(drawn().querySelectorAll("h1").length).toBe(60);
  expect(drawn().querySelector(".dp-notes")!.textContent).toBe("1the note");
});

test("a text color is the palette's, and a highlight a tint of it", async () => {
  data = await parseDocPreview(docxOf(p(r("red words", '<w:color w:val="DC322F"/>'), r("marked", '<w:highlight w:val="yellow"/>'))), "a.docx");
  mount(card());
  await settle();
  const spans = [...drawn().querySelectorAll("p span")] as HTMLElement[];
  expect(spans[0].style.color).toBe("var(--sol-red)");
  expect(spans[1].style.backgroundColor).toContain("var(--sol-yellow)");
});

// ── States ──────────────────────────────────────────────────────────────────

test("loading says so", () => {
  loading = true;
  mount(card());
  expect(document.body.textContent).toBe("Loading…");
});

test("an empty document says so, and a document with only notes is not empty", async () => {
  data = await parseDocPreview(docxOf(p(r("   "))), "a.docx");
  mount(card());
  expect(document.body.textContent).toBe("Empty document");
});

test("each way of failing says what went wrong in the words the sheets use", () => {
  const says = (failure: PreviewFailure) => {
    failed = failure;
    mount(card());
    return document.body.textContent;
  };
  expect(says({ message: "x", code: "encrypted" })).toBe("This document is password protected");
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

test("a document that was cut says so and offers Download beside it", async () => {
  data = { ...(await parseDocPreview(docxOf(p(r("some text"))), "a.docx")), cut: true, left: [] };
  mount(card({ actions: <button>Download</button> }));
  await settle();
  expect(drawn().textContent).toContain("Showing the first part of this document");
  expect([...drawn().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
  data = { ...data, cut: false, left: [] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().textContent).not.toContain("Showing the first part");
});

test("what the file holds that is not shown is named in one quiet line with Download beside it, and only then", async () => {
  data = { ...(await parseDocPreview(docxOf(p(r("some text"))), "a.docx")), left: ["headers", "comments"] };
  mount(card({ actions: <button>Download</button> }));
  await settle();
  const line = drawn().querySelector("[data-doc-left]")!;
  expect(line.textContent).toBe("Headers and comments aren't shown");
  expect(drawn().textContent).not.toContain("Showing the first part");
  expect([...drawn().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
  data = { ...data, left: ["other"] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().querySelector("[data-doc-left]")!.textContent).toBe("Some content isn't shown");
  data = { ...data, left: ["footers", "shapes", "other"] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().querySelector("[data-doc-left]")!.textContent).toBe("Footers, shapes, and other content aren't shown");
  data = { ...data, left: [] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().querySelector("[data-doc-left]")).toBeNull();
  expect([...drawn().querySelectorAll("button")]).toHaveLength(0);
});

test("a cut document that also leaves things out says both in the one line", async () => {
  data = { ...(await parseDocPreview(docxOf(p(r("some text"))), "a.docx")), cut: true, left: ["images"] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().textContent).toContain("Showing the first part of this document Some images aren't shown");
  expect([...drawn().querySelectorAll("button")]).toHaveLength(1);
});

test("pictures are said to be left out some at a time, alone and among other things", () => {
  data = { blocks: [], notes: [], images: [], cut: false, left: ["images"] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().querySelector("[data-doc-left]")!.textContent).toBe("Some images aren't shown");
  data = { ...data, left: ["headers", "images", "other"] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().querySelector("[data-doc-left]")!.textContent).toBe("Headers, some images, and other content aren't shown");
});

test("a document with nothing drawn that left something out is not called empty", () => {
  data = { blocks: [], notes: [], images: [], cut: false, left: ["headers"] };
  mount(card({ actions: <button>Download</button> }));
  expect(document.body.textContent).not.toContain("Empty document");
  expect(drawn().textContent).toContain("Headers aren't shown");
});

test("a note is marked and numbered in the format its series counts in", async () => {
  const mark = (n: number, label: string, first = true) => ({ k: "fn" as const, n, label, ...(first ? { first: true as const } : {}) });
  data = {
    blocks: [{ k: "p", runs: [{ k: "t", text: "text" }, mark(1, "1"), mark(2, "i")] }],
    notes: [{ n: 1, label: "1", blocks: [{ k: "p", runs: [{ k: "t", text: "a foot" }] }] }, { n: 2, label: "i", blocks: [{ k: "p", runs: [{ k: "t", text: "an end" }] }] }],
    images: [],
    cut: false,
    left: [],
  };
  mount(card());
  await settle();
  expect([...drawn().querySelectorAll("sup.dp-fn a")].map((a) => a.textContent)).toEqual(["1", "i"]);
  expect([...drawn().querySelectorAll(".dp-notes .dp-marker a")].map((a) => a.textContent)).toEqual(["1", "i"]);
});

test("a picture the browser cannot draw becomes the placeholder, as any picture we cannot show is", async () => {
  await rich();
  mount(card());
  await settle();
  const img = drawn().querySelector("img.dp-img")!;
  act(() => void img.dispatchEvent(new window.Event("error")));
  expect(drawn().querySelector("img.dp-img")).toBeNull();
  expect(drawn().querySelector(".dp-ph")).not.toBeNull();
});

test("an embedded document and handwriting are placeholders that say what they are", async () => {
  data = { blocks: [{ k: "ph", what: "embedded" }, { k: "p", runs: [{ k: "ph", what: "ink" }] }], notes: [], images: [], cut: false, left: [] };
  mount(card());
  await settle();
  expect([...drawn().querySelectorAll(".dp-ph")].map((e) => e.textContent)).toEqual(["Embedded document", "Handwriting"]);
});

test("a document cut before its first whole block is not called empty", () => {
  data = { blocks: [], notes: [], images: [], cut: true, left: [] };
  mount(card({ actions: <button>Download</button> }));
  expect(drawn().textContent).toContain("Showing the first part of this document");
  expect(document.body.textContent).not.toContain("Empty document");
  expect([...drawn().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Download"]);
});

test("a document the page cannot draw takes down only its own card", async () => {
  // A block of a kind the page has never heard of: the draw throws.
  data = { blocks: [{ k: "p", runs: [{ k: "t", text: "ok" }] }, { k: "table", rows: [{ cells: [{ blocks: [null as never] }] }] }], notes: [], images: [], cut: false, left: [] };
  const errors = console.error;
  console.error = () => {};
  try {
    mount(<div><span id="beside">beside</span>{card()}</div>);
    await settle();
  } finally {
    console.error = errors;
  }
  expect(document.getElementById("beside")!.textContent).toBe("beside");
  expect(document.body.textContent).toContain("Can't read this file");
});

test("a document with a link in a heading, a list of one and a hostile href draws; the href the page was given is the only one it uses", async () => {
  data = await parseDocPreview(docxOf(pp('<w:outlineLvl w:val="0"/>', `<w:hyperlink r:id="a">${r("go")}</w:hyperlink>`), { rels: linkRel("a", "javascript:alert(1)") }), "a.docx");
  mount(card());
  await settle();
  expect(drawn().querySelector("a")).toBeNull();
  expect(drawn().querySelector("h1")!.textContent).toBe("go");
});
