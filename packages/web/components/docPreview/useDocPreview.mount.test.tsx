// The document's own part of the preview hook: the worker it spawns, and what an in-thread read
// (a browser with no Worker) makes of a real file. The fetch, size cap and stall limit are the shared
// hook's, tested through useSheetPreview.mount.test.tsx.
// Run: bun test components/docPreview/useDocPreview.mount.test.tsx
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { DocPreviewState } from "./useDocPreview";
import { docxOf, p, r } from "./__tests__/docxFixture";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useDocPreview: typeof import("./useDocPreview").useDocPreview;
let dom: import("jsdom").JSDOM;
let seen: DocPreviewState = { status: "loading" };

setDefaultTimeout(120_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ useDocPreview } = await import("./useDocPreview"));
});
afterAll(() => closeDomWindow(dom));

const realFetch = globalThis.fetch;
const realWorker = (globalThis as any).Worker;
afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as any).Worker = realWorker;
});

function Probe({ name }: { name: string }) {
  seen = useDocPreview("https://example.com/f", name);
  return null;
}
async function open(bytes: Uint8Array, name = "a.docx") {
  (globalThis as any).Worker = undefined;
  globalThis.fetch = (async () => new Response(bytes as any)) as unknown as typeof fetch;
  seen = { status: "loading" };
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(<Probe name={name} />));
  for (let i = 0; i < 100 && seen.status === "loading"; i++) await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  act(() => root.unmount());
}

test("a document read in the page's own thread comes back as blocks", async () => {
  await open(docxOf(p(r("Hello there"))));
  expect(seen.status).toBe("ready");
  if (seen.status !== "ready") return;
  expect(seen.data.blocks[0]).toMatchObject({ k: "p" });
  expect(JSON.stringify(seen.data.blocks)).toContain("Hello there");
});

test("bytes that are no document say they cannot be read, and an old .doc name is refused whatever the bytes", async () => {
  await open(new TextEncoder().encode("plain text"));
  expect(seen).toMatchObject({ status: "failed", failure: { code: "invalid" } });
  await open(docxOf(p(r("x"))), "old.doc");
  expect(seen).toMatchObject({ status: "failed", failure: { code: "invalid" } });
});

test("with a Worker, the document's own worker is the one spawned and its answer is what the hook gives", async () => {
  const spawned: string[] = [];
  (globalThis as any).Worker = class {
    onmessage: ((e: unknown) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: URL) { spawned.push(String(url)); }
    postMessage() { queueMicrotask(() => this.onmessage?.({ data: { ok: true, data: { blocks: [], notes: [], images: [], cut: false, left: [] } } })); }
    terminate() {}
  };
  globalThis.fetch = (async () => new Response(new Uint8Array(10) as any)) as unknown as typeof fetch;
  seen = { status: "loading" };
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(<Probe name="a.docx" />));
  for (let i = 0; i < 50 && seen.status === "loading"; i++) await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  act(() => root.unmount());
  expect(spawned).toHaveLength(1);
  expect(spawned[0]).toContain("docPreview.worker");
  expect(seen.status).toBe("ready");
});

test("the file is fetched without the page's credentials: a link a file came from is not a request as the signed-in person", async () => {
  const inits: Array<RequestInit | undefined> = [];
  (globalThis as any).Worker = undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    inits.push(init);
    return new Response(docxOf(p(r("x"))) as any);
  }) as unknown as typeof fetch;
  seen = { status: "loading" };
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(<Probe name="a.docx" />));
  for (let i = 0; i < 100 && seen.status === "loading"; i++) await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  act(() => root.unmount());
  expect(inits).toHaveLength(1);
  expect(inits[0]?.credentials).toBe("omit");
});
