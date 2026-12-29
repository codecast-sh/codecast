import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import worker, { browserPolicy } from "./worker.js";
import { makeEdge } from "./edge.testkit.js";

const realFetch = globalThis.fetch;
const realCaches = globalThis.caches;
const realNow = Date.now;
let now;
let store;
let background;
let sentUa;
let sentAuth;

beforeEach(() => {
  now = 1_000_000;
  Date.now = () => now;
  store = new Map();
  background = [];
  sentUa = [];
  sentAuth = [];
  // The PoP's cache: the worker puts by origin address and matches by request.
  globalThis.caches = {
    default: {
      match: async (req) => store.get(req.url)?.clone(),
      put: async (url, res) => void store.set(String(url), res),
      delete: async (url) => store.delete(String(url)),
    },
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.caches = realCaches;
  Date.now = realNow;
});

// Stand in for the origin, recording what the worker asked for and answering
// with the Cache-Control the zone hands the worker (always rewritten).
function stubOrigin(extra = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), cache: init?.cache });
    sentUa.push(init?.headers?.["User-Agent"] ?? null);
    sentAuth.push(init?.headers?.Authorization ?? null);
    return new Response(`body ${calls.length}`, {
      status: extra.status ?? 200,
      headers: { "Cache-Control": "max-age=14400", ...(extra.headers ?? {}) },
    });
  };
  return calls;
}

const ctx = { waitUntil: (p) => background.push(p) };
const { env } = makeEdge();
// A first open is stored behind the response, so what comes next waits for it.
const open = async (request) => {
  const res = await worker.fetch(request, env, ctx);
  if (res.headers.get("X-Edge-Cache") === "MISS") await Promise.all(background.splice(0));
  return res;
};
const get = (path) => open(new Request(`https://a.codecast.sh${path}`));
const later = (seconds) => {
  now += seconds * 1000;
};
const PUBLIC = "public, max-age=60, stale-while-revalidate=300";

