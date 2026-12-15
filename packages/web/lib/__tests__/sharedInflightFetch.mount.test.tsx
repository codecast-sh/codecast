import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-112143: a chat's images and published-page embeds were each fetched
// twice at once. A request already on the wire for a URL must be the one
// every later reader waits on, whoever started it:
// - an image the history prefetch is downloading, when its tile mounts;
// - a page's ?meta=1 live state, when a second embed of it mounts before the
//   first answer lands.

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const realFetch = globalThis.fetch;
const realCaches = (globalThis as any).caches;
const realCreateObjectURL = URL.createObjectURL;

let fetchCalls: string[] = [];
let release: Array<() => void> = [];

beforeEach(() => {
  fetchCalls = [];
  release = [];
  const store = new Map<string, Response>();
  (globalThis as any).caches = {
    open: async () => ({
      match: async (u: string) => store.get(u),
      put: async (u: string, r: Response) => void store.set(u, r),
      keys: async () => [],
      delete: async (u: string) => store.delete(u),
    }),
  };
  // Every request hangs until the test lets it answer: the slow response the
  // replay saw, which is exactly the window a second reader arrives in.
  (globalThis as any).fetch = (url: string) => {
    fetchCalls.push(String(url));
    return new Promise<Response>((done) => {
      release.push(() => done(new Response(String(url).includes("meta=1") ? JSON.stringify({ agent: null }) : "bytes", { status: 200 })));
    });
  };
  URL.createObjectURL = (() => "blob:test") as typeof URL.createObjectURL;
});

const { createRoot } = await import("react-dom/client");
const { createByteCache } = await import("../imageByteCache");
const { usePageAgent } = await import("../../hooks/usePageAgent");

afterAll(() => {
  (globalThis as any).fetch = realFetch;
  (globalThis as any).caches = realCaches;
  URL.createObjectURL = realCreateObjectURL;
  closeDomWindow(dom);
  restoreGlobals();
});

const settle = () => new Promise((r) => setTimeout(r, 20));

function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  return { root, render: () => act(async () => root.render(node)) };
}

test("an image the prefetch is still downloading is not fetched again when its tile mounts", async () => {
  const cache = createByteCache({ cacheName: "inflight-img", whileResolving: "wait", onFailed: "remote" });
  const url = "https://storage.test/api/storage/3738e762";
  cache.prefetch([url]);
  await settle();
  expect(fetchCalls).toEqual([url]); // the prefetch is on the wire

  function Tile() {
    return <img src={cache.useSrc(url)} />;
  }
  const m = mount(<Tile />);
  await m.render();
  await settle();

  expect(fetchCalls).toEqual([url]);
  release.forEach((r) => r());
  await act(async () => m.root.unmount());
});

test("two embeds of one page mounting together read its live state once", async () => {
  function Embed() {
    usePageAgent("kAMEKZzrhMh1", true);
    return null;
  }
  const m = mount(
    <>
      <Embed />
      <Embed />
    </>,
  );
  await m.render();
  await settle();

  expect(fetchCalls.filter((u) => u.includes("/cli/a/kAMEKZzrhMh1?meta=1"))).toHaveLength(1);
  release.forEach((r) => r());
  await settle();
  await act(async () => m.root.unmount());
});
