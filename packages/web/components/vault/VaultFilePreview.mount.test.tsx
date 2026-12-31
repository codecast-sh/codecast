// A vault workbook the grid draws only part of has the same way to the whole file as the file card:
// Download, beside what it says is missing, saving the file under its own name. The address the grid opened with
// carries a capability that expires, so the press asks the vault for the address as it stands then.
// Run: bun test components/vault/VaultFilePreview.mount.test.tsx
import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { SheetPreviewData } from "../sheetPreview/parse";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let VaultFilePreview: typeof import("./VaultFilePreview").VaultFilePreview;
let dom: import("jsdom").JSDOM;
let data: SheetPreviewData = { tabs: [], omittedSheets: 0 };

const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: () => {} }));
mock.module("../sheetPreview/useSheetPreview", () => ({ useSheetPreview: () => ({ status: "ready", data }) }));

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
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ VaultFilePreview } = await import("./VaultFilePreview"));
  realCreate = document.createElement.bind(document);
});

const realFetch = globalThis.fetch;
let realCreate: typeof document.createElement;
afterAll(() => {
  globalThis.fetch = realFetch;
  document.createElement = realCreate;
  closeDomWindow(dom);
});

const ep = { port: 41999, token: "daemon-for-test" } as unknown as Parameters<typeof VaultFilePreview>[0]["endpoint"];
const rows = [["a", "b"], ["1", "2"]];
/** What the vault's daemon is asked, in order, and how it answers. */
let asked: string[] = [];
let saved: string[] = [];
let capability = "v1.first.aa";
const expiresIn = 12 * 60 * 60 * 1000;
/** The capabilities the daemon still honours for the file. */
let honoured = new Set<string>();
let vaultSeq = 0;
let vaultId = "";

beforeEach(() => {
  asked = [];
  saved = [];
  capability = "v1.first.aa";
  honoured = new Set(["v1.first.aa"]);
  // Each test has a vault of its own: the capability cache is kept per vault.
  vaultId = `vault-sheet-${++vaultSeq}`;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("/vault/cap?")) return Promise.resolve(new Response(JSON.stringify({ value: capability, expires_at: Date.now() + expiresIn }), { status: 200 }));
    const cap = new URL(url).searchParams.get("cap") ?? "";
    return Promise.resolve(honoured.has(cap) ? new Response("workbook bytes") : new Response("expired", { status: 401 }));
  }) as unknown as typeof fetch;
  (globalThis as any).URL.createObjectURL = () => "blob:x";
  (globalThis as any).URL.revokeObjectURL = () => {};
  document.createElement = ((tag: string) => {
    const el = realCreate(tag);
    if (tag === "a") (el as HTMLAnchorElement).click = () => void saved.push((el as HTMLAnchorElement).download);
    return el;
  }) as typeof document.createElement;
});

async function mount(url: string | null) {
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<VaultFilePreview kind="sheet" path="Budget/q3.xlsx" title="q3.xlsx" url={url} endpoint={ep} vaultId={vaultId} onRetry={() => {}} />));
  // The grid is its own chunk: look again until it has landed (there is no time it must land within).
  for (let i = 0; i < 2_000 && !document.querySelector("table"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  return root;
}
const button = () => [...document.querySelectorAll("button")].find((b) => /^(Download|Couldn't download)/.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
const opened = (cap: string) => `http://127.0.0.1:1/vault/file?vault=${vaultId}&path=Budget%2Fq3.xlsx&cap=${cap}`;

test("a cut-off grid has Download beside the note, and it saves the file under its name", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 9_000, totalCols: 2 }], omittedSheets: 0 };
  const root = await mount(opened("v1.first.aa"));
  expect(document.body.textContent).toContain("Showing 2 of 9,000 rows");
  await act(async () => { button()!.click(); });
  expect(saved).toEqual(["q3.xlsx"]);
  act(() => root.unmount());
});

test("the press asks the vault for the address of that moment, not the one the grid opened with", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 9_000, totalCols: 2 }], omittedSheets: 0 };
  // The grid opened with a capability the daemon has since stopped honouring, and the vault holds a renewed one.
  capability = "v1.renewed.bb";
  honoured = new Set(["v1.renewed.bb"]);
  const root = await mount(opened("v1.first.aa"));
  await act(async () => { button()!.click(); });
  const fetched = asked.filter((u) => u.includes("/vault/file?"));
  expect(fetched).toHaveLength(1);
  expect(fetched[0]).toContain("cap=v1.renewed.bb");
  expect(fetched[0]).not.toContain("v1.first.aa");
  expect(saved).toEqual(["q3.xlsx"]);
  act(() => root.unmount());
});

test("a vault that holds no capability mints one on the press", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 9_000, totalCols: 2 }], omittedSheets: 0 };
  const root = await mount(opened("v1.old.zz"));
  capability = "v1.second.cc";
  honoured = new Set(["v1.second.cc"]);
  await act(async () => { button()!.click(); });
  expect(asked.filter((u) => u.includes("/vault/cap?"))).toHaveLength(1);
  expect(asked.filter((u) => u.includes("/vault/file?")).map((u) => new URL(u).searchParams.get("cap"))).toEqual(["v1.second.cc"]);
  expect(saved).toEqual(["q3.xlsx"]);
  act(() => root.unmount());
});

test("an address the vault refuses saves nothing and the button says so", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 9_000, totalCols: 2 }], omittedSheets: 0 };
  honoured = new Set();
  const root = await mount(opened("v1.first.aa"));
  await act(async () => { button()!.click(); });
  expect(saved).toEqual([]);
  expect(document.body.textContent).toContain("Couldn't download. Try again");
  act(() => root.unmount());
});

test("a grid that shows the whole file has nothing to download", async () => {
  data = { tabs: [{ name: "Q3", rows, totalRows: 2, totalCols: 2 }], omittedSheets: 0 };
  const root = await mount(opened("v1.first.aa"));
  expect(document.body.textContent).toContain("12");
  expect(button()).toBeUndefined();
  act(() => root.unmount());
});
