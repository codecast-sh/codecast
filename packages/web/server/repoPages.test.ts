import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { advanceListing, createRepoSitemap, emptyListing, repoPageMeta, repoSitemapXml } from "./repoPages";
import { buildHead, withHead } from "../lib/seoHead";
import { DEFAULT_DESCRIPTION, DEFAULT_TITLE, SITE_URL } from "../lib/seoRoutes";
import { ROUTES } from "../src/routes.manifest";

const SHELL = readFileSync(join(import.meta.dirname, "../index.html"), "utf-8");

function served(href: string): string {
  const url = new URL(href, SITE_URL);
  const meta = repoPageMeta(url.pathname, url.searchParams);
  if (!meta) throw new Error(`no meta for ${href}`);
  return withHead(SHELL, buildHead({ ...meta, path: url.pathname }, SITE_URL), { keepColorTheme: true });
}

describe("repo browser head", () => {
  test("a file page names the file and repository, with a self canonical, and no longer claims to be the homepage", () => {
    const html = served("/r/codecast-sh/codecast/blob/main?path=packages%2Fweb%2Fserver%2Findex.ts&utm_source=x");
    expect(html.match(/<title>/g)?.length).toBe(1);
    expect(html).toContain("<title>packages/web/server/index.ts at main · codecast-sh/codecast | Codecast</title>");
    expect(html).toContain('<link rel="canonical" href="https://codecast.sh/r/codecast-sh/codecast/blob/main?path=packages%2Fweb%2Fserver%2Findex.ts" />');
    expect(html).not.toContain(DEFAULT_TITLE);
    expect(html).not.toContain(DEFAULT_DESCRIPTION);
    expect(html.match(/<meta name="description"/g)?.length).toBe(1);
    expect(html.match(/<meta property="og:url"/g)?.length).toBe(1);
  });

  test("the repository, a folder, a commit and its history each get their own title", () => {
    const title = (href: string) => {
      const url = new URL(href, SITE_URL);
      return repoPageMeta(url.pathname, url.searchParams)?.title;
    };
    expect(title("/r/codecast-sh/codecast")).toBe("codecast-sh/codecast | Codecast");
    expect(title("/r/codecast-sh/codecast/tree/main?path=packages/web")).toBe("packages/web/ at main · codecast-sh/codecast | Codecast");
    expect(title("/r/codecast-sh/codecast/commit/4314bb9ee6924f5ae8c15e9b0ed2be2720ff75ec")).toBe("Commit 4314bb9ee · codecast-sh/codecast | Codecast");
    expect(title("/r/codecast-sh/codecast/commits/main?path=bun.lock&author=ashot")).toBe("Commits to bun.lock on main · codecast-sh/codecast | Codecast");
    expect(title("/r/codecast-sh/codecast/pull/482/files")).toBe("Pull request #482 · codecast-sh/codecast | Codecast");
  });

  test("every /r/ route in the manifest has a title of its own", () => {
    for (const r of ROUTES.filter((r) => r.path.startsWith("r/"))) {
      const path = `/${r.path}`.replace(/:[A-Za-z]+/g, "x1");
      const meta = repoPageMeta(path, new URLSearchParams());
      expect(meta, path).not.toBeNull();
      expect(meta!.title, path).not.toBe(DEFAULT_TITLE);
      expect(meta!.url, path).toBe(`${SITE_URL}${path}`);
    }
  });

  test("paths outside the repo browser are not its pages", () => {
    expect(repoPageMeta("/r", new URLSearchParams())).toBeNull();
    expect(repoPageMeta("/r/only-owner", new URLSearchParams())).toBeNull();
    expect(repoPageMeta("/repo/codecast-sh/codecast", new URLSearchParams())).toBeNull();
  });
});

