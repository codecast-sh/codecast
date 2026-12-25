import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SEO_ROUTES, seoFor, SITE_URL, cardHeading, cardImagePath, isMissingMarketingPage } from "../seoRoutes";
import { ROUTES } from "../../src/routes.manifest";

/**
 * Parity guard: every marketing route must be represented in the SEO manifest,
 * or it ships invisible to crawlers (no prerendered snapshot, no sitemap entry,
 * no title). Dynamic routes (":param") pass when at least one concrete SEO
 * entry instantiates them — guide/blog entries derive from their content
 * registries, so an empty expansion means the derivation broke.
 */
describe("seoRoutes", () => {
  const marketingPaths = ROUTES.filter((r) => r.layout === "marketing").map((r) => `/${r.path}`);

  test("covers every marketing route in routes.manifest", () => {
    for (const path of marketingPaths) {
      if (path.includes(":")) {
        const prefix = path.slice(0, path.indexOf(":"));
        const concrete = SEO_ROUTES.filter((e) => e.path.startsWith(prefix) && e.path !== prefix.replace(/\/$/, ""));
        expect(concrete.length, `no SEO entries instantiate dynamic route ${path}`).toBeGreaterThan(0);
      } else {
        expect(seoFor(path === "/" ? "/" : path), `marketing route ${path} missing from SEO_ROUTES`).toBeDefined();
      }
    }
  });

  test("every SEO entry maps to a real marketing route", () => {
    const staticPaths = new Set(marketingPaths.filter((p) => !p.includes(":")));
    const dynamicPrefixes = marketingPaths
      .filter((p) => p.includes(":"))
      .map((p) => p.slice(0, p.indexOf(":")));
    for (const entry of SEO_ROUTES) {
      const ok =
        staticPaths.has(entry.path) ||
        (entry.path === "/" && staticPaths.has("/")) ||
        dynamicPrefixes.some((prefix) => entry.path.startsWith(prefix));
      expect(ok, `SEO entry ${entry.path} matches no marketing route — it would prerender a 404`).toBe(true);
    }
  });

  test("titles are unique and descriptions non-empty", () => {
    const titles = new Set<string>();
    for (const entry of SEO_ROUTES) {
      expect(titles.has(entry.title), `duplicate title: ${entry.title}`).toBe(false);
      titles.add(entry.title);
      expect(entry.description.length).toBeGreaterThan(20);
      expect(entry.path.startsWith("/")).toBe(true);
      expect(entry.path === "/" || !entry.path.endsWith("/")).toBe(true);
    }
  });

  test("seoFor normalizes trailing slashes", () => {
    expect(seoFor("/about/")).toBe(seoFor("/about"));
    expect(seoFor("/")).toBeDefined();
  });

  test("every route gets its own social card with a suffix-free heading", () => {
    const images = new Set<string>();
    for (const entry of SEO_ROUTES) {
      const image = cardImagePath(entry.path);
      expect(image).toMatch(/^\/og\/.+\.png$/);
      expect(images.has(image), `two routes share card ${image}`).toBe(false);
      images.add(image);
      expect(cardHeading(entry)).not.toMatch(/—\s*Codecast|which coding agent tool fits/);
    }
  });

  test("a slug no page answers in a content folder is missing; live pages and app routes are not", () => {
    for (const entry of SEO_ROUTES) expect(isMissingMarketingPage(entry.path), entry.path).toBe(false);
    expect(isMissingMarketingPage("/blog/no-such-post")).toBe(true);
    expect(isMissingMarketingPage("/documentation/no-such-guide/")).toBe(true);
    expect(isMissingMarketingPage("/blog/field-manual/no-such-chapter")).toBe(true);
    for (const r of ROUTES.filter((r) => r.layout !== "marketing" && !r.path.includes(":"))) {
      expect(isMissingMarketingPage(`/${r.path}`), r.path).toBe(false);
    }
  });

  // The card renderer draws a plain text card when the picture is missing, so
  // nothing else says a WebP cover went out without its JPEG copy.
  test("every social card's picture is in the tree (WebP covers: bun scripts/capture-og-art.ts --webp)", () => {
    const missing = SEO_ROUTES.flatMap((e) => (e.card?.art && !existsSync(join(import.meta.dir, "../..", e.card.art)) ? [`${e.path}: ${e.card.art}`] : []));
    expect(missing).toEqual([]);
  });

  test("site url has no trailing slash", () => {
    expect(SITE_URL.endsWith("/")).toBe(false);
  });
});
