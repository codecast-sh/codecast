// ct-106862: conversation images loaded slowly and the page froze for seconds
// right after they arrived (replay rp-37192: nine /api/storage downloads at
// 2.1-3.1s each, three of them history preloads, then a 3s freeze on opening
// Settings → Accounts). These pin the three things that let image work compete
// with what the person is doing:
//   1. every conversation/chat image decodes off the main thread
//      (decoding="async"), so a big screenshot does not hold a frame;
//   2. history preloads go out at low network priority, so they yield to
//      what is on screen;
//   3. an image already queued by the history preload is downloaded once when
//      it mounts, not a second time beside the preload.

import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const STORAGE_URL = "https://convex.codecast.sh/api/storage/abc-123";

const realStorage = { ...(await import("../../hooks/useStorageImageUrl")) };
mock.module("../../hooks/useStorageImageUrl", () => ({
  ...realStorage,
  useStorageImageUrl: (storageId?: string | null) => (storageId ? STORAGE_URL : undefined),
  useStorageImageSrc: () => STORAGE_URL,
}));
const realImageSrc = { ...(await import("../../hooks/useImageSrc")) };
mock.module("../../hooks/useImageSrc", () => ({
  ...realImageSrc,
  useImageSrc: () => ({ src: STORAGE_URL, href: STORAGE_URL, storageResolved: true, storageMissing: false }),
}));

const { renderToStaticMarkup } = await import("react-dom/server");
const { ChatAttachments } = await import("../../components/chat/ChatAttachments");
const { ImageBlock } = await import("../../components/conversation/blocks/interactiveBlocks");
const { ModernImage } = await import("../../components/conversation/blocks/ModernImage");
const { createByteCache } = await import("../imageByteCache");

const imgTags = (html: string) => html.match(/<img\b[^>]*>/g) ?? [];

describe("images decode off the main thread", () => {
  it("a Classic transcript image", () => {
    const html = renderToStaticMarkup(<ImageBlock image={{ storage_id: "st1", media_type: "image/png" } as any} />);
    const tags = imgTags(html);
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag).toContain('decoding="async"');
  });

  it("a Modern transcript image", () => {
    const html = renderToStaticMarkup(
      <ModernImage image={{ storage_id: "st1", media_type: "image/png" } as any} src={STORAGE_URL} loaded={false} onLoad={() => {}} onError={() => {}} onOpen={() => {}} />,
    );
    const tags = imgTags(html);
    expect(tags.length).toBe(1);
    expect(tags[0]).toContain('decoding="async"');
  });

  it("a chat attachment", () => {
    const html = renderToStaticMarkup(
      <ChatAttachments messageId="m1" attachments={[{ storage_id: "st_image", name: "shot.png", mime: "image/png" }]} />,
    );
    const tags = imgTags(html);
    expect(tags.length).toBe(1);
    expect(tags[0]).toContain('decoding="async"');
  });
});

// ── Byte cache: preload priority and double downloads ───────────────────────

class FakeCache {
  store = new Map<string, Response>();
  async match(url: string | Request) { return this.store.get(typeof url === "string" ? url : url.url); }
  async put(url: string | Request, resp: Response) { this.store.set(typeof url === "string" ? url : url.url, resp); }
  async keys() { return [...this.store.keys()].map((u) => new Request(u)); }
  async delete(url: string | Request) { return this.store.delete(typeof url === "string" ? url : url.url); }
}

type Call = { url: string; init?: RequestInit };
let calls: Call[] = [];
const realFetch = globalThis.fetch;
const realCaches = (globalThis as any).caches;
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  calls = [];
  const caches = new Map<string, FakeCache>();
  (globalThis as any).caches = {
    open: async (name: string) => {
      let c = caches.get(name);
      if (!c) caches.set(name, (c = new FakeCache()));
      return c;
    },
  };
  // A slow network: each download takes a while, like the 2-3s in the replay.
  (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    await new Promise((r) => setTimeout(r, 15));
    return new Response("bytes", { status: 200 });
  };
});
afterEach(() => {
  (globalThis as any).fetch = realFetch;
  (globalThis as any).caches = realCaches;
});

describe("history preloads yield to what is on screen", () => {
  it("preload downloads go out at low priority", async () => {
    const cache = createByteCache({ cacheName: "prio", whileResolving: "wait", onFailed: "remote" });
    cache.prefetch(["https://x.test/a", "https://x.test/b"]);
    await settle();
    expect(calls.length).toBe(2);
    for (const c of calls) expect((c.init as any)?.priority).toBe("low");
  });

  it("an image the preload already queued downloads once when it mounts", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    const restore = replaceGlobals({
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    try {
      const { createRoot } = await import("react-dom/client");
      const cache = createByteCache({ cacheName: "dup", whileResolving: "wait", onFailed: "remote" });
      const url = "https://x.test/visible.png";
      function Shown() {
        const src = cache.useSrc(url);
        return <img src={src} alt="" />;
      }
      // The order useStorageImageUrl produces: the id resolves, the bytes are
      // handed to the history preload, and the waiting ImageBlock re-renders.
      cache.prefetch([url]);
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      await act(() => root.render(<Shown />));
      await act(() => settle(60));
      expect(calls.filter((c) => c.url === url).length).toBe(1);
      await act(() => root.unmount());
    } finally {
      closeDomWindow(dom);
      restore();
    }
  });
});

