// What one commit draws is about one piece wherever it sits: a table in a cell in a table is not one task (a row of 60 cells,
// each with a table of 60 cells of 390 line breaks, was 1.45 million units in the first commit). A thing that weighs no more
// than a piece is drawn whole, and a heavier one starts from nothing and comes in through the pacer.
// Run: bun test components/docPreview/DocBlocks.nested.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { Block, Cell, DocPreviewData, Para } from "./model";
import { FIXED_TABLE_WEIGHT } from "./layout";
import { FRAME_UNITS } from "../filePreview/pace";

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
  // A browser makes a frame once the work already queued is done. A bare timer that runs late comes in the same turn as the
  // pieces before it, ahead of React's commit, and two frames' pieces are then counted as one commit.
  (globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(() => setImmediate(f), 0);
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
  data = { blocks: [outer], notes: [], images: [], cut: false, left: [] };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(16 * 390 * 2);
  expect(drawn.first).toBeLessThanOrEqual(FRAME_CHARS);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("a row of cells that each hold a piece of lines draws a piece at a time, not every cell's first piece at once", async () => {
  data = { blocks: [table(Array.from({ length: 16 }, () => cell(lines(390))))], notes: [], images: [], cut: false, left: [] };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(16 * 390 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("a row of cells that each hold forty blocks draws a piece at a time too", async () => {
  data = { blocks: [table(Array.from({ length: 16 }, () => cell(...Array.from({ length: 40 }, () => lines(9)))))], notes: [], images: [], cut: false, left: [] };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(16 * 40 * 9 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("a list item that holds a long sublist draws it a piece at a time", async () => {
  const sub = { k: "p", list: { ordered: false, level: 1, label: "-" }, runs: [{ k: "t", text: "x\n".repeat(40) }] } as Para;
  const top = { k: "p", list: { ordered: false, level: 0, label: "-" }, runs: [{ k: "t", text: "top" }] } as Para;
  data = { blocks: [top, ...Array.from({ length: 120 }, () => sub)], notes: [], images: [], cut: false, left: [] };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(120 * 40 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

test("an ordinary table, with cells of text, shows its first rows with every cell filled in its first commit", async () => {
  data = { blocks: [table(...Array.from({ length: 30 }, (_, i) => [cell(lines(3)), cell({ k: "p", runs: [{ k: "t", text: `row ${i}` }] })]))], notes: [], images: [], cut: false, left: [] };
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
  data = { blocks: [outer], notes: [{ n: 1, label: "1", blocks: [{ k: "p", runs: [{ k: "t", text: "the note" }] }] }], images: [], cut: false, left: [] };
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
  const note = { n: 1, label: "1", blocks: Array.from({ length: 120 }, () => lines(40)) as Block[] };
  data = { blocks: [{ k: "p", runs: [{ k: "t", text: "text" }] }], notes: [note], images: [], cut: false, left: [] };
  const drawn = await drawAll();
  expect(drawn.total).toBeGreaterThanOrEqual(120 * 40 * 2);
  expect(drawn.widest).toBeLessThanOrEqual(FRAME_CHARS);
});

const para = (text: string): Block => ({ k: "p", runs: [{ k: "t", text }] });
const watchOrder = (host: HTMLElement, check: (text: string) => void) => {
  const watch = new dom.window.MutationObserver(() => check(host.textContent!));
  watch.observe(host, { childList: true, subtree: true, characterData: true });
  return () => watch.disconnect();
};
async function settleDown(host: HTMLElement) {
  for (let quiet = 0; quiet < 12; ) {
    const before = host.textContent!.length;
    await wait(5);
    quiet = host.textContent!.length === before ? quiet + 1 : 0;
  }
}
function mount(node: React.ReactElement): HTMLElement {
  document.body.innerHTML = "<div id='root'></div>";
  const host = document.getElementById("root")!;
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}
const preview = () => <DocPreview url="https://x/doc.docx" name="doc.docx" />;

test("a document whose only heavy block is a plain paragraph still shows its notes", async () => {
  data = { blocks: [para("x\n".repeat(1_000))], notes: [{ n: 1, label: "1", blocks: [para("the note")] }], images: [], cut: false, left: [] };
  const host = mount(preview());
  await settleDown(host);
  expect(host.querySelector(".dp-notes")).not.toBeNull();
});

test("the cells of one row that together fit a frame are all drawn in the first commit", async () => {
  const col = () => cell(...Array.from({ length: 25 }, (_, i) => para(`Paragraph ${i} of a layout cell with a sentence of ordinary text in it, long enough to be several words wide.`)));
  data = { blocks: [table([col(), col()])], notes: [], images: [], cut: false, left: [] };
  const host = mount(preview());
  const cells = [...host.querySelectorAll("td")];
  expect(cells.length).toBe(2);
  expect(cells.every((c) => c.querySelectorAll("p").length === 25)).toBe(true);
});

test("nothing is on screen below a table while a row of it is still to come", async () => {
  const row = () => Array.from({ length: 4 }, () => cell(lines(100)));
  const full = 30 * 4 * 100 * 2;
  data = { blocks: [table(...Array.from({ length: 30 }, row)), para("after one"), para("x\n".repeat(900)), para("after two")], notes: [], images: [], cut: false, left: [] };
  const host = mount(preview());
  let seenTable = 0;
  let early = 0;
  const stop = watchOrder(host, (text) => {
    if (text.includes("after one")) {
      seenTable = Math.max(seenTable, text.split("after one")[0].length);
      if (text.split("after one")[0].length < full) early++;
    }
  });
  await settleDown(host);
  stop();
  expect(host.textContent).toContain("after two");
  expect(seenTable).toBe(full);
  expect(early).toBe(0);
});

test("nothing is on screen after a list item while a sublist of it is still to come", async () => {
  const sub = { k: "p", list: { ordered: false, level: 1, label: "-" }, runs: [{ k: "t", text: "x\n".repeat(40) }] } as Para;
  const item = (text: string, level = 0) => ({ k: "p", list: { ordered: false, level, label: "-" }, runs: [{ k: "t", text }] }) as Para;
  data = { blocks: [item("top"), ...Array.from({ length: 120 }, () => sub), item("the next item")], notes: [], images: [], cut: false, left: [] };
  const host = mount(preview());
  let early = 0;
  const stop = watchOrder(host, (text) => {
    if (text.includes("the next item") && text.split("the next item")[0].length < 3 + 120 * 40 * 2 + 120 * 1) early++;
  });
  await settleDown(host);
  stop();
  expect(host.textContent).toContain("the next item");
  expect(early).toBe(0);
});

test("a document that is unmounted half drawn leaves nothing behind, and one drawn beside it, or in StrictMode, still finishes with its notes", async () => {
  const heavy = table(...Array.from({ length: 12 }, () => Array.from({ length: 4 }, () => cell(lines(100)))));
  data = { blocks: [heavy, para("end of body")], notes: [{ n: 1, label: "1", blocks: [para("the note")] }], images: [], cut: false, left: [] };
  const first = mount(preview());
  await wait(2);
  act(() => root!.unmount());
  root = null;
  expect(first.textContent).toBe("");
  const host = mount(<React.StrictMode>{preview()}</React.StrictMode>);
  const second = document.createElement("div");
  document.body.appendChild(second);
  const other = createRoot(second);
  act(() => other.render(preview()));
  await settleDown(host);
  await settleDown(second);
  for (const h of [host, second]) {
    expect(h.textContent).toContain("end of body");
    expect(h.querySelector(".dp-notes")).not.toBeNull();
    expect(h.textContent!.split("the note")[0].length).toBeGreaterThanOrEqual(12 * 4 * 100 * 2);
  }
  act(() => other.unmount());
});

test("a table of the weight where automatic columns get too slow has equal fixed ones, and a smaller one keeps its own", async () => {
  // Two cells in each row, the first across two columns: three columns.
  const rowsFor = (n: number) => Array.from({ length: n }, () => [{ ...cell(lines(60)), span: 2 }, cell(lines(60)), cell(lines(60))].slice(0, 2));
  const rows = Math.ceil(FIXED_TABLE_WEIGHT / (2 * 63)) + 20;
  data = { blocks: [table(...rowsFor(rows))], notes: [], images: [], cut: false, left: [] };
  let host = mount(preview());
  expect(host.querySelector("table")!.classList.contains("dp-fixed")).toBe(true);
  expect(host.querySelectorAll("colgroup col").length).toBe(3);
  act(() => root!.unmount());
  data = { blocks: [table(...rowsFor(20))], notes: [], images: [], cut: false, left: [] };
  host = mount(preview());
  expect(host.querySelector("table")!.classList.contains("dp-fixed")).toBe(false);
  expect(host.querySelector("colgroup")).toBeNull();
});

test("the sublists of one item that together fit a frame are all drawn in the first commit", async () => {
  const sub = (ordered: boolean) => ({ k: "p", list: { ordered, level: 1, label: ordered ? "1." : "-" }, runs: [{ k: "t", text: "x\n".repeat(100) }] }) as Para;
  const top = { k: "p", list: { ordered: false, level: 0, label: "-" }, runs: [{ k: "t", text: "top" }] } as Para;
  // Three bullets of 100 lines, then three numbered ones: two sublists of 300 units each in one item.
  data = { blocks: [top, sub(false), sub(false), sub(false), sub(true), sub(true), sub(true)], notes: [], images: [], cut: false, left: [] };
  const host = mount(preview());
  expect(host.querySelectorAll("ul ul, ul ol").length).toBe(2);
  expect(host.textContent!.length).toBeGreaterThanOrEqual(3 + 6 * 100 * 2);
  await settleDown(host);
});

test("nothing is on screen below a table inside a cell while a part of it is still to come, and the cell's own blocks wait for it", async () => {
  const inner = table(...Array.from({ length: 12 }, () => Array.from({ length: 4 }, () => cell(lines(100)))));
  const outerCell = cell(inner, para("after in the cell"), para("x\n".repeat(900)), para("after two in the cell"));
  data = { blocks: [table([outerCell])], notes: [], images: [], cut: false, left: [] };
  const host = mount(preview());
  const full = 12 * 4 * 100 * 2;
  let early = 0;
  const stop = watchOrder(host, (text) => {
    if (text.includes("after in the cell") && text.split("after in the cell")[0].length < full) early++;
  });
  await settleDown(host);
  stop();
  expect(host.textContent).toContain("after two in the cell");
  expect(early).toBe(0);
});

test("a list that ends in the commit where the lists inside its last piece begin does not let go of what waits for it", async () => {
  // The last row of the table holds a heavy table of its own: it begins as the rows list draws its last piece.
  const inner = table(...Array.from({ length: 12 }, () => Array.from({ length: 4 }, () => cell(lines(100)))));
  const rows: Cell[][] = [...Array.from({ length: 6 }, () => [cell(lines(10)), cell(lines(10))]), [cell(inner), cell(lines(10))]];
  data = { blocks: [table(...rows), para("after the table")], notes: [{ n: 1, label: "1", blocks: [para("the note")] }], images: [], cut: false, left: [] };
  const host = mount(preview());
  const full = 12 * 4 * 100 * 2;
  let early = 0;
  let notesEarly = 0;
  const stop = watchOrder(host, (text) => {
    const before = text.split("after the table")[0];
    if (text.includes("after the table") && before.length < 6 * 2 * 20 + full + 20) early++;
    if (host.querySelector(".dp-notes") && !text.includes("after the table")) notesEarly++;
  });
  await settleDown(host);
  stop();
  expect(host.textContent).toContain("the note");
  expect(early).toBe(0);
  expect(notesEarly).toBe(0);
});
