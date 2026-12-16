import type { Hono } from "hono";
import { matchPath } from "react-router";
import { ROUTES } from "../src/routes.manifest";
import { SITE_URL } from "../lib/seoRoutes";
import { buildHead, escapeHtml, withHead } from "../lib/seoHead";
import { commitPageHref, repoBlobHref, repoHomeHref, repoTreeHref } from "../lib/repoView";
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
// the codecast repo's root, folder, file and commit URLs so they are recrawled
// soon. Remove it (this block, its route and the second Sitemap line in
// public/robots.txt) once Search Console's indexed page count falls near the
// size of sitemap.xml (about 115 pages). Tracked on ct-112608.

const SITEMAP_REPO = "codecast-sh/codecast";
const SITEMAP_REF = "main";
const SITEMAP_MAX_URLS = 50_000;
const TREE_TTL_MS = 24 * 60 * 60 * 1000;
// Unauthenticated, GitHub answers 60 API calls an hour per address, and the
// commit list alone is over 100 pages, so it is gathered a run of pages at a
// time and the sitemap lists what has been gathered so far.
const RETRY_MS = 60 * 60 * 1000;
const COMMITS_PER_PAGE = 100;

export type RepoTreeEntry = { path: string; type: string };

/** The sitemap document: the repository's root, every folder, every file and every commit, up to 50,000 URLs. */
export function repoSitemapXml(repository: string, ref: string, tree: RepoTreeEntry[], commits: string[] = []): string {
  const hrefs = [repoHomeHref(repository, "standalone")];
  for (const entry of tree) {
    if (entry.type === "tree") hrefs.push(repoTreeHref(repository, ref, entry.path, "standalone"));
    else if (entry.type === "blob") hrefs.push(repoBlobHref(repository, ref, entry.path, "standalone"));
  }
  for (const sha of commits) hrefs.push(commitPageHref(repository, sha, "standalone"));
  const urls = hrefs
    .slice(0, SITEMAP_MAX_URLS)
    .map((href) => `  <url><loc>${escapeHtml(`${SITE_URL}${href}`)}</loc></url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** What has been read of the repository so far. `nextPage` is the next commit page to read, null once all are read. */
export type RepoListing = {
  tree: RepoTreeEntry[] | null;
  treeAt: number;
  commits: string[];
  nextPage: number | null;
  /** When a read last failed (a rate limit, GitHub down): nothing is asked again for RETRY_MS. */
  failedAt: number;
};

export const emptyListing = (): RepoListing => ({ tree: null, treeAt: 0, commits: [], nextPage: 1, failedAt: -Infinity });

type GetJson = (url: string) => Promise<unknown>;

const GITHUB_REPO_API = `https://api.github.com/repos/${SITEMAP_REPO}`;

/** Pause reading after a failure (a rate limit, GitHub down); nothing is asked again for RETRY_MS. */
function noteFailure(listing: RepoListing, now: number, err: unknown): void {
  console.error("[sitemap-r] stopped reading the repository", err instanceof Error ? err.message : err);
  listing.failedAt = now;
}

/** Read the tree into `listing` when it is missing or a day old. Never throws. */
export async function readTree(listing: RepoListing, getJson: GetJson, now: number): Promise<void> {
  if (now - listing.failedAt < RETRY_MS) return;
  if (listing.tree && now - listing.treeAt <= TREE_TTL_MS) return;
  try {
    const body = (await getJson(`${GITHUB_REPO_API}/git/trees/${encodeURIComponent(SITEMAP_REF)}?recursive=1`)) as { tree?: RepoTreeEntry[] };
    if (!Array.isArray(body.tree)) throw new Error("GitHub tree has no entries");
    listing.tree = body.tree;
    listing.treeAt = now;
  } catch (err) {
    noteFailure(listing, now, err);
  }
}

/**
 * Read commit pages into `listing`, each as it arrives, until the list ends,
 * the sitemap is full, or a read fails. Never throws.
 */
export async function readCommits(listing: RepoListing, getJson: GetJson, now: number): Promise<void> {
  if (now - listing.failedAt < RETRY_MS || !listing.tree) return;
  const seen = new Set(listing.commits);
  try {
    while (listing.nextPage !== null && 1 + listing.tree.length + listing.commits.length < SITEMAP_MAX_URLS) {
      const page = (await getJson(
        `${GITHUB_REPO_API}/commits?sha=${encodeURIComponent(SITEMAP_REF)}&per_page=${COMMITS_PER_PAGE}&page=${listing.nextPage}`,
      )) as Array<{ sha?: string }>;
      if (!Array.isArray(page)) throw new Error("GitHub commit page is no list");
      for (const { sha } of page) {
        if (sha && !seen.has(sha)) {
          seen.add(sha);
          listing.commits.push(sha);
        }
      }
      listing.nextPage = page.length < COMMITS_PER_PAGE ? null : listing.nextPage + 1;
    }
  } catch (err) {
    noteFailure(listing, now, err);
  }
}

/** The tree, then as many commit pages as GitHub allows, in one go. */
export async function advanceListing(listing: RepoListing, getJson: GetJson, now: number): Promise<RepoListing> {
  await readTree(listing, getJson, now);
  await readCommits(listing, getJson, now);
  return listing;
}

async function githubJson(url: string): Promise<unknown> {
  const token = process.env.GITHUB_TOKEN;
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "codecast-web",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}`);
  return res.json();
}

/**
 * The sitemap from what has been read so far. Only a request that finds no
 * tree yet waits, and only for the tree: commit pages are read behind it and
 * join the sitemap as they arrive, so a crawler is never kept waiting on them.
 */
export function createRepoSitemap(getJson: GetJson, clock: () => number = Date.now): () => Promise<string | null> {
  const listing = emptyListing();
  let treeRead: Promise<void> | null = null;
  let commitsRead: Promise<void> | null = null;
  return async () => {
    if (!treeRead) treeRead = readTree(listing, getJson, clock()).finally(() => { treeRead = null; });
    if (!listing.tree) await treeRead;
    if (!listing.tree) return null;
    if (!commitsRead) commitsRead = readCommits(listing, getJson, clock()).finally(() => { commitsRead = null; });
    return repoSitemapXml(SITEMAP_REPO, SITEMAP_REF, listing.tree, listing.commits);
  };
}

const repoSitemap = createRepoSitemap(githubJson);

// --- Routes -------------------------------------------------------------------

export function registerRepoPages(app: Hono) {
  app.get("/sitemap-r.xml", async (c) => {
    const xml = await repoSitemap();
    if (!xml) {
      c.header("Retry-After", "3600");
      return c.text("Repository listing unavailable", 503);
    }
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(xml, 200, { "Content-Type": "application/xml; charset=utf-8" });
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