describe("temporary repo sitemap", () => {
  test("lists the repository root, each folder and each file in the URL form the app links to", () => {
    const xml = repoSitemapXml("codecast-sh/codecast", "main", [
      { path: "packages", type: "tree" },
      { path: "packages/a&b.ts", type: "blob" },
      { path: "vendor/sub", type: "commit" },
    ], ["4314bb9ee6924f5ae8c15e9b0ed2be2720ff75ec"]);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true);
    const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([
      "https://codecast.sh/r/codecast-sh/codecast",
      "https://codecast.sh/r/codecast-sh/codecast/tree/main?path=packages",
      "https://codecast.sh/r/codecast-sh/codecast/blob/main?path=packages%2Fa%26b.ts",
      "https://codecast.sh/r/codecast-sh/codecast/commit/4314bb9ee6924f5ae8c15e9b0ed2be2720ff75ec",
    ]);
  });

  test("stops at the sitemap protocol's 50,000 URLs", () => {
    const tree = Array.from({ length: 60_000 }, (_, i) => ({ path: `f${i}`, type: "blob" }));
    expect(repoSitemapXml("o/r", "main", tree).match(/<url>/g)?.length).toBe(50_000);
    expect(repoSitemapXml("o/r", "main", tree.slice(0, 40_000), tree.map((t) => t.path)).match(/<url>/g)?.length).toBe(50_000);
  });

  /** A GitHub stand-in: the tree, then `pages` commit pages, refusing every call after `budget` (its hourly limit). */
  function github(pages: number, budget: number) {
    let calls = 0;
    const getJson = async (url: string) => {
      if (++calls > budget) throw new Error("GitHub 403");
      if (url.includes("/git/trees/")) return { tree: [{ path: "a.ts", type: "blob" }] };
      const page = Number(new URL(url).searchParams.get("page"));
      const size = page < pages ? 100 : page === pages ? 7 : 0;
      return Array.from({ length: size }, (_, i) => ({ sha: `p${page}c${i}` }));
    };
    return { getJson, reset: () => { calls = 0; } };
  }

  test("gathers the commit list across GitHub's hourly limit, then stops asking", async () => {
    const gh = github(107, 60);
    const hour = 60 * 60 * 1000;
    let listing = await advanceListing(emptyListing(), gh.getJson, 0);
    // The tree and 59 commit pages fit in the first hour's 60 calls.
    expect(listing.tree?.length).toBe(1);
    expect(listing.commits.length).toBe(5900);
    expect(listing.nextPage).toBe(60);
    // Within the hour nothing is asked again.
    expect(await advanceListing(listing, gh.getJson, hour - 1)).toBe(listing);
    gh.reset();
    listing = await advanceListing(listing, gh.getJson, hour);
    expect(listing.commits.length).toBe(10_607);
    expect(listing.nextPage).toBeNull();
    gh.reset();
    // Done: a later read asks for nothing more until the tree is a day old.
    const later = await advanceListing(listing, async () => { throw new Error("asked"); }, 2 * hour);
    expect(later.commits.length).toBe(10_607);
    expect(later.failedAt).toBe(listing.failedAt);
  });

  test("the first answer waits only for the tree; commit pages join later answers as they arrive", async () => {
    const pending: Array<(page: Array<{ sha: string }>) => void> = [];
    const getJson = (url: string) =>
      url.includes("/git/trees/")
        ? Promise.resolve({ tree: [{ path: "a.ts", type: "blob" }] })
        : new Promise((resolve) => pending.push(resolve));
    const sitemap = createRepoSitemap(getJson, () => 0);

    const first = await sitemap();
    expect(first?.match(/<url>/g)?.length).toBe(2);
    expect(first).not.toContain("/commit/");
    // The commit read is under way, and nobody waited for it.
    expect(pending.length).toBe(1);

    pending[0](Array.from({ length: 3 }, (_, i) => ({ sha: `c${i}` })));
    await new Promise((r) => setTimeout(r, 0));
    const later = await sitemap();
    expect(later?.match(/\/commit\//g)?.length).toBe(3);
  });

  test("with no tree to be had, the sitemap answers nothing rather than an empty list", async () => {
    const sitemap = createRepoSitemap(async () => { throw new Error("GitHub 403"); }, () => 0);
    expect(await sitemap()).toBeNull();
  });
});