describe("artifact edge cache", () => {
  test("a page nobody here has opened waits on the origin once, then is held", async () => {
    const calls = stubOrigin();
    const first = await get("/abcdefghijkl");
    expect(first.headers.get("X-Edge-Cache")).toBe("MISS");
    expect(first.headers.get("Cache-Control")).toBe(PUBLIC);
    expect(calls[0]).toEqual({ url: "https://convex.codecast.sh/cli/a/abcdefghijkl", cache: "no-store" });

    later(30);
    const second = await get("/abcdefghijkl");
    expect(second.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(await second.text()).toBe("body 1");
    expect(calls.length).toBe(1);
  });

  test("past fresh, the held copy is served at once and replaced behind the response", async () => {
    const calls = stubOrigin();
    await get("/abcdefghijkl");
    later(200);
    const res = await get("/abcdefghijkl");
    expect(res.headers.get("X-Edge-Cache")).toBe("STALE");
    expect(await res.text()).toBe("body 1");
    expect(background.length).toBe(1);
    await Promise.all(background);
    expect(calls.length).toBe(2);
    const next = await get("/abcdefghijkl");
    expect(next.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(await next.text()).toBe("body 2");
  });

  test("a refresh reaches the origin even though fetch reads the same store the held copy lives in", async () => {
    // Cloudflare's fetch answers from caches.default when an entry sits under
    // the fetched URL and the request does not opt out of the cache.
    const calls = stubOrigin();
    const origin = globalThis.fetch;
    globalThis.fetch = async (url, init) =>
      init?.cache !== "no-store" && store.has(String(url)) ? store.get(String(url)).clone() : origin(url, init);
    await get("/abcdefghijkl");
    for (let i = 0; i < 3; i++) {
      later(61);
      await get("/abcdefghijkl");
      await Promise.all(background.splice(0));
    }
    expect(calls.length).toBe(4);
    expect(await (await get("/abcdefghijkl")).text()).toBe("body 4");
  });

  test("a version-pinned address (r=vN) is held and kept by the browser for the whole bound, never refreshed", async () => {
    const calls = stubOrigin();
    const first = await get("/abcdefghijkl?theme=dark&embed=1&r=v3");
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=360");
    later(200);
    const res = await get("/abcdefghijkl?theme=dark&embed=1&r=v3");
    expect(res.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=160");
    expect(background.length).toBe(0);
    later(161);
    expect((await get("/abcdefghijkl?theme=dark&embed=1&r=v3")).headers.get("X-Edge-Cache")).toBe("MISS");
    expect(calls.length).toBe(2);
  });

  test("a pinned gated address is kept privately for the whole bound", async () => {
    stubOrigin();
    expect((await get("/abcdefghijkl?embed=1&k=tok&r=v2")).headers.get("Cache-Control")).toBe("private, max-age=360");
  });

  test("only r=v<number> pins: the reload badge's other values stay on the 60s policy", async () => {
    stubOrigin();
    expect((await get("/abcdefghijkl?r=1700000000")).headers.get("Cache-Control")).toBe(PUBLIC);
  });

  test("a copy older than the revocation bound is never served", async () => {
    const calls = stubOrigin();
    await get("/abcdefghijkl");
    later(361);
    const res = await get("/abcdefghijkl");
    expect(res.headers.get("X-Edge-Cache")).toBe("MISS");
    expect(await res.text()).toBe("body 2");
    expect(calls.length).toBe(2);
  });

  test("the browser's allowance is what is left of the bound, counted from the fetch", async () => {
    stubOrigin();
    await get("/abcdefghijkl");
    later(200);
    expect((await get("/abcdefghijkl")).headers.get("Cache-Control")).toBe("public, max-age=60, stale-while-revalidate=100");
    for (const age of [0, 59, 60, 200, 330, 359, 360, 4000]) {
      const [, fresh, stale] = /max-age=(\d+), stale-while-revalidate=(\d+)/.exec(browserPolicy(age)).map(Number);
      expect(age + fresh + stale).toBeLessThanOrEqual(Math.max(age, 360));
    }
  });

  test("the zone's four hour browser TTL and the worker's own bookkeeping never reach the browser", async () => {
    stubOrigin();
    await get("/abcdefghijkl/");
    const held = await get("/abcdefghijkl/");
    expect(held.headers.get("Cache-Control")).toBe(PUBLIC);
    expect(held.headers.get("X-Edge-Fetched-At")).toBeNull();
  });

  test("both path shapes share one copy", async () => {
    const calls = stubOrigin();
    await get("/abcdefghijkl?theme=dark");
    expect((await get("/cli/a/abcdefghijkl?theme=dark")).headers.get("X-Edge-Cache")).toBe("HIT");
    expect((await get("/abcdefghijkl?theme=light")).headers.get("X-Edge-Cache")).toBe("MISS");
    expect(calls.length).toBe(2);
  });

  test("the scripts a page runs are held too", async () => {
    const calls = stubOrigin();
    await get("/cli/player.js");
    expect(calls[0].url).toBe("https://convex.codecast.sh/cli/player.js");
    expect((await get("/cli/player.js")).headers.get("X-Edge-Cache")).toBe("HIT");
    expect((await get("/cli/secrets.js")).status).toBe(404);
  });

  // Gate tokens: fetched past the shared cache and never stored, but the
  // browser holding the token may keep the page for the same bound as an open
  // one, privately.
  for (const path of [
    "/abcdefghijkl?k=deadbeef",
    "/abcdefghijkl?e=tok",
    "/abcdefghijkl?m=tok",
    "/abcdefghijkl/img/logo.png?k=tok",
    "/abcdefghijkl/_k/k=tok~e=tok/css/site.css",
    "/abcdefghijkl/_k/m=user.tok/_v/2/img/logo.png",
  ]) {
    test(`${path} is never stored here, and kept only by its own browser`, async () => {
      const calls = stubOrigin();
      const one = await get(path);
      const two = await get(path);
      expect(calls.length).toBe(2);
      expect(calls[0].cache).toBe("no-store");
      expect(calls[0].url).toBe(`https://convex.codecast.sh/cli/a${path}`);
      expect(store.size).toBe(0);
      for (const res of [one, two]) expect(res.headers.get("Cache-Control")).toBe("private, max-age=60, stale-while-revalidate=300");
    });
  }

  test("a gated answer that failed is not kept even by the browser", async () => {
    stubOrigin({ status: 500 });
    expect((await get("/abcdefghijkl?k=deadbeef")).headers.get("Cache-Control")).toBe("private, no-store");
  });

  // Live reads and single-use answers: fetched past the cache, never stored,
  // never browser-cacheable, gate token or not.
  for (const path of [
    "/abcdefghijkl?meta=1",
    "/abcdefghijkl?meta=1&k=tok",
    "/abcdefghijkl/_data",
    "/abcdefghijkl/_data/spend?k=tok",
    "/abcdefghijkl/_k/k=tok/_data/spend",
    "/abcdefghijkl?edit=1",
    "/abcdefghijkl/film.mp4?download=film.mp4",
  ]) {
    test(`${path} is never stored`, async () => {
      const calls = stubOrigin();
      const one = await get(path);
      const two = await get(path);
      expect(calls.length).toBe(2);
      expect(calls[0].cache).toBe("no-store");
      expect(calls[0].url).toBe(`https://convex.codecast.sh/cli/a${path}`);
      expect(store.size).toBe(0);
      for (const res of [one, two]) expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    });
  }

  test("every answer may be timed by the page that frames it", async () => {
    stubOrigin();
    expect((await get("/abcdefghijkl")).headers.get("Timing-Allow-Origin")).toBe("*");
  });

  test("a missing page is not held, so a page published a moment later appears", async () => {
    const calls = stubOrigin({ status: 404 });
    const res = await get("/abcdefghijkl");
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    await get("/abcdefghijkl");
    expect(calls.length).toBe(2);
  });

  test("a closed page's refusal is not held, and neither is what a reader's key opens", async () => {
    const calls = stubOrigin({ status: 403 });
    for (let i = 0; i < 2; i++) {
      const res = await get("/abcdefghijkl");
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(calls.length).toBe(2);
    stubOrigin();
    await get("/abcdefghijkl?m=u1.key");
    expect(store.size).toBe(0);
  });

  test("the bundle redirect comes back onto this host and is held", async () => {
    const calls = stubOrigin({ status: 301, headers: { Location: "/cli/a/abcdefghijkl/?theme=dark" } });
    expect((await get("/abcdefghijkl?theme=dark")).headers.get("Location")).toBe("/abcdefghijkl/?theme=dark");
    const again = await get("/abcdefghijkl?theme=dark");
    expect(again.status).toBe(301);
    expect(again.headers.get("Location")).toBe("/abcdefghijkl/?theme=dark");
    expect(calls.length).toBe(1);
  });

  test("a failed refresh leaves the held copy in place", async () => {
    stubOrigin();
    await get("/abcdefghijkl");
    later(100);
    globalThis.fetch = async () => {
      throw new Error("origin down");
    };
    expect((await get("/abcdefghijkl")).headers.get("X-Edge-Cache")).toBe("STALE");
    await Promise.all(background);
    expect(await (await get("/abcdefghijkl")).text()).toBe("body 1");
  });

  test("a malformed slug never reaches the origin", async () => {
    const calls = stubOrigin();
    expect((await get("/nope")).status).toBe(404);
    expect(calls).toEqual([]);
  });

  const HOST_UA = "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 CodecastApp/1.1.253 (abcdefghijkl)";
  const getAs = (path, ua) => open(new Request(`https://a.codecast.sh${path}`, { headers: { "User-Agent": ua } }));

  test("an installed app's host bypasses the cache both ways and is the only request whose user agent reaches the origin", async () => {
    const calls = stubOrigin();
    // A browser's copy is held...
    await getAs("/abcdefghijkl", "Mozilla/5.0 Chrome/140");
    expect(sentUa).toEqual([null]);
    // ...and never answers the host, which goes to the origin with its user agent.
    const host = await getAs("/abcdefghijkl", HOST_UA);
    expect(host.headers.get("X-Edge-Cache")).toBe("BYPASS");
    expect(host.headers.get("Cache-Control")).toBe("private, no-store");
    expect(host.headers.get("Vary")).toBe("User-Agent");
    expect(await host.text()).toBe("body 2");
    expect(sentUa).toEqual([null, HOST_UA]);
    // The host's answer was not stored: the browser still gets its own copy.
    const browser = await getAs("/abcdefghijkl", "Mozilla/5.0 Chrome/140");
    expect(browser.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(await browser.text()).toBe("body 1");
    expect(browser.headers.get("Vary")).toBe("User-Agent");
    // Assets under the slug bypass too.
    await getAs("/abcdefghijkl/app.js", HOST_UA);
    expect(calls.map((c) => c.url).at(-1)).toBe("https://convex.codecast.sh/cli/a/abcdefghijkl/app.js");
    expect(sentUa.at(-1)).toBe(HOST_UA);
  });

  test("the page's version header and its CORS exposure reach the host and a browser, held or not", async () => {
    stubOrigin({ headers: { "X-Cast-Version": "7", "Access-Control-Expose-Headers": "X-Cast-Version", "Content-Security-Policy": "sandbox allow-scripts allow-same-origin" } });
    const host = await getAs("/abcdefghijkl/?host=app", HOST_UA);
    expect(host.headers.get("X-Cast-Version")).toBe("7");
    expect(host.headers.get("Access-Control-Expose-Headers")).toBe("X-Cast-Version");
    expect(host.headers.get("Content-Security-Policy")).toBe("sandbox allow-scripts allow-same-origin");
    await get("/abcdefghijkl/?host=app");
    const held = await get("/abcdefghijkl/?host=app");
    expect(held.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(held.headers.get("X-Cast-Version")).toBe("7");
    expect(held.headers.get("Access-Control-Expose-Headers")).toBe("X-Cast-Version");
  });

  test("a host user agent naming another page is a browser here", async () => {
    stubOrigin();
    await get("/zzzzzzzzzzzz");
    const res = await getAs("/zzzzzzzzzzzz", HOST_UA);
    expect(res.headers.get("X-Edge-Cache")).toBe("HIT");
    expect(sentUa).toEqual([null]);
  });

  const getWith = (path, headers) => open(new Request(`https://a.codecast.sh${path}`, { headers }));

  test("the installed-app info (?app=1) is never held, so a republish shows on the next poll", async () => {
    const calls = stubOrigin();
    const first = await get("/abcdefghijkl?app=1");
    expect(first.headers.get("Cache-Control")).toBe("private, no-store");
    expect(first.headers.get("X-Edge-Cache")).toBeNull();
    const second = await get("/abcdefghijkl?app=1");
    expect(await second.text()).toBe("body 2");
    expect(calls).toHaveLength(2);
    expect(store.size).toBe(0);
  });

  test("an identity token (i=) is a gate: never held in the shared cache", async () => {
    const calls = stubOrigin();
    const res = await get("/abcdefghijkl?i=tok");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=60, stale-while-revalidate=300");
    await get("/abcdefghijkl?i=tok");
    expect(calls).toHaveLength(2);
    expect(store.size).toBe(0);
  });

  test("the app's sign-in reaches the origin only on answers nothing here holds", async () => {
    stubOrigin();
    const auth = { Authorization: "Bearer jwt" };
    await getWith("/abcdefghijkl?app=1", auth);
    await getWith("/abcdefghijkl", { ...auth, "User-Agent": HOST_UA });
    expect(sentAuth).toEqual(["Bearer jwt", "Bearer jwt"]);
    // A page that is held goes upstream without it, so its copy is the anonymous page.
    await getWith("/abcdefghijkl", auth);
    await getWith("/abcdefghijkl?k=x", auth);
    expect(sentAuth.slice(2)).toEqual([null, null]);
  });
});

describe("clearing a page's held copies", () => {
  const SLUG = "abcdefghijkl";
  const HELD = [`/${SLUG}`, `/${SLUG}/`, `/${SLUG}?v=1`, `/${SLUG}?r=v2`, `/${SLUG}?raw=1`, `/${SLUG}?src=raw`, `/${SLUG}?diff=1..2`, `/${SLUG}/img/logo.png`, `/${SLUG}/_v/1/img/logo.png`];
  let edge;
  let page;
  beforeEach(() => {
    page = () => new Response("old");
    edge = makeEdge(async (url) => (url.includes(SLUG) ? page() : new Response("other")));
    globalThis.fetch = edge.fetch;
  });
  const ask = (body, secret = "clear-secret", location = "PDX") =>
    edge.at(location, "/_clear", { method: "POST", headers: secret === null ? {} : { Authorization: `Bearer ${secret}` }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const gone = () => new Response("not here", { status: 404 });

  test("every address of the page goes, in every location, and no other page's", async () => {
    for (const where of ["PDX", "FRA"]) for (const path of [...HELD, "/zzzzzzzzzzzz", "/cli/player.js"]) await edge.at(where, path);
    expect(edge.held()).toHaveLength(2 * (HELD.length + 2));
    page = gone;
    const res = await ask({ slugs: [SLUG] });
    expect([res.status, await res.json()]).toEqual([200, { cleared: 1 }]);
    expect(edge.held()).toEqual(["PDX /zzzzzzzzzzzz", "PDX /__held/cli/player.js", "FRA /zzzzzzzzzzzz", "FRA /__held/cli/player.js"]);
    for (const where of ["PDX", "FRA"]) for (const path of HELD) expect((await edge.at(where, path)).status).toBe(404);
  });

  test("only the secret clears, and a worker without one clears nothing", async () => {
    await edge.at("PDX", `/${SLUG}`);
    for (const secret of [null, "", "clear-secre", "clear-secret2"]) expect((await ask({ slugs: [SLUG] }, secret)).status).toBe(401);
    edge.env.EDGE_CLEAR_SECRET = undefined;
    for (const secret of [null, "undefined", "clear-secret"]) expect((await ask({ slugs: [SLUG] }, secret)).status).toBe(401);
    expect([edge.purges, edge.held().length]).toEqual([[], 1]);
  });

  test("only pages can be named", async () => {
    for (const body of ["", "null", {}, { slugs: [] }, { slugs: ["*"] }, { slugs: [SLUG, "a,b"] }, { slugs: [7] }, { slugs: SLUG }, { slugs: Array(101).fill(SLUG) }]) {
      expect((await ask(body)).status).toBe(400);
    }
    expect(edge.purges).toEqual([]);
  });

  test("a fetch on its way when the clear arrives is not kept", async () => {
    let answer;
    const slow = new Promise((resolve) => (answer = resolve));
    page = () => slow;
    const opened = edge.at("PDX", `/${SLUG}`);
    await ask({ slugs: [SLUG] }, undefined, "FRA");
    later(20);
    answer(new Response("old"));
    expect(await (await opened).text()).toBe("old");
    await edge.settle();
    expect(edge.held()).toEqual([]);
  });

  test("a clear that lands while a copy is being stored takes it out again", async () => {
    await edge.at("PDX", "/zzzzzzzzzzzz");
    const real = globalThis.caches.default;
    const put = real.put;
    real.put = async (...args) => {
      // The clear marks the page and purges, then the copy lands.
      await ask({ slugs: [SLUG] }, undefined, "FRA");
      await put(...args);
    };
    await edge.at("PDX", `/${SLUG}`);
    expect(edge.purges).toHaveLength(1);
    expect(edge.held()).toEqual(["PDX /zzzzzzzzzzzz"]);
  });

  test("a refresh behind a reader is not kept either, and a page opened after a clear is", async () => {
    await edge.at("PDX", `/${SLUG}`);
    later(100);
    let answer;
    page = () => new Promise((resolve) => (answer = resolve));
    expect((await edge.at("PDX", `/${SLUG}`, undefined, { leave: true })).headers.get("X-Edge-Cache")).toBe("STALE");
    const running = edge.settle();
    await ask({ slugs: [SLUG] }, undefined, "FRA");
    answer(new Response("old"));
    await running;
    expect(edge.held()).toEqual([]);
    later(5);
    page = () => new Response("new");
    await edge.at("PDX", `/${SLUG}`);
    expect(await (await edge.at("PDX", `/${SLUG}`)).text()).toBe("new");
    expect(edge.held()).toHaveLength(1);
  });

  test("when the page's clears cannot be asked, the reader gets the page and nothing is kept", async () => {
    edge.clearsDown = true;
    const res = await edge.at("PDX", `/${SLUG}`);
    expect([res.status, await res.text(), edge.held()]).toEqual([200, "old", []]);
    // Purged all the same, but told as a failure so the backend asks again.
    expect((await ask({ slugs: [SLUG] })).status).toBe(502);
    expect(edge.purges).toHaveLength(1);
  });

  test("a purge that is refused, limited or not set up says so", async () => {
    edge.purgeAnswer = () => Response.json({ success: false, errors: [{ code: 971, message: "slow down" }] }, { status: 429, headers: { "Retry-After": "12" } });
    const limited = await ask({ slugs: [SLUG] });
    expect([limited.status, limited.headers.get("Retry-After"), (await limited.json()).error]).toEqual([429, "12", "Purge refused (429): 971 slow down"]);
    edge.purgeAnswer = () => Response.json({ success: false, errors: [] });
    expect((await ask({ slugs: [SLUG] })).status).toBe(502);
    edge.purgeAnswer = () => { throw new Error("no route"); };
    expect((await ask({ slugs: [SLUG] })).status).toBe(502);
    edge.env.CLOUDFLARE_CACHE_PURGE_TOKEN = undefined;
    expect((await ask({ slugs: [SLUG] })).status).toBe(503);
  });

  test("a clear asks for the tags of the pages named and nothing else, once, whatever the answer", async () => {
    const refused = (status, body = { success: false, errors: [{ code: 1, message: "no" }] }) => () => Response.json(body, { status });
    const answers = {
      taken: [null, 200],
      "a refusal": [refused(403), 502],
      "a refusal said with a 200": [refused(200), 502],
      "a bad request": [refused(400), 502],
      "a limit": [refused(429), 429],
      "a server error": [refused(500), 502],
      "an answer that is not JSON": [() => new Response("<html>", { status: 200 }), 502],
      "a network error": [() => { throw new Error("no route"); }, 502],
    };
    const other = "zzzzzzzzzzzz";
    // The last one is a page nobody ever opened or published.
    for (const slugs of [[SLUG], [SLUG, "mmmmmmmmmmmm"], ["nnnnnnnnnnnn"]]) for (const [name, [purgeAnswer, status]] of Object.entries(answers)) {
      await edge.at("PDX", `/${other}`);
      edge.apiCalls.length = 0;
      edge.purgeAnswer = purgeAnswer;
      expect([name, (await ask({ slugs })).status]).toEqual([name, status]);
      // Equal whole: no purge_everything, hosts, prefixes or files beside the tags.
      expect([name, edge.apiCalls]).toEqual([name, [{ url: "https://api.cloudflare.com/client/v4/zones/zone1/purge_cache", method: "POST", body: { tags: slugs.map((s) => `page-${s}`) } }]]);
      expect(edge.held()).toContain(`PDX /${other}`);
    }
    // What the caller adds is not passed on, and a clear that is turned away asks for nothing.
    edge.purgeAnswer = null;
    edge.apiCalls.length = 0;
    await ask({ slugs: [SLUG], purge_everything: true, hosts: ["a.codecast.sh"], prefixes: ["a.codecast.sh/"], files: ["https://a.codecast.sh/"], tags: ["page"] });
    expect(edge.apiCalls.map((c) => c.body)).toEqual([{ tags: [`page-${SLUG}`] }]);
    edge.apiCalls.length = 0;
    await ask({ purge_everything: true });
    await ask({ slugs: [SLUG] }, "wrong");
    edge.env.CLOUDFLARE_ZONE_ID = undefined;
    await ask({ slugs: [SLUG] });
    expect(edge.apiCalls).toEqual([]);
  });

  test("a clear that arrives while a page is still streaming in leaves no copy", async () => {
    let body;
    page = () => new Response(new ReadableStream({ start: (c) => { body = c; c.enqueue(new TextEncoder().encode("first ")); } }));
    const res = await edge.at("PDX", `/${SLUG}`, undefined, { leave: true });
    // The store has begun: its first check has passed.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const clearing = await edge.at("FRA", "/_clear", { method: "POST", headers: { Authorization: "Bearer clear-secret" }, body: JSON.stringify({ slugs: [SLUG] }) }, { leave: true });
    expect(clearing.status).toBe(200);
    body.enqueue(new TextEncoder().encode("last"));
    body.close();
    expect(await res.text()).toBe("first last");
    await edge.settle();
    expect(edge.held()).toEqual([]);
  });

  test("a refresh that finds the page closed drops the copy", async () => {
    await edge.at("PDX", `/${SLUG}`);
    page = gone;
    later(61);
    expect((await edge.at("PDX", `/${SLUG}`)).headers.get("X-Edge-Cache")).toBe("STALE");
    expect((await edge.at("PDX", `/${SLUG}`)).status).toBe(404);
  });

  test("the reader never waits on the store", async () => {
    edge.env.PAGE_CLEARS = { idFromName: (n) => n, get: () => ({ fetch: () => new Promise(() => {}) }) };
    const res = await edge.at("PDX", `/${SLUG}`, undefined, { leave: true });
    expect(await res.text()).toBe("old");
  });
});

describe("a page with an expiry", () => {
  const closing = (seconds) => {
    const at = now + seconds * 1000;
    globalThis.fetch = async () => (now < at ? new Response("open", { headers: { "X-Cast-Closes-At": String(at) } }) : new Response("expired", { status: 410 }));
  };
  for (const path of ["/abcdefghijkl", "/abcdefghijkl?v=1", "/abcdefghijkl?r=v2", "/abcdefghijkl?raw=1", "/abcdefghijkl?diff=1..2", "/abcdefghijkl/img/logo.png"]) {
    test(`${path} is never answered from here, or kept by the browser, past it`, async () => {
      closing(100);
      const first = await get(path);
      expect(first.headers.get("X-Cast-Closes-At")).toBeNull();
      expect(first.headers.get("Cache-Control")).toBe(path.includes("r=v") ? "public, max-age=100" : "public, max-age=60, stale-while-revalidate=40");
      later(99);
      const last = await get(path);
      expect(last.headers.get("Cache-Control")).toBe(path.includes("r=v") ? "public, max-age=1" : "public, max-age=1, stale-while-revalidate=0");
      expect(await last.text()).toBe("open");
      later(1);
      expect((await get(path)).status).toBe(410);
    });
  }

  test("a far expiry changes nothing, and a gated copy is cut to it too", async () => {
    closing(86_400);
    expect((await get("/abcdefghijkl")).headers.get("Cache-Control")).toBe(PUBLIC);
    closing(30);
    expect((await get("/abcdefghijkl?k=tok")).headers.get("Cache-Control")).toBe("private, max-age=30, stale-while-revalidate=0");
  });
});
