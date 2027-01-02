import { afterAll, beforeEach, expect, test } from "bun:test";
import { PAGE_KEEPS_META } from "../../shared/contracts/pageEdge";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";

// Kept pages (lib/pageBodies) against an in-memory Cache Storage and a server that counts what it is asked.

const stores = new Map<string, Map<string, Response>>();
const cacheOf = (name: string) => {
  const m = stores.get(name) ?? new Map<string, Response>();
  stores.set(name, m);
  return {
    match: async (url: string) => m.get(url)?.clone(),
    put: async (url: string, r: Response) => void m.set(url, r),
    delete: async (url: string) => m.delete(url),
    keys: async () => [...m.keys()].map((url) => ({ url })),
  };
};
const asked: string[] = [];
let answer: (url: string) => Response | Promise<Response>;
const served = (version: number, head = PAGE_KEEPS_META) =>
  new Response(`<html><head>${head}</head><body>v${version}</body></html>`, { headers: { "X-Cast-Version": String(version) } });
const disk = new Map<string, string>();
const restore = replaceGlobals({
  localStorage: { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => void disk.set(k, v), removeItem: (k: string) => void disk.delete(k) },
  caches: { open: async (n: string) => cacheOf(n), delete: async (n: string) => stores.delete(n) },
  fetch: async (url: string) => { asked.push(url); return answer(url); },
});
afterAll(restore);
const { dropKeptPages, heldPageBody, keptDocument, loadPageBody, pageKeeper } = await import("./pageBodies");
const { confirmPages, isPageConfirmed, keepableVersion, pageConfirmed, shareConfirmed } = await import("./pageConfirmed");

const row = (slug: string, version = 1, more = {}) => ({ slug, version, gated: false, ...more });
const settle = () => Bun.sleep(5);

beforeEach(async () => {
  await dropKeptPages();
  asked.length = 0;
  answer = (url) => served(Number(/r=v(\d+)/.exec(url)![1]));
});

test("only an open page with no expiry may be kept", () => {
  expect(keepableVersion(row("aaaaaaaa", 3))).toBe(3);
  for (const r of [undefined, row("a", 3, { gated: true }), row("a", 3, { missing: true }), row("a", 3, { expires_at: 9 }), row("a", 3, { kind: "bundle" }), { slug: "a", version: 3 }, row("a", 0)])
    expect(keepableVersion(r as any)).toBeUndefined();
});

test("a kept page reads back with no request, and is fetched once", async () => {
  const keeper = pageKeeper();
  await keeper.update([row("aaaaaaaa"), row("bbbbbbbb", 2)]);
  await settle();
  expect(asked.length).toBe(2);
  await keeper.update([row("aaaaaaaa"), row("bbbbbbbb", 2)]);
  expect(await loadPageBody("aaaaaaaa", 1)).toContain("v1");
  expect(heldPageBody("aaaaaaaa", 1)).toBeUndefined();
  confirmPages([row("aaaaaaaa")]);
  expect(heldPageBody("aaaaaaaa", 1)).toContain("v1");
  expect(asked.length).toBe(2);
});

test("a new version replaces the old, and a page that closed goes", async () => {
  const keeper = pageKeeper();
  await keeper.update([row("aaaaaaaa"), row("bbbbbbbb")]);
  await settle();
  await loadPageBody("bbbbbbbb", 1);
  await keeper.update([row("aaaaaaaa", 2), row("bbbbbbbb", 1, { gated: true })]);
  await settle();
  expect([...stores.get("codecast:pages:v1")!.keys()].map((u) => u.split("/a/")[1])).toEqual(["aaaaaaaa?r=v2"]);
  expect(heldPageBody("bbbbbbbb", 1)).toBeUndefined();
});

test("a gate, a failure and another version are never kept", async () => {
  const keeper = pageKeeper();
  answer = (url) => url.includes("gate") ? new Response("password?") : url.includes("fail") ? new Response("", { status: 500 }) : served(7);
  await keeper.update([row("gategate"), row("failfail"), row("movedon1")]);
  await settle();
  expect(stores.get("codecast:pages:v1")?.size ?? 0).toBe(0);
});

test("a page that needs its own address is remembered, and framed", async () => {
  answer = () => served(1, "");
  await pageKeeper().update([row("aaaaaaaa")]);
  await settle();
  expect(await loadPageBody("aaaaaaaa", 1)).toBeNull();
  expect(asked.length).toBe(1);
});

test("at most three downloads run at once, and stop ends the rest", async () => {
  const release: Array<() => void> = [];
  answer = async (url) => { await new Promise<void>((r) => release.push(r)); return served(1); };
  const keeper = pageKeeper();
  await keeper.update(["a", "b", "c", "d", "e"].map((c) => row(c.repeat(8))));
  expect(asked.length).toBe(3);
  keeper.stop();
  release.forEach((r) => r());
  await settle();
  expect(asked.length).toBe(3);
});

test("any feed that says a page closed deletes its copy, linked or not, on its way or not", async () => {
  await pageKeeper().update([row("aaaaaaaa"), row("bbbbbbbb")]);
  await settle();
  let land = () => {};
  answer = async () => { await new Promise<void>((r) => { land = r; }); return served(1); };
  await loadPageBody("cccccccc", 1);
  confirmPages([{ slug: "aaaaaaaa", missing: true }, { slug: "cccccccc", gated: true }]);
  land();
  await settle();
  expect([...stores.get("codecast:pages:v1")!.keys()].map((u) => u.split("/a/")[1])).toEqual(["bbbbbbbb?r=v1"]);
});

