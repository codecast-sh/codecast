/**
 * A load within the page's own origin, sent the way a person's click on a
 * link sends it: from the page, with a user gesture, so the request carries
 * the page as its Referer and `Sec-Fetch-Site: same-origin`. Page.navigate
 * sends every load as a URL typed into the address bar (no Referer,
 * `Sec-Fetch-Site: none`), and a run of those on one site is how a scraper
 * looks. The bridge host (host.ts) tries this before forwarding a top-frame
 * Page.navigate to the human's Chrome.
 *
 * Answers what Page.navigate would: the new document's loader once it
 * commits, errorText for a load that shows an error page or never commits (a
 * 204, a download, no first byte within FOLLOW_COMMIT_MS), and no loader for
 * a load that stays in the document (a change of hash, or a router that
 * intercepts it through the Navigation API). Null leaves the load to
 * Page.navigate (another origin, a caller naming its own referrer, a page
 * that would not run the script).
 */

import { webHost } from "./guardrails.js";

/** How long a link-style load waits to commit. With the spacing before it
 *  (humanInput NAV_GAP_MS, at most 8 s) the Page.navigate reply stays inside a
 *  CDP client's 30 s default, which is why callers leave that default alone. */
export const FOLLOW_COMMIT_MS = 15_000;

type Cdp = (method: string, params: Record<string, unknown>) => Promise<any>;
type Frame = { id?: string; loaderId?: string; url?: string; urlFragment?: string; unreachableUrl?: string };

export async function followAsLink(cdp: Cdp, params: any): Promise<{ frameId: string; loaderId?: string; errorText?: string } | null> {
  const raw = String(params?.url ?? "");
  if (params?.referrer || params?.transitionType || params?.frameId || !webHost(raw)) return null;
  const frameOf = async () => ((await cdp("Page.getFrameTree", {}).catch(() => null))?.frameTree?.frame ?? null) as Frame | null;
  const before = await frameOf();
  if (!before?.id || !before.url) return null;
  // Chrome reports a frame's URL normalized (a trailing slash, a space as %20), so compare in that form.
  let url: string;
  try {
    const target = new URL(raw);
    if (new URL(before.url).origin !== target.origin) return null;
    url = target.href;
  } catch {
    return null;
  }
  const fullUrl = (f: Frame) => `${f.url ?? ""}${f.urlFragment ?? ""}`;
  const from = fullUrl(before);
  // Reopening the URL the tab is on is a refresh, which Page.navigate does whole; from the page it can stay in
  // the document (a fragment, a router that intercepts it) with nothing here to watch change.
  if (url === from) return null;
  const ran = await cdp("Runtime.evaluate", { expression: `location.assign(${JSON.stringify(url)})`, userGesture: true, returnByValue: true }).catch(() => null);
  if (!ran || ran.exceptionDetails) return null;
  const deadline = Date.now() + FOLLOW_COMMIT_MS;
  while (Date.now() < deadline) {
    const now = await frameOf();
    // The frame reached the target in the same document: a change of hash, or a router that
    // intercepted the load (Navigation API). Page.navigate answers such a load without a loader.
    if (now && fullUrl(now) === url && now.loaderId === before.loaderId) return { frameId: before.id };
    if (now?.loaderId && now.loaderId !== before.loaderId) {
      return now.unreachableUrl ? { frameId: before.id, loaderId: now.loaderId, errorText: "net::ERR_FAILED" } : { frameId: before.id, loaderId: now.loaderId };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { frameId: before.id, errorText: "net::ERR_ABORTED" };
}
