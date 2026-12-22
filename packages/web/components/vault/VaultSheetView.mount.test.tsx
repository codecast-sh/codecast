// A vault workbook the grid draws only part of has the same way to the whole file as the file card:
// Download, beside what it says is missing, saving the file under its own name.
// Run: bun test components/vault/VaultSheetView.mount.test.tsx
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { SheetPreviewData } from "../sheetPreview/parse";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let VaultSheetView: typeof import("./VaultSheetView").VaultSheetView;
let dom: import("jsdom").JSDOM;
let data: SheetPreviewData = { tabs: [], omittedSheets: 0 };

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("../sheetPreview/useSheetPreview", () => ({ useSheetPreview: () => ({ status: "ready", data }) }));

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "getSelection"]) {
    Object.defineProperty(globalThis, key, { value: key === "getSelection" ? dom.window.getSelection.bind(dom.window) : (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  (globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  (globalThis as any).cancelAnimationFrame = (n: number) => clearTimeout(n);
  (dom.window.HTMLElement.prototype as any).scrollTo = function () {};
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ VaultSheetView } = await import("./VaultSheetView"));
});
afterAll(() => closeDomWindow(dom));

const rows = [["a", "b"], ["1", "2"]];
async function mount(url: string | null) {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<VaultSheetView path="Budget/q3.xlsx" title="q3.xlsx" url={url} onRetry={() => {}} />));
  // The grid is its own chunk: look again until it has landed (there is no time it must land within).
  for (let i = 0; i < 2_000 && !document.querySelector("table"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  return root;
}
const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Download") as HTMLButtonElement | undefined;

test("a cut-off grid has Download beside the note, and it saves the file under its name", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 9_000, totalCols: 2 }], omittedSheets: 0 };
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string) => { calls.push(url); return Promise.resolve(new Response("bytes")); }) as unknown as typeof fetch;
  const saved: string[] = [];
  (globalThis as any).URL.createObjectURL = () => "blob:x";
  (globalThis as any).URL.revokeObjectURL = () => {};
  const realCreate = document.createElement.bind(document);
  document.createElement = ((tag: string) => { const el = realCreate(tag); if (tag === "a") (el as HTMLAnchorElement).click = () => void saved.push((el as HTMLAnchorElement).download); return el; }) as typeof document.createElement;
  try {
    const root = await mount("http://127.0.0.1:1/v/a/q3.xlsx");
    expect(document.body.textContent).toContain("Showing 2 of 9,000 rows");
    expect(button()).toBeDefined();
    await act(async () => { button()!.click(); });
    expect(calls).toEqual(["http://127.0.0.1:1/v/a/q3.xlsx"]);
    expect(saved).toEqual(["q3.xlsx"]);
    act(() => root.unmount());
  } finally {
    globalThis.fetch = realFetch;
    document.createElement = realCreate;
  }
});

test("a grid that shows the whole file has nothing to download", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 2, totalCols: 2 }], omittedSheets: 0 };
  const root = await mount("http://127.0.0.1:1/v/a/q3.xlsx");
  expect(document.body.textContent).toContain("12");
  expect(button()).toBeUndefined();
  act(() => root.unmount());
});
