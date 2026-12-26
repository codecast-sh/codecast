// The grid in a DOM: keys move the selected cell, copy puts the selected cells
// on the clipboard whatever else the page has selected, a file the grid cannot
// draw takes down only its own card, and the sheet tabs answer the arrow keys.
// Run: bun test components/sheetPreview/SheetPreview.mount.test.tsx
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { SheetPreviewData, SheetPreviewTab } from "./parse";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let SheetPreviewGrid: typeof import("./SheetPreviewGrid").SheetPreviewGrid;
let SheetPreview: typeof import("./SheetPreview").SheetPreview;
let dom: import("jsdom").JSDOM;
let data: SheetPreviewData = { tabs: [], omittedSheets: 0 };
/** When set, the hook answers with this instead of a ready file. */
let failed: import("./parse").SheetPreviewFailure | null = null;

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("./useSheetPreview", () => ({ useSheetPreview: () => (failed ? { status: "failed", failure: failed } : { status: "ready", data }) }));

// The setup loads jsdom and React, which takes longer than the 5 second default on a busy machine.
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
  (dom.window.HTMLElement.prototype as any).scrollTo = function () {};
  // jsdom drops the page selection when an element takes focus; a browser keeps it, and that is the case under test.
  const realFocus = dom.window.HTMLElement.prototype.focus;
  dom.window.HTMLElement.prototype.focus = function (this: HTMLElement, ...args: Parameters<HTMLElement["focus"]>) {
    const sel = dom.window.getSelection()!;
    const ranges = Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i).cloneRange());
    realFocus.apply(this, args);
    sel.removeAllRanges();
    for (const r of ranges) sel.addRange(r);
  };
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ SheetPreviewGrid } = await import("./SheetPreviewGrid"));
  ({ SheetPreview } = await import("./SheetPreview"));
});
afterAll(() => closeDomWindow(dom));

const tab = (over: Partial<SheetPreviewTab> = {}): SheetPreviewTab => ({
  name: "Data",
  rows: [["a", "b", "c"], ["1", "2", "3"], ["4", "5", "6"]],
  totalRows: 3,
  totalCols: 3,
  ...over,
});

function mount(node: import("react").ReactNode) {
  document.body.innerHTML = "<p id='elsewhere'>words elsewhere</p><textarea id='box'>typed words</textarea><div id='root'></div>";
  const root = createRoot(document.getElementById("root")!);
  act(() => root.render(node));
  return root;
}
const cellAt = (r: number, c: number) => document.querySelector(`td[data-r="${r}"][data-c="${c}"]`) as HTMLElement;
const press = (el: Element, init: Record<string, unknown> = {}) => act(() => void el.dispatchEvent(new (window as any).MouseEvent("pointerdown", { bubbles: true, button: 0, ...init })));
const key = (name: string, init: Record<string, unknown> = {}) => act(() => void document.querySelector(".sheet-preview-scroll")!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })));
const active = () => document.querySelector("td.is-active") as HTMLElement | null;
const selected = () => [...document.querySelectorAll("td.is-sel")].map((td) => `${(td as HTMLElement).dataset.r}:${(td as HTMLElement).dataset.c}`);

function copy() {
  const set: Array<[string, string]> = [];
  const event = new (window as any).Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { setData: (type: string, value: string) => set.push([type, value]) } });
  act(() => void document.querySelector(".sheet-preview-scroll")!.dispatchEvent(event));
  return { set, prevented: event.defaultPrevented };
}

test("arrow keys move the selected cell, shift extends it, and the edges stop it", () => {
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  press(cellAt(1, 1));
  expect(active()?.dataset).toMatchObject({ r: "1", c: "1" });
  key("ArrowDown");
  key("ArrowRight");
  expect(active()?.dataset).toMatchObject({ r: "2", c: "2" });
  key("ArrowRight", { shiftKey: true });
  key("ArrowDown", { shiftKey: true });
  expect(selected().sort()).toEqual(["2:2", "2:3", "3:2", "3:3"]);
  key("ArrowDown");
  key("ArrowDown");
  key("ArrowLeft");
  expect(active()?.dataset).toMatchObject({ r: "3", c: "1" });
  key("Home", { ctrlKey: true });
  expect(active()?.dataset).toMatchObject({ r: "1", c: "1" });
  key("End");
  expect(active()?.dataset).toMatchObject({ r: "1", c: "3" });
});

test("the table says how big the sheet is and where each row and column sits", () => {
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  const table = document.querySelector("table")!;
  expect(table.getAttribute("role")).toBe("grid");
  expect(table.getAttribute("aria-rowcount")).toBe("4");
  expect(table.getAttribute("aria-colcount")).toBe("4");
  expect(cellAt(3, 2).getAttribute("aria-colindex")).toBe("3");
  expect(cellAt(3, 2).closest("tr")!.getAttribute("aria-rowindex")).toBe("4");
});

