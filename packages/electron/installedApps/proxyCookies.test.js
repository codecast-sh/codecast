// Run: node --test packages/electron/installedApps/proxyCookies.test.js
//
// Which cookies of an access proxy may be handed to a Mac app: the page host's
// only, never one that also works on the backend.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeHost, domainCovers, parseSetCookie, reachOf, handOver, cookieHeaderFor, cookieHeaderOf, setCookiesOf } = require("./proxyCookies");

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const PAGE = "pages.example.com";
const BACKEND = ["app.example.com", "backend.example.com"];
const over = (lines, extra = {}) => handOver(lines, { pageHost: PAGE, backendHosts: BACKEND, now: NOW, requestPath: "/k3j2h4ab", ...extra });
// Fake value built at run time: no token-shaped literal lives in the source.
const VALUE = ["session", Buffer.from("cookie-0123456789").toString("hex")].join("-");

test("hosts compare lower case, without leading or trailing dots, in their ASCII form", () => {
  assert.equal(normalizeHost(".Example.COM"), "example.com");
  assert.equal(normalizeHost("..example.com."), "example.com");
  assert.equal(normalizeHost("bücher.example"), "xn--bcher-kva.example");
  for (const bad of ["", "  ", "a b.example", "a/b", "user@host", "host:80", null, undefined]) assert.equal(normalizeHost(bad), null, String(bad));
});

test("a Domain covers its own host and the hosts under it, nothing above or beside", () => {
  assert.equal(domainCovers("example.com", "example.com"), true);
  assert.equal(domainCovers(".EXAMPLE.com", "app.example.com"), true, "a leading dot and a different case change nothing");
  assert.equal(domainCovers("example.com", "deep.app.example.com"), true);
  assert.equal(domainCovers("app.example.com", "example.com"), false, "a parent is not covered by its child");
  assert.equal(domainCovers("app.example.com", "pages.example.com"), false, "a sibling is not covered");
  assert.equal(domainCovers("ample.com", "example.com"), false, "a suffix of the text is no parent");
  assert.equal(domainCovers("example.com", "notexample.com"), false);
  assert.equal(domainCovers("0.0.1", "10.0.0.1"), false, "an address only ever matches itself");
  assert.equal(domainCovers("10.0.0.1", "10.0.0.1"), true);
});

test("a Set-Cookie line is read for its name, value and attributes", () => {
  const c = parseSetCookie(`CAS=${VALUE}; Path=/; Domain=.Pages.Example.com; Secure; HttpOnly; SameSite=Lax; Max-Age=600`, { now: NOW });
  assert.deepEqual(c, { name: "CAS", value: VALUE, domain: "pages.example.com", path: "/", secure: true, httpOnly: true, sameSite: "lax", expires: NOW + 600_000, gone: false });
  assert.equal(parseSetCookie("a=b; Expires=Wed, 01 Jan 2020 00:00:00 GMT", { now: NOW }).gone, true, "a date in the past is a deletion");
  assert.equal(parseSetCookie("a=b; Max-Age=0; Expires=Fri, 01 Jan 2100 00:00:00 GMT", { now: NOW }).gone, true, "Max-Age wins over Expires");
  assert.equal(parseSetCookie("a=b; Max-Age=60; Expires=Wed, 01 Jan 2020 00:00:00 GMT", { now: NOW }).gone, false);
  assert.equal(parseSetCookie("a=b", { now: NOW, requestPath: "/k3j2h4ab" }).path, "/", "no Path: the request path's directory");
  assert.equal(parseSetCookie("a=b", { now: NOW, requestPath: "/cli/a/k3j2h4ab" }).path, "/cli/a");
  assert.equal(parseSetCookie("a=b", { now: NOW }).expires, null, "no date: a session cookie");
  for (const bad of ["", "novalue", "=x", "a b=c", "a=b c", "a=\u0001", `a=${"x".repeat(5000)}`, 7, null]) assert.equal(parseSetCookie(bad, { now: NOW }), null, String(bad).slice(0, 20));
});

test("only a cookie with no Domain, or with exactly the page host as its Domain, is the page host's own", () => {
  const ctx = { pageHost: PAGE, backendHosts: BACKEND };
  const c = (domain) => ({ domain });
  assert.equal(reachOf(c(null), ctx), "ok", "host only");
  assert.equal(reachOf(c(PAGE), ctx), "ok", "the page host itself");
  assert.equal(reachOf(c(".Pages.Example.COM"), ctx), "ok", "leading dot and case");
  assert.equal(reachOf(c("example.com"), ctx), "wide", "a parent domain");
  assert.equal(reachOf(c(".example.com"), ctx), "wide", "a leading dot does not hide it");
  assert.equal(reachOf(c("EXAMPLE.COM"), ctx), "wide", "case does not hide it");
  for (const backendHosts of [[], ["codecast.corp.test"]]) {
    const unknown = { pageHost: "pages.shop.co.uk", backendHosts };
    assert.equal(reachOf(c("shop.co.uk"), unknown), "wide", "a parent domain with no backend host known under it");
    assert.equal(reachOf(c("co.uk"), unknown), "wide", "a public suffix");
    assert.equal(reachOf(c("pages.shop.co.uk"), unknown), "ok");
  }
  assert.equal(reachOf(c(PAGE), { pageHost: PAGE, backendHosts: [`convex.${PAGE}`] }), "wide", "the page host's own Domain takes in a backend host under it");
  assert.equal(reachOf(c("app.example.com"), ctx), "foreign", "a Domain that does not take in the page host is refused by browsers");
  assert.equal(reachOf(c("other.test"), ctx), "foreign");
});

