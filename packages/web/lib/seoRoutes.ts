import { GUIDES, guideHref } from "../app/(marketing)/documentation/guides/guides";
import { POSTS } from "../app/(marketing)/blog/posts";
import { CHAPTERS, chapterHref } from "../app/(marketing)/blog/field-manual/chapters";
import { COMPARISONS, compareHref } from "../app/(marketing)/compare/comparisons";
import { FEATURE_DEEP_DIVES, deepDiveForSnippet, featureHref, getFeatureDeepDive } from "../app/(marketing)/features/catalog";

/**
 * seoRoutes — the single source of truth for every publicly indexable route.
 *
 * Four consumers read this list, so a route added here propagates everywhere:
 *   1. scripts/prerender.mjs   — renders each route to static HTML at build time
 *      (dist/prerender/*) and generates dist/sitemap.xml.
 *   2. server/bot-meta.ts      — serves crawlers the prerendered snapshot, and
 *      falls back to these titles for social link unfurls.
 *   3. app/(marketing)/pageMeta.ts (useRouteMeta) — client-side document.title
 *      and meta description for human visitors.
 *   4. lib/__tests__/seoRoutes.test.ts — parity guard against
 *      src/routes.manifest.ts so a new marketing route cannot ship unindexed.
 *
 * Guide and blog entries derive from their registries (guides.ts, posts.ts),
 * so content additions are picked up with no edit here.
 */

export type SeoEntry = {
  /** Absolute path, no trailing slash ("/" for the root). */
  path: string;
  title: string;
  description: string;
  /** The page's own name for its social card, when the title carries a site suffix. */
  heading?: string;
  /** ISO date an article first went live (guides and posts), for datePublished. */
  published?: string;
  /**
   * Social card picture (a PNG or JPEG, relative to packages/web) and accent
   * color (hex, or a Solarized hue name such as "violet").
   */
  card?: { art?: string; color?: string };
};

export const SITE_URL = "https://codecast.sh";

export const DEFAULT_TITLE = "Codecast: all your coding agents in one workspace";
export const DEFAULT_DESCRIPTION =
  "Every session you run with Claude Code, Codex, Cursor, OpenCode and pi, on any machine, in one place: searchable, steerable from your phone, and linked to the code it wrote. Bring your team in when you want, with chat, calls, tasks and docs your agents work in too.";

const STATIC_ENTRIES: SeoEntry[] = [
  {
    path: "/",
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    card: { art: "public/hero/page.jpg", color: "orange" },
  },
  {
    path: "/about",
    title: "About — Codecast",
    description:
      "Why we built Codecast: it began as the record of every coding agent session and grew into the workspace where a team and its agents work together.",
  },
  {
    path: "/features",
    title: "Features — Codecast",
    description:
      "Inbox, chat, calls, tasks, docs, pull requests and decisions on the web, the Mac app and the phone, with your coding agents working in every one. One page per capability: what you see and what your agents do.",
  },
  {
    path: "/documentation",
    title: "Codecast docs: set up and use the app",
    description:
      "Install the cast CLI, sync every agent session to one searchable place, and give your agents shared memory. Setup, commands, and deep guides.",
  },
  {
    path: "/pricing",
    title: "Pricing — Codecast",
    description:
      "Free forever for individuals. Team at $20/seat/month (early access). Enterprise on request. Bring your own agent subscriptions — codecast never resells or marks up model usage.",
  },
  {
    path: "/download",
    title: "Download — Codecast",
    description:
      "Download the Codecast desktop app for macOS. Watch, steer, and search every agent session.",
    card: { art: cardArt("/blog/field-manual/inbox-hero.webp") },
  },
  {
    path: "/blog",
    title: "Blog — Codecast",
    description:
      "Notes on agent memory, attribution, and steering coding agents at team scale.",
  },
  {
    path: "/changelog",
    title: "Changelog — Codecast",
    description:
      "What's new in Codecast: releases across the CLI, web, desktop, and mobile apps.",
  },
  {
    path: "/security",
    title: "Security — Codecast",
    description:
      "How Codecast protects your data: code stays on your machine, sessions sync over TLS, sharing is opt-in, and you can self-host the backend.",
  },
  {
    path: "/support",
    title: "Support — Codecast",
    description: "Get help with Codecast: setup, syncing, teams, and troubleshooting.",
  },
  {
    path: "/privacy",
    title: "Privacy Policy — Codecast",
    description: "The Codecast privacy policy: what we store, what we never look at, and your rights.",
  },
  {
    path: "/terms",
    title: "Terms of Service — Codecast",
    description: "The Codecast terms of service: accounts, acceptable use, your content and its ownership, subscriptions and payments, service availability, and liability.",
  },
];

