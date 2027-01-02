import { pageEmbedUrl, pageServingOrigin } from "@codecast/shared/contracts";
import { pageShareUrl, parsePublishedPageUrl } from "@codecast/shared/entities";
import { CONVEX_URL } from "./convexUrl";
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

// What "open" goes to: the page itself. Every in-app link to a page goes
// through here, so how pages open is decided in one place. Opening does not
// sign the reader in: the page runs on its own origin and cannot see the app's
// sign-in, so a reader is anonymous there until they press Sign in in its
// Discussion panel, which goes through the relay (app/artifacts/auth).
export function pageOpenUrl(slug: string, href = pageShareUrl(slug)): string {
  return href;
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

// The page alone, as text the app reads (a decision card draws it itself):
// from the origin, the one the app's connect-src names, past the page's gates.
export function pagePreviewUrl(slug: string, version: number, keys = ""): string {
  return `${pagesOrigin()}/cli/a/${slug}?preview=1&r=v${version}${keys}`;
}

// The page alone, without the codecast bar, view beacon or comment polling:
// what a card frames, scaled down, when there is no stored capture. `keys` are
// the viewer's way past the page's gates.
export function pagePreviewSrc(slug: string, version: number, keys = ""): string {
  return `${pageFrameSrc(slug)}?preview=1&r=v${version}${keys}`;
}

/** The address the pane frames: the serving page with its own bar, so comments
 *  go where they go on the page itself. `r` changes with the version, which
 *  remounts the frame on a republish. It carries no token of any kind (gate
 *  keys, identity): the pane shows, copies and opens this address, so a gated
 *  page asks for its gate in the pane as it does anywhere else. */
export function canvasPageUrl(slug: string, version: number | undefined): string {
  return `${pageFrameSrc(slug)}${version != null ? `?r=v${version}` : ""}`;
}

/** The page and version a canvasPageUrl names; null for any other address. */
export function canvasPageAt(url: string): { slug: string; version: number } | null {
  const base = pageFrameSrc("");
  const named = url.startsWith(base) ? /^([A-Za-z0-9]{6,32})\?r=v(\d+)$/.exec(url.slice(base.length)) : null;
  return named && { slug: named[1]!, version: Number(named[2]) };
}
