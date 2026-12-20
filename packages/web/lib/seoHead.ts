import type { SeoEntry } from "./seoRoutes";
import { SITE_LINKS } from "./siteLinks";

/**
 * The <head> tags a page goes out with when the server, not the SPA, names it.
 * scripts/prerender.mjs writes them into every marketing snapshot (through the
 * SSR entry), and server/repoPages.ts into each public repo browser page, so
 * both strip the shell's homepage tags the same way and replace them with the
 * same set.
 */

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The site's identity for search engines: its name, logo and the profiles that
 * are ours. Other things are called CodeCast (a podcast, a learning tool, an
 * anime term), and these are what tell Google which one codecast.sh is.
 */
function organization(siteUrl: string): Record<string, unknown> {
  return {
    "@type": "Organization",
    "@id": `${siteUrl}/#organization`,
    name: "Codecast",
    url: siteUrl,
    logo: `${siteUrl}/logo-final.png`,
    sameAs: [SITE_LINKS.githubOrg, SITE_LINKS.githubRepo, SITE_LINKS.x, SITE_LINKS.appStore, SITE_LINKS.chromeExtension],
  };
}

/**
 * JSON-LD for the crawler snapshots: the site, its organization and the app on
 * the homepage, Article on blog posts and guides. Kept to fields we can fill
 * truthfully from the SEO manifest — no invented ratings or review counts.
 */
function jsonLd(entry: SeoEntry, siteUrl: string): string | null {
  const url = entry.path === "/" ? siteUrl : `${siteUrl}${entry.path}`;
  let data: Record<string, unknown>;
  if (entry.path === "/") {
    data = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebSite",
          "@id": `${siteUrl}/#website`,
          name: "Codecast",
          alternateName: ["codecast.sh"],
          url: siteUrl,
          publisher: { "@id": `${siteUrl}/#organization` },
        },
        organization(siteUrl),
        {
          "@type": "SoftwareApplication",
          name: "Codecast",
          applicationCategory: "DeveloperApplication",
          operatingSystem: "macOS, Linux, Windows, iOS, Web",
          description: entry.description,
          url: siteUrl,
          offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
          publisher: { "@id": `${siteUrl}/#organization` },
        },
      ],
    };
  } else if (entry.path.startsWith("/blog/") || entry.path.startsWith("/documentation/") || entry.path.startsWith("/compare/")) {
    data = {
      "@context": "https://schema.org",
      "@type": entry.path.startsWith("/documentation/") ? "TechArticle" : "Article",
      headline: entry.title,
      description: entry.description,
      url,
      ...(entry.published ? { datePublished: entry.published } : {}),
      publisher: { "@type": "Organization", "@id": `${siteUrl}/#organization`, name: "Codecast", url: siteUrl },
    };
  } else {
    return null;
  }
  return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
}

export type HeadCard = { path: string; width: number; height: number; alt: string };

/**
 * Title, description, canonical, og and twitter tags for one page. `url` is
 * the canonical when it is not the bare path (a repo page keeps its ?path=).
 */
export function buildHead(entry: SeoEntry & { url?: string }, siteUrl: string, card?: HeadCard | null): string {
  const url = entry.url ?? (entry.path === "/" ? siteUrl : `${siteUrl}${entry.path}`);
  const ld = jsonLd(entry, siteUrl);
  const image = card ? `${siteUrl}${card.path}` : `${siteUrl}/logo-final.png`;
  return [
    `<title>${escapeHtml(entry.title)}</title>`,
    `<meta name="description" content="${escapeHtml(entry.description)}" />`,
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    `<meta property="og:title" content="${escapeHtml(entry.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(entry.description)}" />`,
    `<meta property="og:site_name" content="codecast" />`,
    `<meta property="og:type" content="${entry.path.startsWith("/blog/") ? "article" : "website"}" />`,
    `<meta property="og:url" content="${escapeHtml(url)}" />`,
    ...(entry.published ? [`<meta property="article:published_time" content="${escapeHtml(entry.published)}" />`] : []),
    `<meta property="og:image" content="${escapeHtml(image)}" />`,
    ...(card
      ? [
          `<meta property="og:image:width" content="${card.width}" />`,
          `<meta property="og:image:height" content="${card.height}" />`,
          `<meta property="og:image:alt" content="${escapeHtml(card.alt)}" />`,
        ]
      : []),
    `<meta name="twitter:card" content="${card ? "summary_large_image" : "summary"}" />`,
    `<meta name="twitter:title" content="${escapeHtml(entry.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(entry.description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(image)}" />`,
    ...(ld ? [ld] : []),
  ].join("\n    ");
}

/** Strip the shell's own title/description/og/twitter tags so the injected set is the only one,
 *  and the default color theme (plugins/colorThemeBoot.ts): a marketing page is light Classic,
 *  so a first visit must not paint the app's theme before MarketingLayout's lock. */
export function stripShellMeta(shell: string, { keepColorTheme = false } = {}): string {
  const stripped = shell
    .replace(/<title>[\s\S]*?<\/title>\s*/, "")
    .replace(/<meta name="description"[^>]*\/>\s*/g, "")
    .replace(/<meta property="og:[^"]*"[^>]*\/>\s*/g, "")
    .replace(/<meta name="twitter:[^"]*"[^>]*\/>\s*/g, "");
  return keepColorTheme ? stripped : stripped.replace(/<script>window\.__ccDefaultColorTheme=[^<]*<\/script>\s*/, "");
}

/** The shell with `head` in place of its homepage tags. */
export function withHead(shell: string, head: string, opts?: { keepColorTheme?: boolean }): string {
  return stripShellMeta(shell, opts).replace("<head>", `<head>\n    ${head}`);
}
