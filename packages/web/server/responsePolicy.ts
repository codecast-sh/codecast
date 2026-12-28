import type { MiddlewareHandler } from "hono";
import { CONVEX_URL } from "./convexUrl";
import { seoFor } from "../lib/seoRoutes";

const CONVEX = new URL(CONVEX_URL);
const CONVEX_HTTP = CONVEX.origin;
const CONVEX_WS = `wss://${CONVEX.host}`;
const LOOPBACK = "http://127.0.0.1:* http://localhost:*";
const LOOPBACK_WS = "ws://127.0.0.1:* ws://localhost:*";
const POSTHOG = "https://us.i.posthog.com https://us-assets.i.posthog.com";
const GOOGLE_ADS = "https://www.googletagmanager.com https://www.google.com https://googleads.g.doubleclick.net https://www.googleadservices.com";
const AVATARS = "https://avatars.githubusercontent.com https://*.googleusercontent.com https://avatars.slack-edge.com https://a.slack-edge.com https://*.gravatar.com";

// The document policy, sent REPORT-ONLY (PARENT-10). It is the draft of the
// policy we would enforce, so the reports it collects say exactly what
// enforcing it would break. Nothing here blocks anything in a browser; moving
// to the enforcing header is a separate decision made from those reports.
// Every source and why it is needed: plans/security-csp-draft.md.
export const DOCUMENT_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'wasm-unsafe-eval' ${POSTHOG} ${GOOGLE_ADS}`,
  `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`,
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  `media-src 'self' blob: ${CONVEX_HTTP} https://media.codecast.sh ${LOOPBACK}`,
  `connect-src 'self' ${CONVEX_HTTP} ${CONVEX_WS} ${POSTHOG} https://*.ingest.us.sentry.io ${LOOPBACK} ${LOOPBACK_WS} wss://api.openai.com https://*.livekit.cloud wss://*.livekit.cloud https://*.livekit.io ${AVATARS} ${GOOGLE_ADS}`,
  `frame-src 'self' https: ${LOOPBACK}`,
  "worker-src 'self' blob:",
  `object-src ${CONVEX_HTTP}`,
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self' https://local.codecast.sh",
].join("; ");

// max-age only: no includeSubDomains (other hosts under codecast.sh are not
// ours to pin) and no preload. One day while the first reports come in; the
// review in plans/security-closure-ledger.json raises it.
export const HSTS = "max-age=86400";

// Pages whose one press grants something must never render inside another
// site: a page that frames one under a decoy can steer the press. These get an
// ENFORCED frame-ancestors 'none' and X-Frame-Options DENY regardless of the
// report-only draft above. The agent consent page (/oauth/authorize) grants an
// outside agent read access as the person (docs/architecture/agent-mcp.md).
export function isUnframeablePath(pathname: string): boolean {
  return pathname === "/oauth/authorize" || pathname.startsWith("/oauth/authorize/");
}

// Sentry's CSP security endpoint for a DSN, or null when the DSN is missing or
// not a Sentry DSN. The key in a DSN is public (it ships in the client bundle).
export function cspReportEndpoint(
  dsn: string | undefined,
  tags: { environment?: string; release?: string },
): string | null {
  if (!dsn) return null;
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  const project = url.pathname.replace(/^\/+|\/+$/g, "");
  if (url.protocol !== "https:" || !url.username || !/^\d+$/.test(project)) return null;
  const endpoint = new URL(`https://${url.host}/api/${project}/security/`);
  endpoint.searchParams.set("sentry_key", url.username);
  if (tags.environment) endpoint.searchParams.set("sentry_environment", tags.environment);
  if (tags.release) endpoint.searchParams.set("sentry_release", tags.release);
  return endpoint.toString();
}

export interface ResponsePolicyOptions {
  sentryDsn?: string;
  environment?: string;
  release?: string;
  // Fraction of HTML documents that carry the report directives. The policy
  // itself is on every document; only the reporting is sampled. One document
  // covers a whole app session, because the SPA never reloads it.
  sampleRate?: number;
  // Hard ceiling on reporting documents per hour for this process, so a burst
  // of traffic cannot turn into a burst of Sentry events.
  maxReportingPerHour?: number;
  random?: () => number;
  now?: () => number;
}

const HOUR_MS = 60 * 60 * 1000;

