// The hook that fetches a file and hands it to a worker. Its three limits each have a test that fails
// without the line behind it: the size cap (known size, declared length, bytes that arrive), the
// download that goes quiet, and the parse that runs past 30 seconds. No test waits on the clock: the
// timers are fake and a held answer is let go once the "loading" state has been seen.
// Run: bun test components/sheetPreview/useSheetPreview.mount.test.tsx
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, setDefaultTimeout, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { SHEET_PREVIEW_MAX_FILE_BYTES, SHEET_PREVIEW_PARSE_TIMEOUT_MS, SHEET_PREVIEW_STALL_MS } from "./limits";
import type { SheetPreviewState } from "./useSheetPreview";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useSheetPreview: typeof import("./useSheetPreview").useSheetPreview;
let dom: import("jsdom").JSDOM;
let seen: SheetPreviewState = { status: "loading" };

// The setup loads jsdom and React, which takes longer than the 5 second default on a busy machine.
setDefaultTimeout(120_000);
beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ useSheetPreview } = await import("./useSheetPreview"));
});
afterAll(() => closeDomWindow(dom));

const realFetch = globalThis.fetch;
const realWorker = (globalThis as any).Worker;
let fetched = 0;
let terminated = 0;
/** What the last fake worker was told, so a test can answer when it chooses. */
let worker: { answer: (data: unknown) => void } | null = null;

beforeEach(() => {
  jest.useFakeTimers();
  seen = { status: "loading" };
  fetched = 0;
  terminated = 0;
  worker = null;
  (globalThis as any).Worker = class {
    onmessage: ((e: unknown) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { worker = { answer: (data) => this.onmessage?.({ data }) }; }
    postMessage() {}
    terminate() { terminated++; }
  };
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  (globalThis as any).Worker = realWorker;
});

function Probe({ url, size }: { url: string; size?: number }) {
  seen = useSheetPreview(url, "a.xlsx", size);
  return null;
}
const respond = (make: (init: RequestInit) => Response) => {
  globalThis.fetch = ((_url: string, init: RequestInit) => { fetched++; return Promise.resolve(make(init)); }) as unknown as typeof fetch;
};
async function mount(size?: number) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(<Probe url="https://example.com/a.xlsx" size={size} />));
  return root;
}
const tick = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
/** A body of `chunks` pieces of 1 MiB, which counts how many were pulled. */
function bodyOf(chunks: number, pulled: { n: number; cancelled: boolean }): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(c) { if (pulled.n++ < chunks) c.enqueue(new Uint8Array(1024 * 1024)); else c.close(); },
    cancel() { pulled.cancelled = true; },
  });
}
const MIB = 1024 * 1024;

test("a file the caller knows is past the cap is refused without a request", async () => {
  respond(() => new Response("x"));
  const root = await mount(SHEET_PREVIEW_MAX_FILE_BYTES + 1);
  expect(seen).toMatchObject({ status: "failed", failure: { code: "too-large", limitBytes: SHEET_PREVIEW_MAX_FILE_BYTES } });
  expect(fetched).toBe(0);
  act(() => root.unmount());
});

test("a body that says it is past the cap is refused before a byte of it is read", async () => {
  let opened = 0;
  respond(() => ({ ok: true, headers: new Headers({ "content-length": String(SHEET_PREVIEW_MAX_FILE_BYTES + 1) }), body: { getReader: () => { opened++; throw new Error("read"); } } }) as unknown as Response);
  const root = await mount();
  expect(seen).toMatchObject({ status: "failed", failure: { code: "too-large", limitBytes: SHEET_PREVIEW_MAX_FILE_BYTES } });
  expect(opened).toBe(0);
  act(() => root.unmount());
});

