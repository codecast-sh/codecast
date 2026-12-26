import { describe, expect, test } from "bun:test";
import { PageNet, publicHttps, strips, underPage, type PageToDraw } from "./pageShotNet";

const O = { pages: "https://a.codecast.sh", convex: "https://convex.codecast.sh" };
const PAGE: PageToDraw = { slug: "abc", version: 4, keys: { k: "secret-k", m: "user.secret-m" } };
const UA = "Chrome";

/** A net whose internet is `answers`: a body, or a redirect. Records every request that left. */
function net(answers: Record<string, string | { to: string } | { status: number; headers?: Record<string, string> }>, page = PAGE) {
  const sent: Array<{ url: string; init: any }> = [];
  const it = new PageNet(page, O, async (url, init) => {
    sent.push({ url, init });
    const u = new URL(url);
    const a = answers[`${u.origin}${u.pathname}`];
    if (a === undefined) throw new Error("no such host");
    if (typeof a === "string") return new Response(a, { headers: { "Content-Type": "text/html", "X-Cast-Version": "4", "Content-Security-Policy": "sandbox allow-scripts", "Set-Cookie": "a=b" } });
    if ("to" in a) return new Response(null, { status: 302, headers: { Location: a.to } });
    return new Response("x", { status: a.status, headers: a.headers });
  });
  const get = (url: string, headers: Record<string, string> = {}) => it.load({ method: "GET", url, headers });
  return { it, sent, get };
}

test("only a public host over https is an address", () => {
  for (const url of ["https://fonts.gstatic.com/x", "https://cdn.example.org:443/a.png"]) expect(publicHttps(url)).not.toBeNull();
  for (const url of [
    "http://fonts.gstatic.com/x", "ftp://a.b/c", "https://localhost/", "https://box/", "https://127.0.0.1/", "https://10.0.0.5/", "https://169.254.169.254/latest/meta-data/",
    "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://[fd00::1]/", "https://db.internal/", "https://printer.local./", "https://a.b:8443/", "https://user:pw@a.b.com/", "nonsense",
  ]) expect(publicHttps(url)).toBeNull();
});

test("the page and its files are told from its neighbours", () => {
  for (const url of ["https://a.codecast.sh/abc", "https://a.codecast.sh/abc/pic.png", "https://convex.codecast.sh/cli/a/abc/_v/4/pic.png"]) expect(underPage(new URL(url), "abc", O)).toBe(true);
  for (const url of ["https://a.codecast.sh/abcd", "https://a.codecast.sh/", "https://convex.codecast.sh/abc", "https://convex.codecast.sh/cli/a/other/abc", "https://evil.test/abc"]) expect(underPage(new URL(url), "abc", O)).toBe(false);
});

describe("the page's document", () => {
  test("is fetched with its keys at its version, and the browser is shown neither", async () => {
    const { it, sent } = net({ "https://a.codecast.sh/abc": { to: "/abc/?k=secret-k" }, "https://a.codecast.sh/abc/": "<p>hi" });
    const doc = await it.document(UA) as any;
    expect(sent[0].url).toBe("https://a.codecast.sh/abc?r=v4&k=secret-k&m=user.secret-m");
    expect(sent[1].url).toContain("m=user.secret-m");
    expect(doc.url).toBe("https://a.codecast.sh/abc/");
    expect(doc.got.headers["content-security-policy"]).toStartWith("sandbox allow-scripts, connect-src https:; worker-src 'none'; object-src 'none'; frame-src https://a.codecast.sh ");
    expect(doc.got.headers["set-cookie"]).toBeUndefined();
  });

  test("another version, a refusal, or a page that leads away is no document", async () => {
    expect(await net({ "https://a.codecast.sh/abc": "<p>hi" }, { ...PAGE, version: 5 }).it.document(UA)).toHaveProperty("error");
    expect(await net({ "https://a.codecast.sh/abc": { status: 403 } }).it.document(UA)).toHaveProperty("error");
    const away = net({ "https://a.codecast.sh/abc": { to: "https://evil.example.org/x" }, "https://evil.example.org/x": "<p>" });
    expect(await away.it.document(UA)).toHaveProperty("error");
    expect(away.sent[1].url).toBe("https://evil.example.org/x");
  });
});

