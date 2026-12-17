import { describe, expect, test } from "bun:test";
import { shellRoute, shellStatus } from "./routeStatus";
import { ROUTES } from "../src/routes.manifest";
import { SEO_ROUTES } from "../lib/seoRoutes";

const noProfile = async () => false;

/** A concrete address for a manifest pattern: each ":param" and splat filled in. */
function concrete(pattern: string): string {
  return `/${pattern}`.replace(/:[A-Za-z]+/g, "x1").replace(/\*$/, "a/b");
}

describe("shell status", () => {
  test("every indexable page answers 200, with or without a trailing slash", async () => {
    for (const { path } of SEO_ROUTES) {
      expect(await shellStatus(path, noProfile), path).toBe(200);
      if (path !== "/") expect(await shellStatus(`${path}/`, noProfile), `${path}/`).toBe(200);
    }
  });

  test("every app route answers 200 for signed-in visitors, whatever the profile lookup says", async () => {
    for (const r of ROUTES.filter((r) => r.layout !== "marketing" && r.path !== ":username")) {
      const path = concrete(r.path);
      expect(shellRoute(path), path).toBe("page");
      expect(await shellStatus(path, noProfile), path).toBe(200);
    }
  });

  test("share, meet, auth, repo browser and settings sections stay pages", async () => {
    for (const path of [
      "/share/abc123",
      "/share/doc/abc123",
      "/share/call/abc123",
      "/meet/k3y",
      "/auth/cli",
      "/r/codecast-sh/codecast",
      "/r/codecast-sh/codecast/blob/feat%2Fx?path=src/a.ts",
      "/r/codecast-sh/codecast/pull/12/files",
      "/settings/provider-keys",
      "/evals/runs/abc",
      "/conversation/jx7abc/diff",
    ]) {
      expect(await shellStatus(path.split("?")[0], noProfile), path).toBe(200);
    }
  });

  test("an address no page answers is a 404, not a soft 404 on the home page", async () => {
    for (const path of ["/zz-nothing-here/deeper", "/inbox/zz/extra", "/blog/zz-missing", "/documentation/zz-missing/"]) {
      expect(await shellStatus(path, async () => true), path).toBe(404);
    }
  });

  test("a single segment is a public profile only when the handle has one", async () => {
    expect(shellRoute("/zz-nothing-here")).toBe("profile");
    expect(await shellStatus("/zz-nothing-here", noProfile)).toBe(404);
    const asked: string[] = [];
    expect(await shellStatus("/Ashot/", async (u) => (asked.push(u), true))).toBe(200);
    expect(asked).toEqual(["Ashot"]);
    // A lookup that failed keeps the page: a backend hiccup never 404s a real profile.
    expect(await shellStatus("/zz-nothing-here", async () => null)).toBe(200);
  });

  test("a segment that can never be a handle is a 404 without asking the backend", async () => {
    const asked: string[] = [];
    const lookup = async (u: string) => (asked.push(u), true);
    for (const path of ["/wp-login.php", "/.env", "/favicon.ico", "/robots.txt", "/sitemap.xml", "/ab", "/a_b", "/-x-", "/me"]) {
      expect(await shellStatus(path, lookup), path).toBe(404);
    }
    expect(asked).toEqual([]);
  });
});
