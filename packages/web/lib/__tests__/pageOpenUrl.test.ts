import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AUTH_JWT_STORAGE_KEY } from "../localAuth";
import { linkOpenUrl, pageOpenUrl } from "../publishedPageUrls";

// "Open" goes straight to the page for everyone. Signing in to comment as a
// codecast profile is the page's own Sign in link, never a hop on the way.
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

  test("a signed-in person opens the page itself, with the link's query and fragment", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    expect(pageOpenUrl("abc123")).toBe("https://codecast.sh/a/abc123");
    expect(pageOpenUrl("abc123", "https://a.codecast.sh/abc123?v=3#o=key")).toBe("https://a.codecast.sh/abc123?v=3#o=key");
  });

  test("the desktop app opens the page itself", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    g.window.__CODECAST_ELECTRON__ = {};
    expect(pageOpenUrl("abc123")).toBe("https://codecast.sh/a/abc123");
  });

  test("a notification's page link opens the page with its selected comment kept", () => {
    store[AUTH_JWT_STORAGE_KEY] = "jwt";
    expect(linkOpenUrl("https://codecast.sh/a/abc123XYZ789?c=comment1")).toBe("https://codecast.sh/a/abc123XYZ789?c=comment1");
  });

  test("a link that names no page is left as it is", () => {
    expect(linkOpenUrl("https://github.com/o/r/pull/1")).toBe("https://github.com/o/r/pull/1");
    expect(linkOpenUrl("/inbox")).toBe("/inbox");
  });
});
