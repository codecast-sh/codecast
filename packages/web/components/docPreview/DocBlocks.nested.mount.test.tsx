// What one commit draws is about one piece wherever it sits: a table in a cell in a table is not one task (a row of 60 cells,
// each with a table of 60 cells of 390 line breaks, was 1.45 million units in the first commit). A thing that weighs no more
// than a piece is drawn whole, and a heavier one starts from nothing and comes in through the pacer.
// Run: bun test components/docPreview/DocBlocks.nested.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { Block, Cell, DocPreviewData, Para } from "./model";
import { FRAME_UNITS } from "./pace";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let DocPreview: typeof import("./DocPreview").DocPreview;
let dom: import("jsdom").JSDOM;
let data: DocPreviewData = { blocks: [], notes: [], images: [], cut: false };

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

/** A paragraph of `lines` line breaks: a line is a unit of drawing and two characters. */
const lines = (n: number): Para => ({ k: "p", runs: [{ k: "t", text: "x\n".repeat(n) }] });
const cell = (...blocks: Block[]): Cell => ({ blocks });
const table = (...rows: Cell[][]): Block => ({ k: "table", rows: rows.map((cells) => ({ cells })) });
const PIECE_CHARS = 2 * 400;
/** What a frame is given at most (the pacer lets several pieces through to it, and React may commit them together): a line is two characters. */
const FRAME_CHARS = 2 * FRAME_UNITS;

/** Waits on the clock, outside `act`: inside it React holds every update back until the scope ends, and the commits would run together. */
async function wait(ms: number) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  await new Promise((done) => setTimeout(done, ms));
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
}

/** Draws the document and says how much text each commit added, until nothing has changed for a while. */
async function drawAll(): Promise<{ first: number; widest: number; total: number; commits: number[] }> {
  document.body.innerHTML = "<div id='root'></div>";
  const host = document.getElementById("root")!;
  const size = () => host.textContent!.length;
  const commits: number[] = [];
  let seen = 0;
  const watch = new dom.window.MutationObserver(() => {
    commits.push(size() - seen);
    seen = size();
  });
  watch.observe(host, { childList: true, subtree: true, characterData: true });
  root = createRoot(host);
  act(() => root!.render(<DocPreview url="https://x/doc.docx" name="doc.docx" />));
  await Promise.resolve();
  const first = size();
  for (let quiet = 0; quiet < 12; ) {
    const before = size();
    await wait(5);
    quiet = size() === before ? quiet + 1 : 0;
  }
  watch.disconnect();
  return { first, widest: Math.max(...commits, 0), total: size(), commits };
}

test("a table in a cell in a table draws about one piece in its first commit, and all of it in the end", async () => {
  const inner = table([cell(lines(390)), cell(lines(390)), cell(lines(390)), cell(lines(390))]);
  const outer = table([cell(inner), cell(inner), cell(inner), cell(inner)]);
  data = { blocks: [outer], notes: [], images: [], cut: false };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(16 * 390 * 2);
  expect(drawn.first).toBeLessThanOrEqual(2 * PIECE_CHARS);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("a row of cells that each hold a piece of lines draws a piece at a time, not every cell's first piece at once", async () => {
  data = { blocks: [table(Array.from({ length: 16 }, () => cell(lines(390))))], notes: [], images: [], cut: false };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(16 * 390 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("a row of cells that each hold forty blocks draws a piece at a time too", async () => {
  data = { blocks: [table(Array.from({ length: 16 }, () => cell(...Array.from({ length: 40 }, () => lines(9)))))], notes: [], images: [], cut: false };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(16 * 40 * 9 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("a list item that holds a long sublist draws it a piece at a time", async () => {
  const sub = { k: "p", list: { ordered: false, level: 1, label: "-" }, runs: [{ k: "t", text: "x\n".repeat(40) }] } as Para;
  const top = { k: "p", list: { ordered: false, level: 0, label: "-" }, runs: [{ k: "t", text: "top" }] } as Para;
  data = { blocks: [top, ...Array.from({ length: 120 }, () => sub)], notes: [], images: [], cut: false };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(120 * 40 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("an ordinary table, with cells of text, shows its first rows with every cell filled in its first commit", async () => {
  data = { blocks: [table(...Array.from({ length: 30 }, (_, i) => [cell(lines(3)), cell({ k: "p", runs: [{ k: "t", text: `row ${i}` }] })]))], notes: [], images: [], cut: false };
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  act(() => root!.render(<DocPreview url="https://x/doc.docx" name="doc.docx" />));
  const cells = [...document.querySelectorAll("td")];
  // A piece of the rows is there, and none of its cells is empty.
  expect(cells.length).toBeGreaterThan(20);
  expect(cells.every((c) => c.textContent!.length > 0)).toBe(true);
});

test("the notes come after everything in the body has come in, nested pieces included", async () => {
  const inner = table([cell(lines(390)), cell(lines(390)), cell(lines(390))]);
  const outer = table([cell(inner), cell(inner), cell(inner)]);
  const bodyChars = 9 * 390 * 2;
  data = { blocks: [outer], notes: [{ n: 1, blocks: [{ k: "p", runs: [{ k: "t", text: "the note" }] }] }], images: [], cut: false };
  document.body.innerHTML = "<div id='root'></div>";
  const host = document.getElementById("root")!;
  const bodyOnly = () => host.textContent!.length - (host.querySelector(".dp-notes")?.textContent!.length ?? 0);
  const states: Array<{ notes: boolean; body: number }> = [];
  const watch = new dom.window.MutationObserver(() => states.push({ notes: !!host.querySelector(".dp-notes"), body: bodyOnly() }));
  watch.observe(host, { childList: true, subtree: true, characterData: true });
  root = createRoot(host);
  act(() => root!.render(<DocPreview url="https://x/doc.docx" name="doc.docx" />));
  for (let quiet = 0; quiet < 12; ) {
    const before = host.textContent!.length;
    await wait(5);
    quiet = host.textContent!.length === before ? quiet + 1 : 0;
  }
  watch.disconnect();
  expect(host.querySelector(".dp-notes")).not.toBeNull();
  expect(states.some((s) => !s.notes && s.body < bodyChars)).toBe(true);
  expect(states.filter((s) => s.notes).every((s) => s.body >= bodyChars)).toBe(true);
});

test("a note that holds a lot draws a piece at a time", async () => {
  const note = { n: 1, blocks: Array.from({ length: 120 }, () => lines(40)) as Block[] };
  data = { blocks: [{ k: "p", runs: [{ k: "t", text: "text" }] }], notes: [note], images: [], cut: false };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(120 * 40 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});