/** Pages no search engine should list.
 *  - Guest meeting links (/meet/<token>) and a call's public page
 *    (/share/call/<token>). A shared doc or plan is its team's own writing; a
 *    call is mostly other people's speech, guests' included, and a guest never
 *    chose to publish it, so its link travels as a card and never as a search
 *    result carrying their names and words.
 *  - A shared conversation (/share/<token>) and a shared message
 *    (/share/message/<token>). Shared conversations aren't meant for search
 *    engines. Only the bare token matches: docs, plans and the other shared
 *    kinds sit one level down (/share/doc/<token>) and stay listable. The
 *    header leaves link previews alone, and robots.txt must keep allowing
 *    these paths, or a crawler never sees it.
 *  - The public repo browser (/r/<owner>/<repo>/...). Its file blobs and commit
 *    lists are thin near-duplicates under one generic title; Google indexed
 *    tens of thousands of them in Oct 2026 and they dragged the whole site down
 *    in search. robots.txt keeps allowing /r/ so crawlers can see this header. */
export function isUnindexedPath(pathname: string): boolean {
  return /^\/(meet|share\/call|share\/message|r)(\/|$)/.test(pathname)
    || /^\/share\/[^/]{6,}\/?$/.test(pathname);
}

/** Pages a search engine may list: the marketing routes in sitemap.xml
 *  (lib/seoRoutes.ts), shared docs, plans and the like (/share/<kind>/...) and published pages (/a/...),
 *  which are meant to travel as links. Every other page is the signed-in app,
 *  a sign-in screen or a profile: the SPA shell, which says nothing until it
 *  runs and was indexed by the tens of thousands as copies of the homepage. */
export function isListablePage(pathname: string): boolean {
  if (isUnindexedPath(pathname)) return false;
  return seoFor(pathname) !== undefined || /^\/(share|a)\//.test(pathname);
}

/** The X-Robots-Tag a response carries, or null for a page search engines may list.
 *  Only documents are judged: an asset, a script or an API reply has no page to list. */
export function robotsDirective(pathname: string, isHtml: boolean): string | null {
  if (isUnindexedPath(pathname)) return "noindex, nofollow";
  if (isHtml && !isListablePage(pathname)) return "noindex";
  return null;
}

export function createResponsePolicy(options: ResponsePolicyOptions = {}): MiddlewareHandler {
  const { sampleRate = 0.1, maxReportingPerHour = 120, random = Math.random, now = Date.now } = options;
  const endpoint = cspReportEndpoint(options.sentryDsn, options);
  let windowStart = -Infinity;
  let reportedInWindow = 0;

  const shouldReport = () => {
    if (!endpoint || random() >= sampleRate) return false;
    const t = now();
    if (t - windowStart >= HOUR_MS) {
      windowStart = t;
      reportedInWindow = 0;
    }
    if (reportedInWindow >= maxReportingPerHour) return false;
    reportedInWindow++;
    return true;
  };

  return async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("Permissions-Policy", "camera=(self), microphone=(self), display-capture=(self), clipboard-read=(self), clipboard-write=(self)");
    c.header("Strict-Transport-Security", HSTS);
    // A guest link is a door into a live meeting, and a call's public page
    // is its people's words: one pasted somewhere public must not become a
    // search result. A header, not a robots.txt
    // Disallow: unfurl bots honor robots.txt too, and the card is how the
    // link is meant to travel.
    // App pages get noindex for the same reason the repo browser does: each
    // one is the SPA shell under the homepage's title.
    const pathname = new URL(c.req.url).pathname;
    const robots = robotsDirective(pathname, !!c.res.headers.get("Content-Type")?.includes("text/html"));
    if (robots) c.header("X-Robots-Tag", robots);
    if (isUnframeablePath(pathname)) {
      c.header("X-Frame-Options", "DENY");
      c.header("Content-Security-Policy", "frame-ancestors 'none'");
    }
    if (!c.res.headers.get("Content-Type")?.includes("text/html")) return;
    if (shouldReport()) {
      // report-uri for Firefox and Safari; Chrome prefers report-to when the
      // named endpoint exists. Reporting-Endpoints, not Report-To: Cloudflare
      // sets its own Report-To for network error logging.
      c.header("Reporting-Endpoints", `csp="${endpoint}"`);
      c.header("Content-Security-Policy-Report-Only", `${DOCUMENT_POLICY}; report-uri ${endpoint}; report-to csp`);
    } else {
      c.header("Content-Security-Policy-Report-Only", DOCUMENT_POLICY);
    }
  };
}

// Tests and servers without Sentry: headers on, no reports sent.
export const responsePolicy = createResponsePolicy();
