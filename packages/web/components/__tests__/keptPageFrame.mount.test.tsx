import { afterAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider } from "convex/react";
import { PAGE_KEEPS_META } from "../../../shared/contracts/pageEdge";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// A page kept on this machine (lib/pageBodies) draws from its body, in a conversation and in a pane, and never with
// codecast's own origin.

const client = offlineConvexClient("https://example.convex.cloud");
const watchQuery = spyOn(client, "watchQuery").mockImplementation((() => ({
  onUpdate: () => () => {},
  localQueryResult: () => undefined,
  localQueryLogs: () => undefined,
  journal: () => undefined,
})) as never);
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
class Observer { observe() {} unobserve() {} disconnect() {} }
const kept = new Map<string, string>();
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: Observer,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async () => { throw new Error("offline"); },
  caches: {
    open: async () => ({
      match: async (url: string) => kept.has(url) ? new Response(kept.get(url), { headers: { "X-Kept-At": String(Date.now()) } }) : undefined,
      put: async () => {}, delete: async () => true, keys: async () => [],
    }),
    delete: async () => true,
  },
});
const { createRoot } = await import("react-dom/client");
const { PublishedPageEmbed } = await import("../PublishedPageEmbed");
const { FrameBackend } = await import("../browser/backends/FrameBackend");
const { useInboxStore } = await import("../../store/inboxStore");
const { confirmPages } = await import("../../lib/pageConfirmed");
const { canvasPageUrl } = await import("../../lib/publishedPageUrls");

afterAll(async () => {
  watchQuery.mockRestore();
  await client.close();
  closeDomWindow(dom);
  restoreGlobals();
});

const seed = (slug: string, more = {}) => useInboxStore.setState({
  pageEmbeds: { ...(useInboxStore.getState() as any).pageEmbeds, [slug]: { _id: slug, slug, gated: false, title: "A page", version: 2, ...more } },
} as any);
const keep = (slug: string, confirmed = true) => {
  if (confirmed) confirmPages([{ slug, gated: false, version: 2 }]);
  kept.set(canvasPageUrl(slug, 2), `<html><head>${PAGE_KEEPS_META}</head><body>local</body></html>`);
};

async function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<ConvexProvider client={client}>{node}</ConvexProvider>); await Bun.sleep(20); });
  return { frame: () => container.querySelector("iframe"), unmount: () => act(() => root.unmount()) };
}
const states: unknown[] = [];
const pane = (slug: string) => (
  <FrameBackend {...({ source: { kind: "url", url: canvasPageUrl(slug, 2) }, reloadToken: 0, onTitle() {}, onUrl() {}, onState: (s: unknown) => states.push(s) } as any)} />
);

test("an embed draws the kept body at its address, sandboxed", async () => {
  seed("Kept12345678");
  keep("Kept12345678");
  const m = await mount(<PublishedPageEmbed slug="Kept12345678" />);
  expect(m.frame()!.getAttribute("srcdoc")).toContain("local");
  expect(m.frame()!.getAttribute("srcdoc")).toContain("embed=1&amp;r=v2");
  expect(m.frame()!.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(m.frame()!.getAttribute("sandbox")).not.toContain("allow-same-origin");
  await m.unmount();
});

test("a kept page is shown once its content is in place, before its load event", async () => {
  seed("Draw12345678");
  keep("Draw12345678");
  const m = await mount(<PublishedPageEmbed slug="Draw12345678" />);
  const frame = m.frame()!;
  const says = (source: unknown) => act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", { data: { type: "codecast:drawn" }, source: source as Window }));
  });
  expect(frame.getAttribute("srcdoc")).toContain("codecast:drawn");
  const box = frame.closest(".page-embed")!;
  expect(box.hasAttribute("data-loaded")).toBe(false);
  await says(window);
  expect(box.hasAttribute("data-loaded")).toBe(false);
  await says(frame.contentWindow);
  expect(box.hasAttribute("data-loaded")).toBe(true);
  await m.unmount();
});

test("a page not kept is framed where it is served", async () => {
  seed("Miss12345678");
  confirmPages([{ slug: "Miss12345678", gated: false, version: 2 }]);
  const m = await mount(<PublishedPageEmbed slug="Miss12345678" />);
  expect(m.frame()!.hasAttribute("srcdoc")).toBe(false);
  expect(m.frame()!.getAttribute("src")).toContain("Miss12345678");
  await m.unmount();
});

test("a pane draws the kept body without codecast's origin, offline too", async () => {
  seed("Pane12345678");
  keep("Pane12345678");
  const m = await mount(pane("Pane12345678"));
  expect(m.frame()!.getAttribute("srcdoc")).toContain("local");
  expect(m.frame()!.getAttribute("sandbox")).toContain("allow-scripts");
  expect(m.frame()!.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(states.some((s: any) => s.kind === "unreachable")).toBe(false);
  await m.unmount();
});

test("a page that closed is never drawn from what was kept", async () => {
  seed("Shut12345678", { gated: true, locked: true });
  keep("Shut12345678");
  const m = await mount(<>{pane("Shut12345678")}<PublishedPageEmbed slug="Shut12345678" /></>);
  expect(m.frame()!.hasAttribute("srcdoc")).toBe(false);
  await m.unmount();
});

test("a row left on disk is not the server's word: unconfirmed, the page is framed where it is served", async () => {
  seed("Disk12345678");
  keep("Disk12345678", false);
  const m = await mount(<PublishedPageEmbed slug="Disk12345678" />);
  expect(m.frame()).toBeNull();
  await act(() => Bun.sleep(900));
  expect(m.frame()!.hasAttribute("srcdoc")).toBe(false);
  // The server's word comes while that load is still going: the kept body takes over.
  await act(async () => { confirmPages([{ slug: "Disk12345678", gated: false, version: 2 }]); await Bun.sleep(20); });
  expect(m.frame()!.getAttribute("srcdoc")).toContain("local");
  await m.unmount();
});

test("a page already on screen is left alone when the server's word comes late", async () => {
  seed("Late12345678");
  keep("Late12345678", false);
  const m = await mount(<PublishedPageEmbed slug="Late12345678" />);
  await act(() => Bun.sleep(900));
  await act(async () => { m.frame()!.dispatchEvent(new dom.window.Event("load")); });
  await act(async () => { confirmPages([{ slug: "Late12345678", gated: false, version: 2 }]); await Bun.sleep(20); });
  expect(m.frame()!.hasAttribute("srcdoc")).toBe(false);
  await m.unmount();
});

test("a kept embed shows neither the codecast bar nor its button", async () => {
  const { brandArtifactHtml } = await import("@codecast/convex/convex/artifactPages");
  const html = brandArtifactHtml("<html><head></head><body>x</body></html>", {
    title: "T", updatedAt: 1, shareUrl: "https://codecast.sh/a/Embd12345678", version: 1, currentVersion: 1, slug: "Embd12345678",
  } as any);
  const run = (head: string) => {
    const host = new JSDOM("<iframe></iframe>", { runScripts: "dangerously", pretendToBeVisual: true });
    const doc = host.window.document.querySelector("iframe")!.contentDocument!;
    doc.open();
    doc.write(html.replace("<head>", `<head>${head}`));
    doc.close();
    const shown = !doc.documentElement.classList.contains("__cc_embed");
    host.window.close();
    return shown;
  };
  expect(run('<base data-codecast-kept href="https://a.codecast.sh/cli/a/Embd12345678?theme=dark&embed=1&r=v1">')).toBe(false);
  expect(run('<base data-codecast-kept href="https://a.codecast.sh/cli/a/Embd12345678?r=v1">')).toBe(true);
});
