import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AUTH_JWT_STORAGE_KEY } from "../localAuth";
import { linkOpenUrl, pageOpenUrl } from "../publishedPageUrls";

// A published page cannot see the app's sign-in, so "open" sends a signed-in
// person through the comment sign-in relay and everyone else straight to the page.
describe("pageOpenUrl", () => {
  const g = globalThis as any;
  const saved = { window: g.window, localStorage: g.localStorage };
  let store: Record<string, string>;

  beforeEach(() => {
    store = {};
    g.window = { location: { origin: "https://codecast.sh" } };
    g.localStorage = { getItem: (k: string) => (k in store ? store[k] : null) };
  });
  afterEach(() => {
    g.window = saved.window;
    g.localStorage = saved.localStorage;
  });

  test("a guest opens the page itself", () => {
    expect(pageOpenUrl("abc123")).toBe("https://codecast.sh/a/abc123");
  });

  test("a signed-in person opens it through the relay, keeping the link's query and fragment", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    const url = new URL(pageOpenUrl("abc123", "https://a.codecast.sh/abc123?v=3#o=key"));
    expect(url.origin + url.pathname).toBe("https://codecast.sh/pages/auth");
    expect(url.searchParams.get("slug")).toBe("abc123");
    // The manage key stays in a fragment: the relay's query reaches the server's logs.
    expect(url.searchParams.get("back")).toBe("https://a.codecast.sh/abc123?v=3");
    expect(url.hash).toBe("#o=key");
    // A copy of this link must still open the page for a reader who is signed out.
    expect(url.searchParams.get("go")).toBe("1");
  });

  test("a relative link resolves against the app before it rides along", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    expect(new URL(pageOpenUrl("abc123", "/a/abc123")).searchParams.get("back")).toBe("https://codecast.sh/a/abc123");
  });

  test("a notification's page link opens through the relay with its selected comment kept", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    const url = new URL(linkOpenUrl("https://codecast.sh/a/abc123XYZ789?c=comment1"));
    expect(url.pathname).toBe("/pages/auth");
    expect(url.searchParams.get("slug")).toBe("abc123XYZ789");
    expect(url.searchParams.get("back")).toBe("https://codecast.sh/a/abc123XYZ789?c=comment1");
  });

  test("a link that names no page is left as it is", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    expect(linkOpenUrl("https://github.com/o/r/pull/1")).toBe("https://github.com/o/r/pull/1");
    expect(linkOpenUrl("/inbox")).toBe("/inbox");
  });

  test("the desktop app opens it through the relay too: a signed-out system browser falls through to the page (go=1)", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    g.window.__CODECAST_ELECTRON__ = {};
    const url = new URL(pageOpenUrl("abc123"));
    expect(url.origin + url.pathname).toBe("https://codecast.sh/pages/auth");
    expect(url.searchParams.get("go")).toBe("1");
  });
});