test("the page host being a subdomain of the backend's host: its own host-only cookie is fine, the backend's host as Domain is not", () => {
  const ctx = { pageHost: "pages.example.com", backendHosts: ["example.com"] };
  assert.equal(reachOf({ domain: null }, ctx), "ok", "host-only on a subdomain never reaches the parent");
  assert.equal(reachOf({ domain: "example.com" }, ctx), "wide", "a Domain equal to the backend's host");
});

test("a host-only cookie on a page host that is the backend's host reaches the backend (another port is the same host to a cookie)", () => {
  assert.equal(reachOf({ domain: null }, { pageHost: "example.com", backendHosts: ["example.com"] }), "wide");
  assert.equal(reachOf({ domain: null }, { pageHost: "EXAMPLE.com", backendHosts: ["example.com"] }), "wide", "case");
});

test("the proxy's cookies come back ready for the shim: https only, the host's own, the last of each name", () => {
  const out = over([
    `CAS=${VALUE}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=600`,
    "CAS=newer; Path=/",
    "other=1; Path=/files; SameSite=Strict",
  ]);
  assert.deepEqual(out, {
    cookies: [
      { name: "CAS", value: "newer", path: "/", secure: true, httpOnly: false, sameSite: null, expires: null },
      { name: "other", value: "1", path: "/files", secure: true, httpOnly: false, sameSite: "strict", expires: null },
    ],
  });
  assert.equal(over([`a=1; Secure`]).cookies[0].sameSite, null);
  assert.equal(over([`a=1; SameSite=Lax`]).cookies[0].sameSite, "lax", "Lax is passed on as the proxy wrote it");
});

test("a cookie for the parent domain hands nothing over, wherever it sits among the others", () => {
  assert.deepEqual(over([`CAS=${VALUE}; Domain=example.com; Path=/`]), { problem: "cookie-domain" });
  assert.deepEqual(over([`CAS=${VALUE}; Domain=.EXAMPLE.com`]), { problem: "cookie-domain" });
  assert.deepEqual(over([`ok=1; Path=/`, `CAS=${VALUE}; Domain=example.com`, "ok2=2"]), { problem: "cookie-domain" }, "the good ones are not handed over either");
  assert.deepEqual(handOver([`a=1; Domain=example.com`], { pageHost: "example.com", backendHosts: ["example.com"], now: NOW }), { problem: "cookie-domain" }, "a Domain equal to the backend's host");
});

test("a renewed cookie is held to the same rule", () => {
  assert.deepEqual(over([`CAS=${VALUE}; Domain=pages.example.com; Max-Age=600`]).cookies.length, 1);
  assert.deepEqual(over([`CAS=${VALUE}; Domain=example.com; Max-Age=600`]), { problem: "cookie-domain" });
});

test("a deletion, a foreign Domain and an invalid cookie hand nothing over, and are no problem", () => {
  assert.deepEqual(over(["gone=1; Max-Age=0", "x=1; Domain=other.test", "bad cookie", `gone2=1; Domain=example.com; Max-Age=0`]), { cookies: [] });
  assert.deepEqual(over(["a=1; Path=/", "a=1; Path=/; Max-Age=0"]), { cookies: [] }, "a cookie the same answer deletes again");
  assert.deepEqual(over([]), { cookies: [] });
});

test("no more than a handful of cookies are handed over", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `c${i}=1; Path=/`);
  assert.equal(over(lines).cookies.length, 8);
});

test("the Cookie header of the second request is what a browser would send for that path", () => {
  const cookies = [
    { name: "a", value: "1", path: "/" },
    { name: "b", value: "2", path: "/files" },
    { name: "c", value: "3", path: "/file" },
    { name: "d", value: "4", path: "/cli/a/" },
  ];
  assert.equal(cookieHeaderFor(cookies, "/k3j2h4ab"), "a=1");
  assert.equal(cookieHeaderFor(cookies, "/files/x.png"), "a=1; b=2");
  assert.equal(cookieHeaderFor(cookies, "/files"), "a=1; b=2");
  assert.equal(cookieHeaderFor(cookies, "/filesystem"), "a=1", "a path prefix is not a path match");
  assert.equal(cookieHeaderFor(cookies, "/cli/a/k3j2h4ab"), "a=1; d=4");
  assert.equal(cookieHeaderFor([], "/"), "");
  assert.equal(cookieHeaderOf(cookies), "a=1; b=2; c=3; d=4", "whoever holds them can send them anywhere");
});

test("a response's Set-Cookie lines are read one by one", () => {
  const res = new Response("x", { headers: [["set-cookie", "a=1; Path=/"], ["set-cookie", "b=2"]] });
  assert.deepEqual(setCookiesOf(res), ["a=1; Path=/", "b=2"]);
  assert.deepEqual(setCookiesOf({ headers: new Headers() }), []);
  assert.deepEqual(setCookiesOf({ headers: { get: () => "a=1" } }), ["a=1"]);
  assert.deepEqual(setCookiesOf(null), []);
});