test("the server's word counts in this window, or shared by another within six minutes", async () => {
  expect(isPageConfirmed("aaaaaaaa")).toBe(false);
  const giveUp = new AbortController();
  const waits = pageConfirmed("aaaaaaaa", giveUp.signal);
  const never = pageConfirmed("bbbbbbbb", giveUp.signal);
  confirmPages([row("aaaaaaaa")]);
  expect(await waits).toBe(true);
  giveUp.abort();
  expect(await never).toBe(false);
  shareConfirmed(["aaaaaaaa", "bbbbbbbb"]);
  const [key, value] = [...disk][0]!;
  await dropKeptPages();
  expect(isPageConfirmed("aaaaaaaa")).toBe(false);
  disk.set(key, value);
  expect([isPageConfirmed("aaaaaaaa"), isPageConfirmed("bbbbbbbb")]).toEqual([true, false]);
  // A window that just took over the syncing has no answers yet: it takes nothing away.
  shareConfirmed(["aaaaaaaa"]);
  confirmPages([row("cccccccc")]);
  shareConfirmed(["aaaaaaaa", "cccccccc"]);
  expect(Object.keys(JSON.parse(disk.get(key)!)).sort()).toEqual(["aaaaaaaa", "cccccccc"]);
  confirmPages([{ slug: "aaaaaaaa", gated: true }]);
  expect(isPageConfirmed("aaaaaaaa")).toBe(false);
  disk.set(key, JSON.stringify({ aaaaaaaa: Date.now() - 360_001 }));
  expect(isPageConfirmed("aaaaaaaa")).toBe(false);
});

test("a kept page sits in a document of ours with the served address as base, and neither shares an origin", () => {
  const src = "https://a.codecast.sh/cli/a/x?theme=dark&r=v1";
  const outer = new JSDOM(keptDocument('<!-- <head> --><!doctype html><html lang="en"><head><title>T</title></head><body class="b">x</body></html>', src)).window.document;
  const frame = outer.querySelector("iframe")!;
  expect(outer.baseURI).toBe(src);
  expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
  expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  const page = new JSDOM(frame.getAttribute("srcdoc")!).window.document;
  expect([page.baseURI, page.title, page.documentElement.lang, page.body.className, page.compatMode]).toEqual([src, "T", "en", "b", "CSS1Compat"]);
});

test("a kept page's Google Fonts never hold back its first paint; its other styles still do", () => {
  const google = "https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap";
  const doc = keptDocument(`<!doctype html><html><head><style>@import url("${google}");@import url(https://x.test/a.css);b{color:red}</style><link href="${google}" rel="stylesheet"><link rel="stylesheet" href="b.css"><link rel="preconnect" href="https://fonts.googleapis.com"></head><body><p>@import url("${google}");</p></body></html>`, "https://a.codecast.sh/cli/a/x?r=v1");
  const page = new JSDOM(new JSDOM(doc).window.document.querySelector("iframe")!.getAttribute("srcdoc")!).window.document;
  const sheets = [...page.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].map((l) => [l.getAttribute("href"), l.media]);
  expect(sheets).toEqual([[google, "print"], [google, "print"], ["b.css", ""]]);
  expect(page.querySelector("style")!.textContent).toBe("@import url(https://x.test/a.css);b{color:red}");
  expect(page.querySelector("p")!.textContent).toContain("@import");
  expect(page.querySelector("link[rel=preconnect]")!.hasAttribute("media")).toBe(false);
});

test("only the page's own markup is touched: scripts, attributes, comments, icon sheets and pages that ask for a face stay as they are", () => {
  const google = "https://fonts.googleapis.com/css2?family=Inter&display=swap";
  const drawn = (inside: string) => {
    const doc = keptDocument(`<!doctype html><html><head></head><body>${inside}</body></html>`, "https://a.codecast.sh/cli/a/x?r=v1");
    return new JSDOM(doc).window.document.querySelector("iframe")!.getAttribute("srcdoc")!;
  };
  for (const inside of [
    `<script>w.document.write('<link rel="stylesheet" href="${google}">')</script>`,
    `<script>w.document.write("<link rel='stylesheet' href='${google}'>")</script>`,
    `<script>const css = '<style>@import url("${google}");</style>'</script>`,
    `<iframe srcdoc="<link rel='stylesheet' href='${google}'><p>inner</p>"></iframe>`,
    `<div data-html="<link rel='stylesheet' href='${google}'>">x</div>`,
    `<!-- <link rel="stylesheet" href="${google}"> -->`,
    `<textarea><link rel="stylesheet" href="${google}"></textarea>`,
    `<link rel="stylesheet" href="https://fonts.googleapis.com/icon?family=Material+Icons">`,
    `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined">`,
    `<link rel="stylesheet" href="${google}"><script>document.fonts.load("16px Inter").then(draw)</script>`,
    `<meta http-equiv="Content-Security-Policy" content="script-src 'self'"><link rel="stylesheet" href="${google}">`,
  ]) {
    expect(drawn(inside)).toContain(`<body>${inside}</body>`);
    expect(drawn(inside)).not.toContain('media="print"');
  }
  // One that waits for its fonts is told when the late sheets are in (checked in Chrome: jsdom has no document.fonts).
  expect(drawn(`<link rel="stylesheet" href="${google}"><script>document.fonts.ready.then(draw)</script>`)).toMatch(/defineProperty\(F,"ready"[\s\S]*media="print"/);
  // A quote inside an unquoted value or the text does not hide the link after it.
  expect(drawn(`<p title=it's>it's</p><link rel="stylesheet" href="${google}">`)).toContain('media="print"');
});
