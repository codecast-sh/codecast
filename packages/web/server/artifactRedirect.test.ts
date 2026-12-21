import { describe, expect, test } from "bun:test";
import { artifactRedirectTarget } from "./artifactRedirect";

const SLUG = "AbC123xyz";
const codecast = { convexUrl: "https://convex.codecast.sh", convexSite: "https://convex.codecast.sh" };
const own = { convexUrl: "https://happy-otter-123.convex.cloud", convexSite: "https://happy-otter-123.convex.site" };

describe("artifactRedirectTarget", () => {
  test("a codecast.sh backend keeps the a.codecast.sh edge, query included", () => {
    expect(artifactRedirectTarget({ ...codecast, slug: SLUG, search: "" })).toBe(`https://a.codecast.sh/${SLUG}`);
    expect(artifactRedirectTarget({ ...codecast, slug: SLUG, search: "?v=3" })).toBe(`https://a.codecast.sh/${SLUG}?v=3`);
  });

  test("another backend sends the viewer to its own /cli/a, never to codecast.sh", () => {
    expect(artifactRedirectTarget({ ...own, slug: SLUG, search: "?v=3" })).toBe(`https://happy-otter-123.convex.site/cli/a/${SLUG}?v=3`);
    expect(artifactRedirectTarget({ convexUrl: "https://convex.selfhost.example", convexSite: "https://convex.selfhost.example/", slug: SLUG, search: "" })).toBe(`https://convex.selfhost.example/cli/a/${SLUG}`);
    for (const convexUrl of ["https://convex.codecast.sh.evil.example", "https://evil.example/convex.codecast.sh", "not a url", ""]) {
      expect(artifactRedirectTarget({ convexUrl, convexSite: "https://site.example", slug: SLUG, search: "" })).toBe(`https://site.example/cli/a/${SLUG}`);
    }
  });

  test("ARTIFACT_EDGE_URL wins on any backend", () => {
    for (const base of [codecast, own]) {
      expect(artifactRedirectTarget({ ...base, edgeUrl: "https://pages.selfhost.example/", slug: SLUG, search: "?v=2" })).toBe(`https://pages.selfhost.example/${SLUG}?v=2`);
    }
  });

  test("an empty ARTIFACT_EDGE_URL counts as unset", () => {
    expect(artifactRedirectTarget({ ...own, edgeUrl: "  ", slug: SLUG, search: "" })).toBe(`https://happy-otter-123.convex.site/cli/a/${SLUG}`);
  });
});