describe("what the page asks for", () => {
  test("every answer carries the second policy beside its own, so any of them opened in a frame has it", async () => {
    const { get } = net({ "https://a.codecast.sh/other": "<p>hi" });
    const got = await get("https://a.codecast.sh/other") as any;
    expect(got.headers["content-security-policy"]).toStartWith("sandbox allow-scripts, connect-src https:; worker-src 'none'");
  });

  test("another site is read, with no cookie, key or address of the page", async () => {
    const { sent, get } = net({ "https://cdn.example.org/a.css": "body{}" });
    const got = await get("https://cdn.example.org/a.css", { accept: "text/css", cookie: "x=1", authorization: "Bearer y", referer: "https://a.codecast.sh/abc?k=secret-k", "x-token": "t" }) as any;
    expect(new TextDecoder().decode(got.body)).toBe("body{}");
    expect(sent[0].init.headers).toEqual({ accept: "text/css" });
    expect(sent[0].init.redirect).toBe("manual");
    expect(sent[0].url).not.toContain("secret");
  });

  test("the page's own files get its keys; the same key to anyone else is refused", async () => {
    const { it, sent, get } = net({ "https://a.codecast.sh/abc/pic.png": "p", "https://a.codecast.sh/other": "q", "https://evil.example.org/i": "e" });
    await get("https://a.codecast.sh/abc/pic.png");
    expect(sent[0].url).toContain("k=secret-k");
    await get("https://a.codecast.sh/other");
    expect(sent[1].url).toBe("https://a.codecast.sh/other");
    for (const url of ["https://evil.example.org/i?x=secret-k", "https://evil.example.org/i?x=user%2Esecret-m", "https://a.codecast.sh/other?k=secret-k"]) expect(await get(url)).toEqual({ refused: "address" });
    expect(sent).toHaveLength(2);
    expect(it.left.addresses).toBe(3);
  });

  test("every hop of a redirect meets the same rules", async () => {
    const { sent, get } = net({
      "https://a.codecast.sh/abc/big.zip": { to: "https://files.example.org/big.zip" }, "https://files.example.org/big.zip": "zip",
      "https://ok.example.org/1": { to: "http://ok.example.org/2" }, "https://ok.example.org/3": { to: "https://192.168.1.1/admin" }, "https://ok.example.org/4": { to: "https://ok.example.org/4" },
      "https://a.codecast.sh/abc/leak": { to: "https://evil.example.org/?k=secret-k" },
    });
    expect(await get("https://a.codecast.sh/abc/big.zip")).toHaveProperty("body");
    expect(sent[1].url).toBe("https://files.example.org/big.zip");
    for (const url of ["https://ok.example.org/1", "https://ok.example.org/3", "https://a.codecast.sh/abc/leak"]) expect(await get(url)).toEqual({ refused: "address" });
    expect(await get("https://ok.example.org/4")).toEqual({ refused: "failed" });
    expect(sent.some((s) => /192\.168|evil/.test(s.url))).toBe(false);
  });

  test("writing is refused everywhere and counted, the page's own view beacon uncounted", async () => {
    const { it, sent } = net({});
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect(await it.load({ method, url: "https://convex.codecast.sh/cli/artifacts/comment", headers: {} })).toEqual({ refused: "write" });
    await it.load({ method: "POST", url: "https://convex.codecast.sh/cli/artifacts/view", headers: {} });
    expect(it.left.writes).toBe(4);
    expect(sent).toEqual([]);
  });

  test("a file asked for again is not fetched again, and one too large is not held", async () => {
    const { sent, get } = net({ "https://cdn.example.org/a": "a", "https://cdn.example.org/big": "x".repeat(9 * 1024 * 1024) });
    await Promise.all([get("https://cdn.example.org/a"), get("https://cdn.example.org/a")]);
    expect(sent).toHaveLength(1);
    expect(await get("https://cdn.example.org/big")).toEqual({ refused: "failed" });
  });
});

test("a page is cut into strips with nothing between them", () => {
  expect(strips(2000, 780)).toEqual([{ y: 0, height: 780 }, { y: 780, height: 780 }, { y: 1560, height: 440 }]);
  expect(strips(780, 780)).toEqual([{ y: 0, height: 780 }]);
});
