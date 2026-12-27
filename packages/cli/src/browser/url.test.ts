/**
 * When does `open` reuse the loaded page instead of navigating?
 *
 * Both failure directions are bad and neither is loud. Too loose and `open`
 * decides it is already there when it is not, so the agent can no longer
 * navigate and every later step acts on the wrong page. Too strict and every
 * call reloads a page that was already loaded, which is the slowness this
 * exists to fix. So the rule gets pinned in both directions.
 */

import { describe, expect, test } from "bun:test";
import { BLOCKED_NAV_SCHEMES } from "./bridge/guardrails.js";
import { sameDocument, typedUrl } from "./url.js";

describe("sameDocument — treated as already loaded", () => {
  test("identical urls", () => {
    expect(sameDocument("https://a.test/x", "https://a.test/x")).toBe(true);
  });

  test("a trailing slash on the root", () => {
    // What `location.href` reports ("https://a.test/") against what an agent
    // types ("https://a.test"). Reloading over this would make the common case
    // — re-opening the site you are on — always cost a full load.
    expect(sameDocument("https://a.test/", "https://a.test")).toBe(true);
  });

  test("a missing scheme, which the CLI fills in", () => {
    expect(sameDocument("https://a.test/", "a.test")).toBe(true);
  });

  test("differing only by fragment", () => {
    // Following #section is a scroll, not a load.
    expect(sameDocument("https://a.test/x", "https://a.test/x#part")).toBe(true);
  });

  test("a trailing slash on any path, not just the root", () => {
    // Servers overwhelmingly serve /docs and /docs/ as the same page, and being
    // wrong costs one skipped navigation rather than a wrong page.
    expect(sameDocument("https://a.test/docs/", "https://a.test/docs")).toBe(true);
  });

  test("host case, which is not significant", () => {
    expect(sameDocument("https://A.TEST/x", "https://a.test/x")).toBe(true);
  });
});

describe("sameDocument — must navigate", () => {
  test("a different path", () => {
    expect(sameDocument("https://a.test/x", "https://a.test/y")).toBe(false);
  });

  test("a different query, which usually selects what is shown", () => {
    expect(sameDocument("https://a.test/s?q=1", "https://a.test/s?q=2")).toBe(false);
  });

  test("gaining a query", () => {
    expect(sameDocument("https://a.test/s", "https://a.test/s?q=1")).toBe(false);
  });

  test("a different host", () => {
    expect(sameDocument("https://a.test/x", "https://b.test/x")).toBe(false);
  });

  test("a different port", () => {
    // localhost:3200 and localhost:3300 are different apps, routinely both open.
    expect(sameDocument("http://localhost:3200/x", "http://localhost:3300/x")).toBe(false);
  });

  test("a different scheme", () => {
    expect(sameDocument("http://a.test/x", "https://a.test/x")).toBe(false);
  });

  test("path case, which servers do treat as significant", () => {
    expect(sameDocument("https://a.test/Foo", "https://a.test/foo")).toBe(false);
  });

  test("anything unparseable, rather than guessing", () => {
    expect(sameDocument("not a url", "not a url")).toBe(false);
    expect(sameDocument("about:blank", "https://a.test")).toBe(false);
  });
});

describe("typedUrl", () => {
  test.each([
    // A host with a port names no scheme: http on this machine, https elsewhere.
    ["localhost:3207", "http://localhost:3207"],
    ["localhost:3207/inbox", "http://localhost:3207/inbox"],
    ["LOCALHOST:3207?a=1", "http://LOCALHOST:3207?a=1"],
    ["127.0.0.1:3207#top", "http://127.0.0.1:3207#top"],
    ["[::1]:3207", "http://[::1]:3207"],
    ["localhost:443", "https://localhost:443"],
    ["local.1.codecast.sh:3207", "https://local.1.codecast.sh:3207"],
    ["myhost:8080/x", "https://myhost:8080/x"],
    // No port.
    ["x.com", "https://x.com"],
    ["localhost/a", "https://localhost/a"],
    ["local.1.codecast.sh/inbox", "https://local.1.codecast.sh/inbox"],
    ["x.com/?next=http://y.com", "https://x.com/?next=http://y.com"],
  ])("%s goes to %s", (typed, url) => expect(typedUrl(typed)).toBe(url));

  test.each(["http://localhost:3207", "https://x.com", "HTTP://x.com", "chrome-extension://abc/p.html", "about:blank", "data:1", "data:text/html,hi", "blob:https://x.com/1", "javascript:1", "mailto:a@b.c", "localhost:x"])(
    "%s stays as typed", (typed) => expect(typedUrl(typed)).toBe(typed));

  test("every blocked scheme reaches the block list as typed, digits after it or tabs inside it", () => {
    for (const scheme of BLOCKED_NAV_SCHEMES) {
      for (const typed of [`${scheme}:1`, `${scheme}://x`, `${scheme.toUpperCase()}:x`, `${scheme[0]}\t${scheme.slice(1)}:///x`]) expect(typedUrl(typed)).toBe(typed);
    }
  });
});
