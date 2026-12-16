import { pageEmbedUrl, pageServingOrigin } from "@codecast/shared/contracts";
import { pageShareUrl, parsePublishedPageUrl } from "@codecast/shared/entities";
import { CONVEX_URL } from "./convexUrl";
import { hasStoredAuthToken } from "./localAuth";
import { DOCS_SHOTS, DOCS_SHOTS_PAGES_ORIGIN } from "./docsShots/flag";

// The three URLs a published page (`cast publish`) has, in one place so the
// embed, the option pages, the task evidence and the artifact card agree.

// The origin that serves pages: the deployment, or the docs shots mode's
// fixture origin, so the docs images frame fixture pages and never prod.
const pagesOrigin = () => (DOCS_SHOTS ? DOCS_SHOTS_PAGES_ORIGIN : CONVEX_URL);

// The serving host frames the page: it arrives under its own sandbox CSP,
// so an iframe or a stage pane needs no second sanitizer and the share
// page's chrome does not wrap it twice. In production that host is the edge
// cache, so a frame does not wait on the origin.
export function pageFrameSrc(slug: string): string {
  return `${pageServingOrigin(pagesOrigin())}/cli/a/${slug}`;
}

// The address an embed frames a page at (shared contracts pageEmbedUrl).
export function pageEmbedSrc(slug: string, theme: string, keys = "", version?: number): string {
  return pageEmbedUrl(pagesOrigin(), slug, theme, keys, version);
}

// The page's live state (version, comments, its agent), read from the origin:
// it is never cached, and the app's connect-src names only the origin.
export function pageMetaUrl(slug: string): string {
  return `${pagesOrigin()}/cli/a/${slug}?meta=1`;
}

// The public share page: what "copy link" hands out.
export { pageShareUrl } from "@codecast/shared/entities";

// What "open" goes to. A page runs sandboxed on its own origin and cannot see
// this app's sign-in, so a signed-in person opens it through the comment
// sign-in relay (app/artifacts/auth), which lands on the page already knowing
// who they are. The relay keeps `href`'s query, and its fragment (a manage
// key can ride there) travels in the relay's own fragment, never a query a
// server logs. go=1 sends anyone the relay cannot sign in (a reader the link
// was copied to) straight to the page. A guest, and the desktop app (whose
// links open in the system browser, signed in or not), open the page directly.
export function pageOpenUrl(slug: string, href = pageShareUrl(slug)): string {
  if (typeof window === "undefined" || window.__CODECAST_ELECTRON__ || !hasStoredAuthToken()) return href;
  const back = new URL(href, window.location.origin);
  const hash = back.hash;
  back.hash = "";
  return `${window.location.origin}/pages/auth?slug=${encodeURIComponent(slug)}&back=${encodeURIComponent(back.href)}&go=1${hash}`;
}

// What opening any link goes to, for a link that may or may not name a page
// (a notification's deep link): a published page through pageOpenUrl, with
// its query kept (?c= selects a comment), anything else as it is.
export function linkOpenUrl(href: string): string {
  const page = parsePublishedPageUrl(href);
  return page ? pageOpenUrl(page.slug, href) : href;
}

// The capture `cast publish` took, keyed by version so a republish busts
// the browser cache. The endpoint refuses gated pages.
export function pageThumbUrl(slug: string, version: number): string {
  return `${pageFrameSrc(slug)}?thumb=1&r=v${version}`;
}

// The page alone, without the codecast bar, view beacon or comment polling:
// what a card frames, scaled down, when there is no stored capture.
export function pagePreviewSrc(slug: string, version: number): string {
  return `${pageFrameSrc(slug)}?preview=1&r=v${version}`;
}
