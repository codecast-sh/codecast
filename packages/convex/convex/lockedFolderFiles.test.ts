// A folder page's own files behind its lock: a reader who may open the page
// loads its stylesheet, its scripts and what the stylesheet names, and nobody
// opens one without a key. Addresses resolve as a browser resolves them, from
// the page's <base> and then from each file's own address.
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
// @ts-expect-error a plain ES module without types
import edge from "../../../infra/artifact-edge/worker.js";

setDefaultTimeout(120_000);

const HOST = "https://a.codecast.sh";
const FILES: Record<string, string> = {
  "index.html": `<!doctype html><html><head><title>Site</title><link rel="stylesheet" href="css/site.css"></head><body><a href="more/two.html">two</a><a href="#end">end</a><script src="js/app.js"></script></body></html>`,
  "css/site.css": `@import "extra.css"; body{background:url(../img/bg.svg)}`,
  "css/extra.css": `@font-face{font-family:x;src:url("x.woff2")}`,
  "css/x.woff2": "font bytes",
  "img/bg.svg": "<svg/>",
  "js/app.js": "console.log(1)",
  "more/two.html": `<script src="../js/app.js"></script>`,
};
let t: any;
let owner: Id<"users">;

beforeAll(async () => {
  t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    owner = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.dev" });
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken("tok"), name: "mac", created_at: 1, last_used_at: 1 });
  });
});
const post = async (route: string, body: Record<string, unknown>) =>
  (await t.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const publish = async (extra: Record<string, unknown> = {}, files = FILES) => {
  const res = await post("/cli/artifacts/publish", {
    api_token: "tok", title: "Site", kind: "bundle",
    files: Object.entries(files).map(([path, text]) => ({ path, content_b64: btoa(text) })), ...extra,
  });
  expect(res.error).toBeUndefined();
  return res as { slug: string; version: number };
};
/** Production's stored blobs are streams that can be read once; the test
 * runtime's can be read again. While `go` runs, a second read throws here too. */
async function readingOnce<T>(go: () => Promise<T>): Promise<T> {
  const { text, arrayBuffer } = Blob.prototype;
  const RealResponse = globalThis.Response;
  const read = new WeakSet<Blob>();
  const take = (blob: Blob) => {
    if (read.has(blob)) throw new TypeError("Can't re-read streaming Blob");
    read.add(blob);
  };
  Blob.prototype.text = function (this: Blob) { take(this); return text.call(this); };
  Blob.prototype.arrayBuffer = function (this: Blob) { take(this); return arrayBuffer.call(this); };
  globalThis.Response = class extends RealResponse {
    constructor(body?: ConstructorParameters<typeof RealResponse>[0], init?: ResponseInit) {
      if (body instanceof Blob) take(body);
      super(body, init);
    }
  } as typeof RealResponse;
  try {
    return await go();
  } finally {
    Object.assign(Blob.prototype, { text, arrayBuffer });
    globalThis.Response = RealResponse;
  }
}
const get = async (address: string) => {
  const url = new URL(address, HOST);
  const res: Response = await readingOnce(() => t.fetch(url.pathname + url.search, { method: "GET", redirect: "manual" }));
  return { status: res.status, cache: res.headers.get("cache-control"), location: res.headers.get("location"), text: await res.text() };
};
/** Every file the page reaches, by bundle path, at the address a browser asks for. */
async function load(page: string) {
  const { text } = await get(page);
  const base = new URL(text.match(/<base href="([^"]+)"/)![1].replace(/&amp;/g, "&"), new URL(page, HOST));
  const at: Record<string, string> = {};
  const follow = async (path: string, ref: string, from: URL | string) => {
    const url = new URL(ref, from);
    at[path] = url.href;
    return url;
  };
  const css = await follow("css/site.css", "css/site.css", base);
  const extra = await follow("css/extra.css", "extra.css", css);
  await follow("css/x.woff2", "x.woff2", extra);
  await follow("img/bg.svg", "../img/bg.svg", css);
  await follow("js/app.js", "js/app.js", base);
  const two = await follow("more/two.html", "more/two.html", base);
  expect(new URL("../js/app.js", two).href).toBe(at["js/app.js"]);
  return { at, base: base.href };
}
const everyFileOpens = async (at: Record<string, string>, files = FILES) => {
  for (const [path, address] of Object.entries(at)) expect([path, (await get(address)).text]).toEqual([path, files[path]]);
};

const PASSWORD = { access: { password: "pw" } };
const passwordKey = async (slug: string) => `k=${(await post("/cli/artifacts/unlock", { slug, password: "pw" })).k}`;
const locks: Array<[string, () => Promise<{ slug: string; key: string }>]> = [
  ["password", async () => {
    const { slug } = await publish(PASSWORD);
    return { slug, key: await passwordKey(slug) };
  }],
  ["email", async () => {
    const { slug } = await publish({ access: { email_gate: true } });
    return { slug, key: `e=${(await post("/cli/artifacts/email-unlock", { slug, email: "mo@acme.dev" })).e}` };
  }],
  ["password and email", async () => {
    const { slug } = await publish({ access: { password: "pw", email_gate: true } });
    return { slug, key: `${await passwordKey(slug)}&e=${(await post("/cli/artifacts/email-unlock", { slug, email: "mo@acme.dev" })).e}` };
  }],
  ["team", async () => {
    const { slug } = await publish();
    await t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Clinic", invite_code: "CLINIC12", created_at: 1 });
      const row = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
      await ctx.db.patch(row._id, { team_gate: team });
    });
    const { m } = await t.withIdentity({ subject: `${owner}|session` }).query(api.artifacts.ownerUnlock, { slug });
    return { slug, key: `m=${m}` };
  }],
];
for (const [name, make] of locks) {
  test(`${name} lock: a reader with the key loads every file, a stranger none`, async () => {
    const { slug, key } = await make();
    const { at } = await load(`/cli/a/${slug}/?${key}`);
    await everyFileOpens(at);
    for (const [path, address] of Object.entries(at)) {
      expect((await get(address)).cache).toBe("private, no-store");
      const wrong = address.replace(/([mke]=)[^/~]+/g, "$1guess");
      expect(wrong).not.toBe(address);
      for (const refused of [`/cli/a/${slug}/${path}`, `/cli/a/${slug}/_v/1/${path}`, wrong]) {
        expect((await get(refused)).text).not.toContain(FILES[path]);
      }
    }
  });
}

