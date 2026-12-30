import { expect, test } from "bun:test";
import { pageSessions, publicPageUrls, warmDocuments, warmGalleries } from "./pageWarm";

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


test("background loads are bounded and deduplicated and a republish gets a new address", () => {
  const loads: HTMLIFrameElement[] = [];
  const doc = {
    body: { appendChild: (node: HTMLIFrameElement) => loads.push(node) },
    createElement: (tag: string) => ({ tag, remove() {}, setAttribute(name: string, value: string) { Object.assign(this, { [name]: value }); } }),
  } as unknown as Document;
  const warm = warmDocuments(doc);
  const urls = publicPageUrls(["abcdefgh", "ijklmnop"].map(slug => ({ slug, gated: false, version: 1 })), "dark");
  try {
    warm.update(urls);
    warm.update(urls);
    expect(loads.map(n => n.src)).toEqual(urls.slice(0, 3));
    loads[0].onload!(new Event("load"));
    expect(loads.map(n => n.src)).toEqual(urls);
    expect(loads.every(n => (n as any).tag === "iframe" && n.hidden && String(n.sandbox) === "")).toBe(true);
    warm.update([...urls, urls[0].replace("r=v1", "r=v2")]);
    loads[1].onload!(new Event("load"));
    expect(loads[4].src).toContain("r=v2");
  } finally {
    warm.stop();
  }
  expect(loads.every(n => !n.onload)).toBe(true);
});