test("copy gives the selected cells even while words elsewhere on the page are selected", () => {
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  window.getSelection()!.selectAllChildren(document.getElementById("elsewhere")!);
  expect(window.getSelection()!.toString()).toContain("words elsewhere");
  press(cellAt(2, 1));
  press(cellAt(3, 2), { shiftKey: true });
  const { set, prevented } = copy();
  expect(prevented).toBe(true);
  expect(set).toEqual([["text/plain", "1\t2\n4\t5"]]);
});

test("a date drawn in the reader's own order is copied as year, month, day", () => {
  mount(<SheetPreviewGrid tab={tab({ rows: [["due", "06/01/2024"], ["paid", "07/01/2024"]], copies: new Map([[1, new Map([[2, "2024-01-06"]])], [2, new Map([[2, "2024-01-07"]])]]) })} height={300} />);
  expect(cellAt(1, 2).textContent).toBe("06/01/2024");
  press(cellAt(1, 1));
  press(cellAt(2, 2), { shiftKey: true });
  expect(copy().set).toEqual([["text/plain", "due\t2024-01-06\npaid\t2024-01-07"]]);
});

test("copy gives the selected cells after a textarea had text selected", () => {
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  const box = document.getElementById("box") as HTMLTextAreaElement;
  box.focus();
  box.select();
  press(cellAt(1, 1));
  expect(copy().set).toEqual([["text/plain", "a"]]);
});

test("words selected inside the grid, a link's text, are the browser's to copy", () => {
  mount(<SheetPreviewGrid tab={tab({ rows: [["site"]], totalRows: 1, totalCols: 1, links: [{ col: 1, row: 1, href: "https://example.com" }] })} height={300} />);
  press(cellAt(1, 1));
  window.getSelection()!.selectAllChildren(document.querySelector("td a")!);
  const { set, prevented } = copy();
  expect(set).toEqual([]);
  expect(prevented).toBe(false);
});

test("copy gives the whole text of a cell the grid shows the start of", () => {
  mount(<SheetPreviewGrid tab={tab({ rows: [["y".repeat(3_000), "z"]], totalRows: 1, totalCols: 2 })} height={300} />);
  expect(cellAt(1, 1).textContent!.length).toBeLessThan(500);
  press(cellAt(1, 1));
  press(cellAt(1, 2), { shiftKey: true });
  expect(copy().set).toEqual([["text/plain", `${"y".repeat(3_000)}\tz`]]);
});

test("a negative frozen pane draws the grid as if it had none", () => {
  mount(<SheetPreviewGrid tab={tab({ frozen: { rows: -5, cols: -1 } })} height={300} />);
  expect(cellAt(3, 3).textContent).toBe("6");
  expect(document.querySelector(".sp-frozen-row")).toBeNull();
});

test("a file the grid cannot draw shows the failed line with Download, in its own card", () => {
  // React and the boundary both log the throw; that is the boundary working.
  const log = console.error;
  console.error = () => {};
  data = { tabs: [tab({ rows: [null as unknown as string[]] })], omittedSheets: 0 };
  mount(
    <div>
      <span id="neighbour">still here</span>
      <SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" actions={<button id="dl">Download</button>} />
    </div>,
  );
  expect(document.getElementById("neighbour")!.textContent).toBe("still here");
  expect(document.body.textContent).toContain("Can't read this file");
  expect(document.getElementById("dl")).not.toBeNull();
  console.error = log;
});