test("a locked folder's stylesheet shows the picture copied into the page", async () => {
  const original = "https://convex.codecast.sh/api/storage/00000000-0000-4000-8000-000000000000";
  const { slug } = await publish({ ...PASSWORD, files: [
    { path: "index.html", content_b64: btoa(FILES["index.html"]) },
    { path: "css/site.css", content_b64: btoa(`body{background:url(${original})}`) },
    { path: `_pic/${"a".repeat(32)}.png`, content_b64: btoa("picture bytes"), from: [original] },
  ] });
  const { at } = await load(`/cli/a/${slug}/?${await passwordKey(slug)}`);
  const shown = /url\((.+)\)/.exec((await get(at["css/site.css"])).text)![1];
  expect((await get(shown)).text).toBe("picture bytes");
  expect((await get(shown.split("?")[0])).text).not.toContain("picture bytes");
});

/** Where a browser asks for `ref`: from the first <base> outside a comment that has an href, else from the page. */
const resolve = (html: string, page: string, ref: string) => {
  const base = html.replace(/<!--[\s\S]*?-->/g, "").match(/<base\s[^>]*?href=["']?([^"'\s>]*)/)?.[1];
  return new URL(ref, base === undefined ? new URL(page, HOST) : new URL(base, new URL(page, HOST))).href;
};
for (const [name, head, ref, path] of [
  ["only a target", `<base target="_blank">`, "css/site.css", "css/site.css"],
  ["./", `<base href="./">`, "css/site.css", "css/site.css"],
  ["a folder, unquoted, after a target", `<base target=_top><base href=css/>`, "site.css", "css/site.css"],
  ["a base in a comment", `<!-- <base href="https://other.example/"> <head> -->`, "css/site.css", "css/site.css"],
  ["a base in a script", `<script>var s = '<base href="https://other.example/">';</script>`, "css/site.css", "css/site.css"],
] as const) {
  test(`a page with a <base> of its own (${name}) loads its files behind a lock and without one`, async () => {
    const files = { ...FILES, "index.html": `<!doctype html><html><head>${head}<title>B</title></head><body></body></html>` };
    const open = await publish({}, files);
    const locked = await publish(PASSWORD, files);
    for (const page of [`/cli/a/${open.slug}/`, `/cli/a/${locked.slug}/?${await passwordKey(locked.slug)}`]) {
      const { text } = await get(page);
      expect(text).toContain(head);
      expect((await get(resolve(text, page, ref))).text).toBe(FILES[path]);
    }
  });
}

test("a page whose <base> points outside its folder keeps it, and no key goes there", async () => {
  for (const href of ["https://other.example/x/", "//other.example/", "/", "../"]) {
    const { slug } = await publish(PASSWORD, { ...FILES, "index.html": `<head><base href="${href}"></head>` });
    const { text } = await get(`/cli/a/${slug}/?${await passwordKey(slug)}`);
    expect([...text.matchAll(/<base [^>]*>/g)].map((m) => m[0])).toEqual([`<base href="${href}">`]);
  }
});

test("a file's own query never displaces the reader's key", async () => {
  const { slug } = await publish({ access: { password: "pw", email_gate: true } });
  const key = `${await passwordKey(slug)}&e=${(await post("/cli/artifacts/email-unlock", { slug, email: "mo@acme.dev" })).e}`;
  const { at } = await load(`/cli/a/${slug}/?${key}`);
  for (const query of ["?x=1", "?k=1", "?e=1", "?k=1&e=1&m=1"]) expect((await get(at["js/app.js"] + query)).text).toBe(FILES["js/app.js"]);
  // Nor does a good key in the query rescue a wrong one in the path.
  expect((await get(`${at["js/app.js"].replace(/([ke]=)[^/~]+/g, "$1guess")}?${key}`)).text).not.toContain(FILES["js/app.js"]);
});

test("one key of two opens nothing", async () => {
  const { slug } = await publish({ access: { password: "pw", email_gate: true } });
  const k = await passwordKey(slug);
  expect((await get(`/cli/a/${slug}/_k/${k}/js/app.js`)).text).not.toContain(FILES["js/app.js"]);
});

test("an earlier version shows its own files", async () => {
  const { slug } = await publish({ ...PASSWORD, source_path: "/w/site" });
  const newer = { ...FILES, "js/app.js": "console.log(2)" };
  expect(await publish({ source_path: "/w/site" }, newer)).toMatchObject({ slug, version: 2 });
  const key = await passwordKey(slug);
  await everyFileOpens((await load(`/cli/a/${slug}/?${key}&v=1`)).at);
  await everyFileOpens((await load(`/cli/a/${slug}/?${key}`)).at, newer);
});

test("a link back to the page, or to a place in it, opens the page at its usual address", async () => {
  const { slug } = await publish(PASSWORD);
  const key = await passwordKey(slug);
  const { base } = await load(`/cli/a/${slug}/?${key}`);
  expect(await get(base)).toMatchObject({ status: 302, location: `/cli/a/${slug}/?${key}`, cache: "private, no-store" });
  expect((await get(`${base}?v=1`)).location).toBe(`/cli/a/${slug}/?v=1&${key}`);
});

test("a page without a lock keeps plain addresses, and no folder can hold the key's place", async () => {
  const { slug } = await publish();
  const { at, base } = await load(`/cli/a/${slug}/`);
  expect(base).toBe(`${HOST}/cli/a/${slug}/`);
  await everyFileOpens(at);
  expect((await post("/cli/artifacts/publish", { api_token: "tok", title: "x", kind: "bundle", files: [{ path: "index.html", content_b64: btoa("x") }, { path: "_k/a.js", content_b64: btoa("x") }] })).error).toContain("Invalid bundle path");
});

test("the shared web cache keeps none of a locked page's files", async () => {
  const { slug } = await publish(PASSWORD);
  const { at } = await load(`/cli/a/${slug}/?${await passwordKey(slug)}`);
  const real = { fetch: globalThis.fetch, caches: (globalThis as any).caches };
  const kept: string[] = [];
  try {
    globalThis.fetch = ((url: string) => t.fetch(new URL(url).pathname + new URL(url).search, { method: "GET" })) as typeof fetch;
    (globalThis as any).caches = { default: { match: async () => undefined, put: async (key: string) => void kept.push(key) } };
    for (const [path, address] of Object.entries(at)) {
      const res: Response = await edge.fetch(new Request(address), {}, undefined);
      expect([path, await res.text()]).toEqual([path, FILES[path]]);
      expect(res.headers.get("Cache-Control")).toStartWith("private");
    }
    expect(kept).toEqual([]);
  } finally {
    globalThis.fetch = real.fetch;
    (globalThis as any).caches = real.caches;
  }
});
