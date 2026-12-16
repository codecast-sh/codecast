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
let fetchStarts: number[] = [];
let release: Array<() => void> = [];
let blobN = 0;
// Every setTimeout the code arms, by delay: the page poller's interval.
let armed: number[] = [];
const realSetTimeout = globalThis.setTimeout;
(globalThis as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => {
  armed.push(ms ?? 0);
  return (realSetTimeout as any)(fn, ms, ...rest);
};
const WORKING = { state: "working", since: 1, awaiting_since: null, chip: "working" };

beforeEach(() => {
  fetchCalls = [];
  fetchStarts = [];
  release = [];
  armed = [];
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
    fetchStarts.push(performance.now());
    return new Promise<Response>((done) => {
      release.push(() => done(new Response(String(url).includes("meta=1") ? JSON.stringify({ agent: String(url).includes("working") ? WORKING : null }) : "bytes", { status: 200 })));
    });
  };
  URL.createObjectURL = (() => `blob:${++blobN}`) as typeof URL.createObjectURL;
});

const { createRoot } = await import("react-dom/client");
const { createByteCache } = await import("../imageByteCache");
const { usePageAgent } = await import("../../hooks/usePageAgent");

afterAll(() => {
  (globalThis as any).setTimeout = realSetTimeout;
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
  return { host, root, render: () => act(async () => root.render(node)) };
}

const srcs = (host: HTMLElement) => [...host.querySelectorAll("img")].map((img) => img.getAttribute("src"));
const releaseAll = () => act(async () => {
  release.splice(0).forEach((r) => r());
  await settle();
});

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
  await releaseAll();
  expect(srcs(m.host)[0]).toStartWith("blob:"); // the tile paints from that one download
  await act(async () => m.root.unmount());
});

test("a tile already fetching an image is not joined by a second fetch from a later prefetch", async () => {
  const cache = createByteCache({ cacheName: "inflight-img-rev", whileResolving: "wait", onFailed: "remote" });
  const url = "https://storage.test/api/storage/reverse";
  function Tile() {
    return <img src={cache.useSrc(url)} />;
  }
  const m = mount(<Tile />);
  await m.render();
  await settle();
  cache.prefetch([url]);
  await settle();

  expect(fetchCalls).toEqual([url]);
  await releaseAll();
  expect(srcs(m.host)[0]).toStartWith("blob:");
  await act(async () => m.root.unmount());
});

test("two tiles of one image mounting at once share one fetch and both paint it", async () => {
  const cache = createByteCache({ cacheName: "inflight-img-two", whileResolving: "wait", onFailed: "remote" });
  const url = "https://storage.test/api/storage/twice";
  function Tile() {
    return <img src={cache.useSrc(url)} />;
  }
  const m = mount(
    <>
      <Tile />
      <Tile />
    </>,
  );
  await m.render();
  await settle();

  expect(fetchCalls).toEqual([url]);
  await releaseAll();
  const painted = srcs(m.host);
  expect(painted).toHaveLength(2);
  expect(painted[0]).toStartWith("blob:");
  expect(painted[1]).toBe(painted[0]);
  await act(async () => m.root.unmount());
});

test("a chat of seven images starts every visible image's fetch at once, none held behind the prefetch queue", async () => {
  const cache = createByteCache({ cacheName: "inflight-img-seven", whileResolving: "wait", onFailed: "remote" });
  const urls = Array.from({ length: 7 }, (_, i) => `https://storage.test/api/storage/seven-${i}`);
  // As the id->URL batch does: the URLs resolve, the bytes prefetch is told,
  // and the tiles mount on the same answer.
  cache.prefetch(urls);
  function Tile({ url }: { url: string }) {
    return <img src={cache.useSrc(url)} />;
  }
  const m = mount(
    <>
      {urls.map((u) => (
        <Tile key={u} url={u} />
      ))}
    </>,
  );
  const paintedAt = performance.now();
  await m.render();
  await settle();

  // Seven requests on the wire before any has answered: none waited on
  // another, each started once, each within the same tick as the paint.
  expect([...fetchCalls].sort()).toEqual([...urls].sort());
  for (const at of fetchStarts) expect(at - paintedAt).toBeLessThan(100);
  await releaseAll();
  expect(srcs(m.host).every((src) => src?.startsWith("blob:"))).toBe(true);
  expect(fetchCalls).toHaveLength(7);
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
  await releaseAll();
  await act(async () => m.root.unmount());
});

function Chip({ slug }: { slug: string }) {
  const agent = usePageAgent(slug, true);
  return <span className="chip">{agent?.chip ?? "none"}</span>;
}
const chips = (host: HTMLElement) => [...host.querySelectorAll(".chip")].map((el) => el.textContent);

test("both embeds paint from the one answer, and the page keeps one timer at the active interval", async () => {
  const m = mount(
    <>
      <Chip slug="working-both" />
      <Chip slug="working-both" />
    </>,
  );
  await m.render();
  await settle();
  expect(fetchCalls).toHaveLength(1);
  armed = [];
  await releaseAll();

  expect(chips(m.host)).toEqual(["working", "working"]);
  // One poll timer for the page, at 5 s while its agent works: not one per embed.
  expect(armed.filter((ms) => ms >= 1000)).toEqual([5_000]);
  await act(async () => m.root.unmount());
});

test("an idle page polls on the 30 s interval, once for all its embeds", async () => {
  const m = mount(
    <>
      <Chip slug="idle-both" />
      <Chip slug="idle-both" />
    </>,
  );
  await m.render();
  await settle();
  armed = [];
  await releaseAll();

  expect(chips(m.host)).toEqual(["none", "none"]);
  expect(armed.filter((ms) => ms >= 1000)).toEqual([30_000]);
  await act(async () => m.root.unmount());
});

test("an embed that unmounts and mounts again while the read is out waits on that read", async () => {
  const first = mount(<Chip slug="working-remount" />);
  await first.render();
  await settle();
  await act(async () => first.root.unmount());

  const again = mount(<Chip slug="working-remount" />);
  await again.render();
  await settle();
  expect(fetchCalls).toHaveLength(1);

  armed = [];
  await releaseAll();
  expect(chips(again.host)).toEqual(["working"]);
  expect(fetchCalls).toHaveLength(1);
  expect(armed.filter((ms) => ms >= 1000)).toEqual([5_000]);
  await act(async () => again.root.unmount());
});
