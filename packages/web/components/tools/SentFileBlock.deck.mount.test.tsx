// A PowerPoint deck an agent sends opens as slides on its card, read on this device: what a person
// sees when it opens, when the file is too large, when the fetch fails (Retry), and when it is no
// deck (no Retry, since another try reads the same bytes).
// Run: bun test components/tools/SentFileBlock.deck.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { deckOf, para, run, sp, title } from "../deckPreview/__tests__/deckFixture";

mock.module("../../hooks/useStorageImageUrl", () => ({
  useStorageImageUrl: (storageId?: string | null) => (storageId ? "https://convex.codecast.sh/api/storage/abc-123" : undefined),
  useStorageImageUrls: () => ({}),
  useStorageImageSrc: () => "https://convex.codecast.sh/api/storage/abc-123",
  prefetchStorageImageUrls: () => {},
  setGuestImageScope: () => {},
}));
const realAccessLog = { ...(await import("../../lib/accessLogOpen")) };
mock.module("../../lib/accessLogOpen", () => ({ ...realAccessLog, useRecordConversationDownload: () => () => {} }));
const realGallery = { ...(await import("../ImageGallery")) };
mock.module("../ImageGallery", () => ({ ...realGallery, useImageGallery: () => ({ conversationId: "conv_1" }) }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let SentFileBlock: typeof import("./SentFileBlock").SentFileBlock;
let dom: import("jsdom").JSDOM;
const realFetch = globalThis.fetch;
const realWorker = (globalThis as any).Worker;

setDefaultTimeout(120_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "MutationObserver", "getComputedStyle", "getSelection"]) {
    Object.defineProperty(globalThis, key, { value: key.startsWith("get") ? (dom.window as any)[key].bind(dom.window) : (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  (globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  (globalThis as any).cancelAnimationFrame = (n: number) => clearTimeout(n);
  (dom.window.HTMLElement.prototype as any).scrollTo = function () {};
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ SentFileBlock } = await import("./SentFileBlock"));
  // The chunk the card opens, loaded up front so it never resolves outside act().
  await import("../deckPreview/DeckPreview");
});
afterAll(() => closeDomWindow(dom));
afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as any).Worker = realWorker;
});

const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const slide = (heading: string, line: string) => title(heading) + sp({ name: "Content", ph: 'idx="1"', paras: para(run(line)) });
const file = (over: Record<string, unknown> = {}) => ({ name: "plan.pptx", media_type: PPTX, size: 2_048, storage_id: "st_1", tool_use_id: "toolu_1", display: "render" as const, ...over });
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const until = async (seen: () => unknown) => {
  for (let i = 0; i < 400 && !seen(); i++) await act(async () => void (await new Promise((done) => setTimeout(done, 25))));
};
async function show(files: any[], answer: () => Response | Promise<Response>) {
  (globalThis as any).Worker = undefined;
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<SentFileBlock files={files} />));
  return root;
}

test("a deck sent to be read opens as slides, with its titles and text, beside the card's one Download", async () => {
  const bytes = deckOf({ slides: [slide("Quarterly plan", "Hire two engineers.")] });
  const root = await show([file()], () => new Response(bytes as any));
  await until(() => document.querySelector("section[aria-label^='Slide 1 of 1']"));
  expect(document.querySelector("section[aria-label^='Slide 1 of 1'] h3")?.textContent).toBe("Quarterly plan");
  expect(document.body.textContent).toContain("Hire two engineers.");
  expect([...document.querySelectorAll("button")].filter((b) => b.textContent === "Download")).toHaveLength(1);
  act(() => root.unmount());
});

test("a deck that waits closed opens on Preview, and a press reads it", async () => {
  let asked = 0;
  const bytes = deckOf({ slides: [slide("Closed", "Closed until asked")] });
  const root = await show([file({ display: undefined })], () => { asked++; return new Response(bytes as any); });
  expect(asked).toBe(0);
  expect(document.body.textContent).not.toContain("Closed until asked");
  await act(async () => button("Preview")!.click());
  await until(() => document.body.textContent?.includes("Closed until asked"));
  expect(document.body.textContent).toContain("Closed until asked");
  expect(asked).toBe(1);
  act(() => root.unmount());
});

test("a deck too large to preview says the limit, and is never fetched", async () => {
  let asked = 0;
  const root = await show([file({ size: 42_000_000 })], () => { asked++; return new Response("x"); });
  await act(async () => void (await new Promise((done) => setTimeout(done, 40))));
  expect(document.body.textContent).toContain("Too large to preview (over 10 MB)");
  expect([...document.querySelectorAll("button")].filter((b) => b.textContent === "Download")).toHaveLength(1);
  expect(asked).toBe(0);
  act(() => root.unmount());
});

test("a deck whose download failed says so, and Retry reads it again", async () => {
  let asked = 0;
  const bytes = deckOf({ slides: [slide("Again", "Second try")] });
  const root = await show([file()], () => {
    if (asked++ === 0) throw new TypeError("Failed to fetch");
    return new Response(bytes as any);
  });
  await until(() => button("Retry"));
  expect(document.body.textContent).toContain("Couldn't load this file");
  await act(async () => button("Retry")!.click());
  await until(() => document.body.textContent?.includes("Second try"));
  expect(document.body.textContent).toContain("Second try");
  expect(asked).toBe(2);
  act(() => root.unmount());
});

test("a file that is no deck offers no Retry, and an old .ppt under a .pptx name says it cannot be read", async () => {
  const root = await show([file()], () => new Response("not a deck"));
  await until(() => document.body.textContent?.includes("Can't read this file"));
  expect(document.body.textContent).toContain("Can't read this file");
  expect(button("Retry")).toBeUndefined();
  act(() => root.unmount());
  // The old binary container (an OLE file) carries the .docx name.
  const ole = new Uint8Array(2048);
  ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const again = await show([file()], () => new Response(ole as any));
  await until(() => document.body.textContent?.includes("Can't read this file"));
  expect(document.body.textContent).toContain("Can't read this file");
  expect(button("Retry")).toBeUndefined();
  act(() => again.unmount());
});

test("a .pptx sent as plain text or markdown shows its text, as it always did, and not the deck reader's failure", async () => {
  for (const media_type of ["text/plain", "text/markdown"]) {
    const root = await show([file({ name: "notes.pptx", media_type })], () => new Response("just some words, not a zip"));
    await until(() => document.body.textContent?.includes("just some words"));
    expect(document.body.textContent).toContain("just some words");
    expect(document.body.textContent).not.toContain("Can't read this file");
    expect(document.querySelector("[data-deck-preview]")).toBeNull();
    act(() => root.unmount());
  }
});