test("the sheet tabs move with the arrow keys, and only the picked one is a tab stop", () => {
  data = { tabs: [tab({ name: "One" }), tab({ name: "Two" }), tab({ name: "Three" })], omittedSheets: 2 };
  mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" />);
  const tabs = () => [...document.querySelectorAll('[role="tab"]')] as HTMLElement[];
  expect(tabs().map((b) => b.tabIndex)).toEqual([0, -1, -1]);
  const keyOn = (name: string) => act(() => void document.querySelector('[role="tablist"]')!.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
  keyOn("ArrowRight");
  keyOn("ArrowRight");
  expect(tabs().map((b) => b.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
  keyOn("ArrowRight");
  expect(tabs()[2].getAttribute("aria-selected")).toBe("true");
  keyOn("Home");
  expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  expect(document.body.textContent).toContain("2 more sheets not shown");
});

test("the grid owns its plain keys, so a one-letter shortcut does not fire with focus in it", async () => {
  const { keyBelongsElsewhere } = await import("../../shortcuts/keyOwnership");
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  press(cellAt(1, 1));
  expect(document.querySelector(".sheet-preview-scroll")!.hasAttribute("data-owns-keys")).toBe(true);
  expect(keyBelongsElsewhere(cellAt(1, 1))).toBe(true);
  expect(keyBelongsElsewhere(document.getElementById("elsewhere"))).toBe(false);
});

test("a press that hits no cell, a scrollbar, leaves the words selected elsewhere alone", () => {
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  window.getSelection()!.selectAllChildren(document.getElementById("elsewhere")!);
  press(document.querySelector(".sheet-preview-scroll")!);
  expect(window.getSelection()!.toString()).toContain("words elsewhere");
  press(cellAt(1, 1));
  expect(window.getSelection()!.toString()).not.toContain("words elsewhere");
});

test("the footer counts the columns the grid draws, against the columns the file holds", () => {
  data = { tabs: [tab({ totalCols: 150 })], omittedSheets: 0 };
  mount(<SheetPreview url="https://example.com/a.csv" name="a.csv" />);
  expect(document.body.textContent).toContain("Showing 3 of 150 columns");
  data = { tabs: [tab({ totalCols: 3 })], omittedSheets: 0 };
  mount(<SheetPreview url="https://example.com/a.csv" name="a.csv" />);
  expect(document.body.textContent).not.toContain("columns");
});

test("the count of sheets not shown says one sheet and many sheets", () => {
  const said = (omittedSheets: number) => {
    data = { tabs: [tab()], omittedSheets };
    mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" />);
    return document.body.textContent ?? "";
  };
  expect(said(1)).toContain("1 more sheet not shown");
  expect(said(1)).not.toContain("1 more sheets");
  expect(said(2)).toContain("2 more sheets not shown");
  expect(said(1_200)).toContain("1200 more sheets not shown");
});

test("a parse that ran out of time says so, and a file that is too big says that", () => {
  const text = (code: import("./parse").SheetPreviewFailure["code"], limitBytes?: number) => {
    failed = { message: "x", code, limitBytes };
    mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" />);
    failed = null;
    return document.body.textContent ?? "";
  };
  expect(text("timeout")).toContain("Took too long to open");
  expect(text("timeout")).not.toContain("Too large to preview");
  expect(text("too-large", 10 * 1024 * 1024)).toContain("Too large to preview (over 10 MB)");
  // Too large in what it unpacks to: the file itself is under the limit, so the limit is not what to name.
  expect(text("too-large")).toContain("Too large to preview");
  expect(text("too-large")).not.toContain("over");
});

const over = (el: Element) => act(() => void el.dispatchEvent(new (window as any).MouseEvent("pointerover", { bubbles: true })));
/** jsdom lays nothing out: what a cell or the scroller measures is what the test says. */
const measures = (el: Element, sizes: Record<string, number>) => {
  for (const [k, v] of Object.entries(sizes)) Object.defineProperty(el, k, { value: v, configurable: true, writable: true });
};

test("a cell cut short says its whole value on hover, a cell that fits says nothing", () => {
  mount(<SheetPreviewGrid tab={tab({ rows: [["12/31/2027", "short", "z".repeat(3_000)]], totalRows: 1 })} height={300} />);
  measures(cellAt(1, 1), { scrollWidth: 90, clientWidth: 60 });
  measures(cellAt(1, 2), { scrollWidth: 60, clientWidth: 60 });
  for (const c of [1, 2, 3]) over(cellAt(1, c));
  expect(cellAt(1, 1).title).toBe("12/31/2027");
  expect(cellAt(1, 2).hasAttribute("title")).toBe(false);
  expect(cellAt(1, 3).title).toBe("z".repeat(3_000));
  // The column grew: the same cell fits now and stops saying it.
  measures(cellAt(1, 1), { clientWidth: 90 });
  over(cellAt(1, 1));
  expect(cellAt(1, 1).hasAttribute("title")).toBe(false);
});

test("the right edge is marked while columns continue past it, and not at the end", async () => {
  mount(<SheetPreviewGrid tab={tab()} height={300} />);
  const scroll = document.querySelector(".sheet-preview-scroll")!;
  const frame = document.querySelector(".sheet-preview-frame")!;
  expect(frame.hasAttribute("data-more-right")).toBe(false);
  const scrollTo = async (left: number) => {
    measures(scroll, { scrollWidth: 340, clientWidth: 200, scrollLeft: left });
    scroll.dispatchEvent(new (window as any).Event("scroll", { bubbles: true }));
    await act(async () => void (await new Promise((done) => setTimeout(done, 5))));
  };
  await scrollTo(0);
  expect(frame.hasAttribute("data-more-right")).toBe(true);
  await scrollTo(140);
  expect(frame.hasAttribute("data-more-right")).toBe(false);
});

test("a sheet a few px wider than its card is fitted to it, a wider one scrolls at the widths the file set", () => {
  // Three 104 px columns and a 24 px row number: 336 px.
  const widthIn = (card: number) => {
    const proto = dom.window.HTMLElement.prototype;
    Object.defineProperty(proto, "clientWidth", { get: () => card, configurable: true });
    mount(<SheetPreviewGrid tab={tab()} height={300} />);
    delete (proto as any).clientWidth;
    return parseInt((document.querySelector("table") as HTMLElement).style.width, 10);
  };
  expect([330, 331].map(widthIn)).toEqual([330, 331]);
  expect(widthIn(336)).toBe(336);
  expect(widthIn(400)).toBe(336);
  expect(widthIn(300)).toBe(336);
});

test("text that does not read on its fill takes the page's color, and is asked again when the theme changes", async () => {
  const root = document.documentElement;
  const theme = (vars: Record<string, string>) => { for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v); };
  theme({ "--sol-bg": "#20252e", "--sol-magenta": "#c896b8", "--sol-green": "#a3be8c", "--sol-blue": "#81a1c1" });
  const looks = [{ fill: "magenta", color: "magenta" }, { fill: "green", color: "green" }, { color: "magenta" }, { fill: "blue" }] as const;
  mount(<SheetPreviewGrid tab={tab({ rows: [["Item", "On track", "plain", "site"]], totalRows: 1, totalCols: 4, looks: [...looks], lookRows: [Uint16Array.of(1, 2, 3, 4)], links: [{ col: 4, row: 1, href: "https://example.com" }] })} height={300} />);
  const colorAt = (c: number) => cellAt(1, c).style.color;
  // The fill stays either way.
  expect(cellAt(1, 1).style.backgroundImage).toContain("--sol-magenta");
  expect([1, 2, 3].map(colorAt)).toEqual(["", "var(--sol-green)", "var(--sol-magenta)"]);
  expect(document.querySelector("td a")!.getAttribute("style")).toContain("inherit");
  await act(async () => { theme({ "--sol-magenta": "#ffe0f4", "--sol-green": "#4a6a3a", "--sol-blue": "#e0f0ff" }); });
  expect([1, 2, 3].map(colorAt)).toEqual(["var(--sol-magenta)", "", "var(--sol-magenta)"]);
  expect(document.querySelector("td a")!.getAttribute("style") ?? "").not.toContain("inherit");
  root.removeAttribute("style");
});

test("a cut-off sheet carries the caller's way to the whole file beside what it says is missing", () => {
  data = { tabs: [tab({ totalRows: 9_000 })], omittedSheets: 0 };
  mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" actions={<button id="whole">Download</button>} />);
  expect(document.body.textContent).toContain("Showing 3 of 9,000 rows");
  expect(document.getElementById("whole")).not.toBeNull();
  data = { tabs: [tab()], omittedSheets: 0 };
  mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" actions={<button id="whole">Download</button>} />);
  expect(document.getElementById("whole")).toBeNull();
});

test("formulas without a saved result are counted beside Download, and a sheet of nothing else is not called empty", () => {
  const show = (over: Partial<SheetPreviewTab>) => {
    data = { tabs: [tab(over)], omittedSheets: 0 };
    mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" actions={<button id="whole">Download</button>} />);
    return document.getElementById("root")!.textContent ?? "";
  };
  expect(show({ uncalculated: 1 })).toContain("1 formula has no saved result");
  expect(document.getElementById("whole")).not.toBeNull();
  const none = { rows: [], totalRows: 0, totalCols: 0 };
  const only = show({ ...none, uncalculated: 2 });
  expect(only).not.toContain("Empty sheet");
  // Said once, where the grid would be, with Download under it.
  expect(only.split("2 formulas have no saved results").length).toBe(2);
  expect(document.getElementById("whole")).not.toBeNull();
  expect(show(none)).toBe("Empty sheet");
  // The file card passes no way to the whole file, so a sheet with nothing to put in a footer draws none.
  const footer = () => document.querySelector("[data-sheet-preview] > .border-t");
  data = { tabs: [tab({ ...none, uncalculated: 2 })], omittedSheets: 0 };
  mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" />);
  expect(document.body.textContent).toContain("2 formulas have no saved results");
  expect(footer()).toBeNull();
  data = { tabs: [tab({ uncalculated: 2 })], omittedSheets: 0 };
  mount(<SheetPreview url="https://example.com/a.xlsx" name="a.xlsx" />);
  expect(footer()!.textContent).toBe("2 formulas have no saved results");
});
