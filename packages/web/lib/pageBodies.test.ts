import { afterAll, beforeEach, expect, test } from "bun:test";
import { PAGE_KEEPS_META } from "../../shared/contracts/pageEdge";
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
const restore = replaceGlobals({
  caches: { open: async (n: string) => cacheOf(n), delete: async (n: string) => stores.delete(n) },
  fetch: async (url: string) => { asked.push(url); return answer(url); },
});
afterAll(restore);
const { dropKeptPages, heldPageBody, keepableVersion, keptDocument, loadPageBody, pageKeeper } = await import("./pageBodies");

const row = (slug: string, version = 1, more = {}) => ({ slug, version, gated: false, ...more });
const settle = () => Bun.sleep(5);

beforeEach(async () => {
  await dropKeptPages();
  asked.length = 0;
  answer = (url) => served(Number(/r=v(\d+)/.exec(url)![1]));
});

test("only an open page with no expiry may be kept", () => {
  expect(keepableVersion(row("aaaaaaaa", 3))).toBe(3);
  for (const r of [undefined, row("a", 3, { gated: true }), row("a", 3, { missing: true }), row("a", 3, { expires_at: 9 }), { slug: "a", version: 3 }, row("a", 0)])
    expect(keepableVersion(r as any)).toBeUndefined();
});

test("a kept page reads back with no request, and is fetched once", async () => {
  const keeper = pageKeeper();
  await keeper.update([row("aaaaaaaa"), row("bbbbbbbb", 2)]);
  await settle();
  expect(asked.length).toBe(2);
  await keeper.update([row("aaaaaaaa"), row("bbbbbbbb", 2)]);
  expect(await loadPageBody("aaaaaaaa", 1)).toContain("v1");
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

test("a kept document starts at the address it is served from, ahead of the page's own head", () => {
  const doc = keptDocument('<!doctype html><html><head lang="en"><script>1</script></head></html>', "https://a.codecast.sh/cli/a/x?theme=dark&r=v1");
  expect(doc).toContain('<head lang="en"><meta name="referrer" content="no-referrer"><base data-codecast-kept href="https://a.codecast.sh/cli/a/x?theme=dark&amp;r=v1"><script>');
});