test("a body that sends more than the cap, whatever it said, is cut off while it streams", async () => {
  const pulled = { n: 0, cancelled: false };
  respond(() => new Response(bodyOf(SHEET_PREVIEW_MAX_FILE_BYTES / MIB + 5, pulled)));
  const root = await mount();
  expect(seen).toMatchObject({ status: "failed", failure: { code: "too-large", limitBytes: SHEET_PREVIEW_MAX_FILE_BYTES } });
  // It stopped reading at the first piece past the cap, and told the server so.
  expect(pulled.n).toBeLessThanOrEqual(SHEET_PREVIEW_MAX_FILE_BYTES / MIB + 2);
  expect(pulled.cancelled).toBe(true);
  expect(worker).toBeNull();
  act(() => root.unmount());
});

test("a body of exactly the cap is read and handed to the parse", async () => {
  respond(() => new Response(bodyOf(SHEET_PREVIEW_MAX_FILE_BYTES / MIB, { n: 0, cancelled: false })));
  const root = await mount();
  expect(seen.status).toBe("loading");
  expect(worker).not.toBeNull();
  act(() => root.unmount());
});

test("a download that sends no byte is given up on after the stall limit", async () => {
  // The headers arrive, the body never does; aborting the request is what ends the read.
  respond((init) => new Response(new ReadableStream({ start(c) { init.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); } })));
  const root = await mount();
  expect(seen.status).toBe("loading");
  await tick(SHEET_PREVIEW_STALL_MS - 1);
  expect(seen.status).toBe("loading");
  await tick(1);
  // The file was not unreadable, the server was slow: the message says so.
  expect(seen).toMatchObject({ status: "failed", failure: { message: "Took too long to open", code: "timeout" } });
  act(() => root.unmount());
});

test("each piece that arrives starts the stall limit over, so a slow download that keeps coming is not cut off", async () => {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  respond((init) => new Response(new ReadableStream({ start(c) { body = c; init.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); } })));
  const root = await mount();
  // Three pieces, each 20 seconds after the one before: 60 seconds in all, and never 30 seconds without one.
  for (let i = 0; i < 3; i++) {
    await tick(SHEET_PREVIEW_STALL_MS - 10_000);
    expect(seen.status).toBe("loading");
    await act(async () => body.enqueue(new Uint8Array(10)));
  }
  expect(seen.status).toBe("loading");
  await act(async () => body.close());
  // The download completed, so a worker has the file and nothing has failed.
  expect(worker).not.toBeNull();
  expect(seen.status).toBe("loading");
  act(() => root.unmount());
});

test("closing the page while the worker parses ends the worker", async () => {
  respond(() => new Response("a,b\n1,2\n"));
  const root = await mount();
  expect(worker).not.toBeNull();
  expect(terminated).toBe(0);
  act(() => root.unmount());
  expect(terminated).toBe(1);
  // An answer that arrives after the page is gone changes nothing and does not throw.
  worker!.answer({ id: 0, ok: true, data: { tabs: [], omittedSheets: 0 } });
});

test("a parse that runs past 30 seconds ends the worker, says it took too long, and a late answer changes nothing", async () => {
  respond(() => new Response("a,b\n1,2\n"));
  const root = await mount();
  expect(seen.status).toBe("loading");
  expect(worker).not.toBeNull();
  await tick(SHEET_PREVIEW_PARSE_TIMEOUT_MS - 1);
  expect(seen.status).toBe("loading");
  expect(terminated).toBe(0);
  await tick(1);
  expect(seen).toMatchObject({ status: "failed", failure: { message: "Took too long to open", code: "timeout" } });
  expect(terminated).toBeGreaterThanOrEqual(1);
  await act(async () => worker!.answer({ id: 0, ok: true, data: { tabs: [], omittedSheets: 0 } }));
  expect(seen.status).toBe("failed");
  act(() => root.unmount());
});

test("the worker is ended as soon as it answers, and the answer is what shows", async () => {
  respond(() => new Response("a,b\n1,2\n"));
  const root = await mount();
  // Held until the loading state has been seen, however long the machine took to get here.
  expect(seen.status).toBe("loading");
  expect(terminated).toBe(0);
  await act(async () => worker!.answer({ id: 0, ok: true, data: { tabs: [], omittedSheets: 0 } }));
  expect(seen.status).toBe("ready");
  expect(terminated).toBeGreaterThanOrEqual(1);
  act(() => root.unmount());
});