export const SEO_ROUTES: SeoEntry[] = [
  ...STATIC_ENTRIES,
  {
    path: "/compare",
    title: "Codecast vs the alternatives",
    description:
      "Side by side comparisons of Codecast with other coding agent tools, including T3 Code, Entire, Delta, Conductor, Paradev, Claude Squad, Omnara, Vibe Kanban, ResumeContext, Happy and opcode, and when each is the better choice.",
  },
  ...COMPARISONS.map((c) => ({
    path: compareHref(c.slug),
    title: `${c.title} — which coding agent tool fits?`,
    heading: c.title,
    description: c.dek,
  })),
  ...FEATURE_DEEP_DIVES.map((f) => ({
    path: featureHref(f.slug),
    title: `${f.title} — Codecast`,
    heading: f.title,
    description: f.dek,
    card: featureCard(f.slug),
  })),
  {
    path: "/setup/browser",
    title: "Set up agents in your Chrome — Codecast",
    heading: "Let your agents use your Chrome",
    description: "Add the Codecast extension and pair it with your computer, so every agent session gets its own background tab in the Chrome you already use.",
  },
  {
    path: "/setup/computer",
    title: "Set up agents on your Mac — Codecast",
    heading: "Let your agents use your Mac's apps",
    description: "Grant two macOS permissions to the Codecast helper, so agents can read and act in any app's window behind yours.",
  },
  ...GUIDES.map((g) => ({
    path: guideHref(g.slug),
    title: `${g.title} — Codecast docs`,
    heading: g.title,
    description: g.dek,
    published: g.published,
    card: featureCard((g.feature && deepDiveForSnippet(g.feature)?.slug) || g.slug),
  })),
  ...POSTS.map((p) => ({
    path: `/blog/${p.slug}`,
    title: `${p.title} — Codecast`,
    heading: p.title,
    description: p.dek,
    published: p.date,
    card: { art: cardArt(p.cover.src) },
  })),
  ...CHAPTERS.map((c) => ({
    path: chapterHref(c.slug),
    title: `${c.title} — Codecast field manual`,
    heading: c.title,
    description: c.dek,
    card: { art: cardArt(`/blog/field-manual/${c.cover}`), color: c.color },
  })),
];

/**
 * A public image as card art. The card renderer reads PNG and JPEG only, so a
 * WebP image uses its JPEG copy under scripts/og-art/webp, which
 * `bun scripts/capture-og-art.ts --webp` makes.
 */
function cardArt(publicSrc: string): string {
  return publicSrc.endsWith(".webp") ? `scripts/og-art/webp${publicSrc.replace(/\.webp$/, ".jpg")}` : `public${publicSrc}`;
}

/** The card of the feature deep dive `slug` (its captured hero and color), if there is one. */
function featureCard(slug: string): SeoEntry["card"] {
  const f = getFeatureDeepDive(slug);
  return f && { art: `scripts/og-art/${f.slug}.jpg`, color: f.color };
}

const BY_PATH = new Map(SEO_ROUTES.map((e) => [e.path, e]));

export function seoFor(path: string): SeoEntry | undefined {
  return BY_PATH.get(path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);
}

/** Big headline on a route's social card: its own name, without the site suffix. */
export function cardHeading(entry: SeoEntry): string {
  return entry.heading ?? entry.title.replace(/ — Codecast$/, "");
}

/**
 * Site path of a route's 1200x630 social card. scripts/prerender.mjs renders
 * one per SEO route into dist/og/ and points og:image here.
 */
export function cardImagePath(path: string): string {
  return path === "/" ? "/og/index.png" : `/og${path}.png`;
}

/** Folders whose pages are all registry rows: /blog, /documentation, /compare, /blog/field-manual and the rest. */
const CONTENT_FOLDERS = new Set(
  SEO_ROUTES.map((e) => e.path.slice(0, e.path.lastIndexOf("/"))).filter(Boolean),
);

/**
 * A path inside one of those folders that no live page answers: a mistyped
 * slug, a removed page or a draft. The server sends these with a 404.
 */
export function isMissingMarketingPage(path: string): boolean {
  const clean = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const folder = clean.slice(0, clean.lastIndexOf("/"));
  return CONTENT_FOLDERS.has(folder) && !seoFor(clean);
}
