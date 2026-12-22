// The hook that fetches a file and hands it to a worker: a download that goes
// quiet ends instead of showing "Loading" forever, and a worker is ended the
// moment it answers. Run: bun test components/sheetPreview/useSheetPreview.mount.test.tsx
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { SheetPreviewState } from "./useSheetPreview";

// A quiet download should end in a blink, not in 30 seconds.
const limits = await import("./limits");
mock.module("./limits", () => ({ ...limits, SHEET_PREVIEW_STALL_MS: 60 }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useSheetPreview: typeof import("./useSheetPreview").useSheetPreview;
let dom: import("jsdom").JSDOM;
let seen: SheetPreviewState = { status: "loading" };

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

function Probe({ url }: { url: string }) {
  seen = useSheetPreview(url, "a.csv");
  return null;
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

test("a download that sends no byte is given up on", async () => {
  seen = { status: "loading" };
  const realFetch = globalThis.fetch;
  // The headers arrive, the body never does; aborting the request is what ends the read.
  globalThis.fetch = ((_url: string, init: RequestInit) =>
    Promise.resolve(
      new Response(new ReadableStream({ start(controller) { init.signal?.addEventListener("abort", () => controller.error(new Error("aborted"))); } })),
    )) as unknown as typeof fetch;
  try {
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<Probe url="https://example.com/a.csv" />));
    expect(seen.status).toBe("loading");
    await wait(300);
    expect(seen).toMatchObject({ status: "failed", failure: { code: "invalid" } });
    act(() => root.unmount());
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the worker is ended as soon as it answers", async () => {
  seen = { status: "loading" };
  const realFetch = globalThis.fetch;
  const realWorker = (globalThis as any).Worker;
  let terminated = 0;
  (globalThis as any).Worker = class {
    onmessage: ((e: unknown) => void) | null = null;
    onerror: (() => void) | null = null;
    postMessage() { queueMicrotask(() => this.onmessage?.({ data: { id: 0, ok: true, data: { tabs: [], omittedSheets: 0 } } })); }
    terminate() { terminated++; }
  };
  globalThis.fetch = (() => Promise.resolve(new Response("a,b\n1,2\n"))) as unknown as typeof fetch;
  try {
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<Probe url="https://example.com/b.csv" />));
    await wait(100);
    expect(seen.status).toBe("ready");
    expect(terminated).toBeGreaterThanOrEqual(1);
    act(() => root.unmount());
  } finally {
    globalThis.fetch = realFetch;
    (globalThis as any).Worker = realWorker;
  }
});
