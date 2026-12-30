import { expect, test } from "bun:test";
import { pageSessions, publicPageUrls, warmDocuments, warmFrame, warmGalleries } from "./pageWarm";

test("recent sessions outside the inbox come first and overlap only once", () => {
  expect(pageSessions([{kind:"view",key:"v"}, {kind:"session",key:"old"}, {kind:"session",key:"both"}], new Set(["inbox","both"]))).toEqual(["old","both","inbox"]);
});

test("only confirmed public versions warm, for both frame addresses", () => {
  const page = { slug: "abcdefgh", version: 3, gated: false };
  expect(publicPageUrls([page,page,{...page,slug:"private1",gated:true},{slug:"unknown1"}],"dark")).toEqual([
    expect.stringContaining("/cli/a/abcdefgh?theme=dark&embed=1&r=v3"),
    expect.stringContaining("/cli/a/abcdefgh?r=v3"),
  ]);
});

test("gallery reads stay bounded, skip unchanged sessions and ignore late replies", async () => {
  let active = 0, peak = 0;
  const calls: string[] = [], received: string[] = [];
  const queue = warmGalleries(async id => {
    calls.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { _id:id, pages:[] };
  }, row => received.push(row._id));
  const sessions = new Map([["a",1],["b",1],["c",1],["d",1]]);
  queue.update(sessions);
  queue.update(new Map([["a",1],["c",1],["d",1]]));
  await Bun.sleep(0);
  expect(peak).toBe(2);
  expect(received).toEqual(["a","c","d"]);
  queue.update(new Map([["a",1],["c",2],["d",1]]));
  queue.stop();
  await Bun.sleep(0);
  expect(calls).toEqual(["a","b","c","d","c"]);
  expect(received).toEqual(["a","c","d"]);
});

test("warm only document bytes, with bounded requests and no third-party loads", async () => {
  const loads: string[] = [];
  const signals: AbortSignal[] = [];
  const releases: (() => void)[] = [];
  const warm = warmDocuments(async (url, init) => {
    loads.push(url);
    signals.push(init.signal!);
    expect(init.credentials).toBe("omit");
    await new Promise<void>(resolve => releases.push(resolve));
    return new Response('<img src="https://tracker.invalid/pixel"><iframe src="https://tracker.invalid"></iframe>', {
      headers: { "Content-Type": "text/html" },
    });
  });
  const urls = publicPageUrls(["abcdefgh", "ijklmnop"].map(slug => ({ slug, gated: false, version: 1 })), "dark");
  try {
    warm.update(urls);
    warm.update(urls);
    expect(loads).toEqual(urls.slice(0, 3));
    releases[0]();
    await Bun.sleep(0);
    expect(loads).toEqual(urls);
    warm.update([...urls, urls[0].replace("r=v1", "r=v2")]);
    releases[1]();
    await Bun.sleep(0);
    expect(loads[4]).toContain("r=v2");
    expect(loads.length).toBe(5);
  } finally {
    warm.stop();
    for (const release of releases) release();
  }
  expect(signals.slice(2).every(s => s.aborted)).toBe(true);
});

test("frame warming requires embedded CSP before navigation and otherwise falls back", async () => {
  const attributes = new Map<string, string>();
  const controller = new AbortController();
  let appended = false;
  const frame = {
    setAttribute(key: string, value: string) { attributes.set(key, value); },
    remove() { appended = false; },
  };
  const doc = {
    createElement: () => frame,
    body: { appendChild() {
      expect(attributes.get("sandbox")).toBe("");
      expect(attributes.get("csp")).toBe("default-src 'none'");
      appended = true;
    } },
  } as unknown as Document;
  expect(warmFrame(doc, "https://example.org", controller.signal)).toBeUndefined();
  expect(appended).toBe(false);
  Object.assign(frame, { csp: "" });
  const navigation = warmFrame(doc, "https://example.org", controller.signal);
  expect(appended).toBe(true);
  controller.abort();
  await navigation;
  expect(appended).toBe(false);
});
