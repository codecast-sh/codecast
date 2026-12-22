// A file saved out of a conversation goes on the conversation's access log (a regulated team's record of what left
// it), and the card's Download is the way a person saves one. Pressing it reports the file and the conversation.
// Run: bun test components/tools/SentFileBlock.download.mount.test.tsx
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const STORAGE_URL = "https://convex.codecast.sh/api/storage/abc-123";
const reported: Array<[string | null | undefined, string]> = [];

mock.module("../../hooks/useStorageImageUrl", () => ({
  useStorageImageUrl: (storageId?: string | null) => (storageId ? STORAGE_URL : undefined),
  useStorageImageUrls: () => ({}),
  useStorageImageSrc: () => STORAGE_URL,
  prefetchStorageImageUrls: () => {},
  setGuestImageScope: () => {},
}));
const realAccessLog = { ...(await import("../../lib/accessLogOpen")) };
mock.module("../../lib/accessLogOpen", () => ({ ...realAccessLog, useRecordConversationDownload: () => (id: string | null | undefined, name: string) => void reported.push([id, name]) }));
const realGallery = { ...(await import("../ImageGallery")) };
mock.module("../ImageGallery", () => ({ ...realGallery, useImageGallery: () => ({ conversationId: "conv_1" }) }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let SentFileBlock: typeof import("./SentFileBlock").SentFileBlock;
let dom: import("jsdom").JSDOM;
const realFetch = globalThis.fetch;
let realCreate: typeof document.createElement;

// The setup loads jsdom and React, which takes longer than the 5 second default on a busy machine.
setDefaultTimeout(120_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "MutationObserver", "getComputedStyle", "getSelection"]) {
    Object.defineProperty(globalThis, key, { value: key.startsWith("get") ? (dom.window as any)[key].bind(dom.window) : (dom.window as any)[key], configurable: true, writable: true });
  }
  // What the sheet's grid asks of a browser.
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  (globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  (globalThis as any).cancelAnimationFrame = (n: number) => clearTimeout(n);
  (dom.window.HTMLElement.prototype as any).scrollTo = function () {};
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ SentFileBlock } = await import("./SentFileBlock"));
  realCreate = document.createElement.bind(document);
});
afterAll(() => {
  globalThis.fetch = realFetch;
  document.createElement = realCreate;
  closeDomWindow(dom);
});

test("pressing Download reports the file and the conversation it left", async () => {
  const saved: string[] = [];
  globalThis.fetch = (() => Promise.resolve(new Response("bytes"))) as unknown as typeof fetch;
  (globalThis as any).URL.createObjectURL = () => "blob:x";
  (globalThis as any).URL.revokeObjectURL = () => {};
  document.createElement = ((tag: string) => { const el = realCreate(tag); if (tag === "a") (el as HTMLAnchorElement).click = () => void saved.push((el as HTMLAnchorElement).download); return el; }) as typeof document.createElement;
  const root = createRoot(document.getElementById("root")!);
  const file = { name: "report.pdf", media_type: "application/pdf", size: 15_304, storage_id: "st_1", tool_use_id: "toolu_1" };
  await act(async () => root.render(<SentFileBlock files={[file]} />));
  const download = [...document.querySelectorAll("button")].find((b) => b.textContent === "Download") as HTMLButtonElement;
  expect(reported).toEqual([]);
  await act(async () => { download.click(); });
  expect(reported).toEqual([["conv_1", "report.pdf"]]);
  expect(saved).toEqual(["report.pdf"]);
  act(() => root.unmount());
});

test("a spreadsheet too large to preview says the limit, and the card has one Download", async () => {
  const { LazySheetPreview } = await import("../sheetPreview/LazySheetPreview");
  await import("../sheetPreview/SheetPreview");
  expect(LazySheetPreview).toBeDefined();
  const root = createRoot(document.getElementById("root")!);
  const file = { name: "export.xlsx", media_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 42_000_000, storage_id: "st_1", tool_use_id: "toolu_1", display: "render" as const };
  await act(async () => root.render(<SentFileBlock files={[file]} />));
  await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  expect(document.body.textContent).toContain("Too large to preview (over 10 MB)");
  expect([...document.querySelectorAll("button")].filter((b) => b.textContent === "Download")).toHaveLength(1);
  act(() => root.unmount());
});

const book = { name: "budget.xlsx", media_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 2_048, storage_id: "st_1", tool_use_id: "toolu_1", display: "render" as const };
const retryButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Retry") as HTMLButtonElement | undefined;
const until = async (seen: () => unknown) => {
  for (let i = 0; i < 400 && !seen(); i++) await act(async () => void (await new Promise((done) => setTimeout(done, 25))));
};

test("a spreadsheet whose download failed says so, and Retry beside it reads it again", async () => {
  await import("../sheetPreview/SheetPreview");
  const { workbookOf } = await import("../sheetPreview/__tests__/xlsxFixture");
  const bytes = workbookOf([{ name: "Q3", xml: '<sheetData><row r="1"><c r="A1" t="str"><v>Rent</v></c></row></sheetData>' }]);
  const realWorker = (globalThis as any).Worker;
  (globalThis as any).Worker = undefined;
  let asked = 0;
  globalThis.fetch = (async () => {
    if (asked++ === 0) throw new TypeError("Failed to fetch");
    return new Response(bytes as any);
  }) as unknown as typeof fetch;
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<SentFileBlock files={[book]} />));
    await until(retryButton);
    expect(document.body.textContent).toContain("Couldn't load this file");
    expect(document.body.textContent).not.toContain("Can't read this file");
    await act(async () => retryButton()!.click());
    await until(() => document.querySelector("table"));
    expect(document.querySelector("table")?.textContent).toContain("Rent");
    expect(asked).toBe(2);
  } finally {
    act(() => root.unmount());
    (globalThis as any).Worker = realWorker;
  }
});

test("a file that is no spreadsheet offers no Retry, since another try reads the same bytes", async () => {
  await import("../sheetPreview/SheetPreview");
  const realWorker = (globalThis as any).Worker;
  (globalThis as any).Worker = undefined;
  globalThis.fetch = (async () => new Response("not a workbook")) as unknown as typeof fetch;
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<SentFileBlock files={[book]} />));
    await until(() => document.body.textContent?.includes("Can't read this file"));
    expect(document.body.textContent).toContain("Can't read this file");
    expect(retryButton()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    (globalThis as any).Worker = realWorker;
  }
});
