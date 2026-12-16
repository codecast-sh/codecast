import type { Hono } from "hono";
import { matchPath } from "react-router";
import { ROUTES } from "../src/routes.manifest";
import { SITE_URL } from "../lib/seoRoutes";
import { buildHead, escapeHtml, withHead } from "../lib/seoHead";
import { repoBlobHref, repoHomeHref, repoTreeHref } from "../lib/repoView";
import { getShellHtml } from "./share";

/**
 * The public repo browser (/r/<owner>/<repo>/...) as search engines see it.
 *
 * Every /r/ page is the SPA shell, which carried the homepage's title and
 * description and no canonical, so each of the tens of thousands of /r/ URLs
 * Google held claimed to be the homepage. The server now names each page in
 * its head (the repository, the file or folder, the commit) with a self
 * canonical, the way scripts/prerender.mjs names the marketing snapshots
 * (lib/seoHead.ts). The pages stay out of the index: responsePolicy.ts sends
 * them X-Robots-Tag noindex, nofollow.
 */

const REPO_PATTERNS = ROUTES.filter((r) => r.path.startsWith("r/")).map((r) => `/${r.path}`);

// The query keys a page's content depends on; any other key (utm_*, a stale
// tab id) is the same page, so the canonical drops it.
const CONTENT_KEYS = ["path", "author"];

export type RepoPageMeta = { title: string; description: string; url: string };

function canonical(pathname: string, search: URLSearchParams): string {
  const kept = new URLSearchParams();
  for (const key of CONTENT_KEYS) {
    const value = search.get(key);
    if (value) kept.set(key, value);
  }
  const query = kept.toString();
  return `${SITE_URL}${pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
}

/** What a repo page is about, in words, or null when `pathname` is no repo page. */
export function repoPageMeta(pathname: string, search: URLSearchParams): RepoPageMeta | null {
  for (const pattern of REPO_PATTERNS) {
    const match = matchPath({ path: pattern, end: true }, pathname);
    if (!match) continue;
    const p = match.params;
    const repo = `${p.owner}/${p.name ?? p.repo}`;
    const ref = p.ref ?? "";
    const path = search.get("path") ?? "";
    const page = pattern.split("/")[4];
    let what: string;
    let description: string;
    switch (page) {
      case undefined:
        what = repo;
        description = `Browse ${repo} on Codecast: its files, commits, pull requests and the agent sessions that wrote them.`;
        break;
      case "blob":
        what = `${path || "File"} at ${ref}`;
        description = `${path || "A file"} in ${repo} at ${ref}, with the commits and agent sessions that changed it.`;
        break;
      case "tree":
        what = path ? `${path}/ at ${ref}` : `Files at ${ref}`;
        description = `The files in ${path ? `${path}/ of ` : ""}${repo} at ${ref}.`;
        break;
      case "commits":
        what = `Commits${path ? ` to ${path}` : ""} on ${ref}`;
        description = `The commit history${path ? ` of ${path}` : ""} in ${repo} on ${ref}.`;
        break;
      case "commit":
        what = `Commit ${(p.sha ?? "").slice(0, 9)}`;
        description = `Commit ${p.sha} in ${repo}: what it changed and the agent session that wrote it.`;
        break;
      case "pull":
        what = `Pull request #${p.number}`;
        description = `Pull request #${p.number} in ${repo}: its diff, reviews and checks.`;
        break;
      case "compare":
        what = `Compare ${p.range}`;
        description = `The changes between ${p.range} in ${repo}.`;
        break;
      default:
        what = page[0].toUpperCase() + page.slice(1);
        description = `The ${page} of ${repo}.`;
    }
    return {
      title: page === undefined ? `${repo} | Codecast` : `${what} · ${repo} | Codecast`,
      description,
      url: canonical(pathname, search),
    };
  }
  return null;
}

// --- Temporary sitemap of repo browser URLs -----------------------------------
// TEMPORARY. Google held ~62K /r/ URLs in Dec 2026, each a thin page posing as
// the homepage. They now carry noindex, but Google only drops a page after it
// recrawls it, and it rarely recrawls pages nobody links to. This sitemap lists
// the codecast repo's root, folder and file URLs so they are recrawled soon.
// Remove it (this block, its route and the second Sitemap line in
// public/robots.txt) once Search Console's indexed page count falls near the
// size of sitemap.xml (about 115 pages). Tracked on ct-112608.

const SITEMAP_REPO = "codecast-sh/codecast";
const SITEMAP_REF = "main";
const SITEMAP_MAX_URLS = 50_000;
const SITEMAP_TTL_MS = 24 * 60 * 60 * 1000;

export type RepoTreeEntry = { path: string; type: string };

/** The sitemap document for a repository's tree: its root, every folder and every file. */
export function repoSitemapXml(repository: string, ref: string, tree: RepoTreeEntry[]): string {
  const hrefs = [repoHomeHref(repository, "standalone")];
  for (const entry of tree) {
    if (entry.type === "tree") hrefs.push(repoTreeHref(repository, ref, entry.path, "standalone"));
    else if (entry.type === "blob") hrefs.push(repoBlobHref(repository, ref, entry.path, "standalone"));
  }
  const urls = hrefs
    .slice(0, SITEMAP_MAX_URLS)
    .map((href) => `  <url><loc>${escapeHtml(`${SITE_URL}${href}`)}</loc></url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** The repository's file list from GitHub's public tree API; Railway builds have no .git to ask. */
async function fetchRepoTree(repository: string, ref: string): Promise<RepoTreeEntry[]> {
  const res = await fetch(`https://api.github.com/repos/${repository}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "codecast-web" },
  });
  if (!res.ok) throw new Error(`GitHub tree ${res.status}`);
  const body = (await res.json()) as { tree?: RepoTreeEntry[] };
  if (!Array.isArray(body.tree)) throw new Error("GitHub tree has no entries");
  return body.tree;
}

let sitemap: { at: number; xml: Promise<string> } | null = null;

function repoSitemap(): Promise<string> {
  if (!sitemap || Date.now() - sitemap.at > SITEMAP_TTL_MS) {
    const xml = fetchRepoTree(SITEMAP_REPO, SITEMAP_REF).then((tree) => repoSitemapXml(SITEMAP_REPO, SITEMAP_REF, tree));
    // A failed fetch is not kept: the next request asks GitHub again.
    xml.catch(() => {
      if (sitemap?.xml === xml) sitemap = null;
    });
    sitemap = { at: Date.now(), xml };
  }
  return sitemap.xml;
}

// --- Routes -------------------------------------------------------------------

export function registerRepoPages(app: Hono) {
  app.get("/sitemap-r.xml", async (c) => {
    try {
      const xml = await repoSitemap();
      c.header("Cache-Control", "public, max-age=3600");
      return c.body(xml, 200, { "Content-Type": "application/xml; charset=utf-8" });
    } catch (err) {
      console.error("[sitemap-r] could not list the repository", err instanceof Error ? err.message : err);
      c.header("Retry-After", "3600");
      return c.text("Repository listing unavailable", 503);
    }
  });

  app.get("/r/*", async (c, next) => {
    const url = new URL(c.req.url);
    const meta = repoPageMeta(url.pathname, url.searchParams);
    const shell = meta && (await getShellHtml());
    if (!meta || !shell) return next();
    c.header("Cache-Control", "no-cache");
    // The app's own theme stays: a repo page is drawn in the app's colors, not the marketing ones.
    return c.html(withHead(shell, buildHead({ ...meta, path: url.pathname }, SITE_URL), { keepColorTheme: true }));
  });
}
