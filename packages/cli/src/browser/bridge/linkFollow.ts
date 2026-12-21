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
 * a load the page's router kept in the document. Null leaves the load to
 * Page.navigate (another origin, a caller naming its own referrer, a page
 * that would not run the script or cancelled the load), and so does one that
 * sends no request to dress up: the URL the tab is on, or a fragment of it.
 */

import { webHost } from "./guardrails.js";

/** How long a link-style load waits to commit. With the spacing before it
 *  (humanInput NAV_GAP_MS, at most 8 s) the Page.navigate reply stays inside a
 *  CDP client's 30 s default, which is why callers leave that default alone. */
export const FOLLOW_COMMIT_MS = 15_000;

/**
 * Follows a URL from the page and says what became of the load. A router that
 * keeps it in the document has committed it, or holds a transition open, by the
 * time location.assign returns, so the answer is read there and then. Reading
 * the URL afterwards cannot tell: a router may rewrite it to anything, and a
 * page may change its own URL while a real load is still on its way. Only an
 * entry that reaches the target is a commit: a page's beforeunload handler runs
 * inside the call too, and vue-router saves its scroll state to the old entry
 * there, with the real load still to come.
 */
export const followExpression = (url: string) => `(() => {
  const nav = window.navigation, target = ${JSON.stringify(url)};
  let committed = false, event = null;
  const onCommit = () => { if (nav.currentEntry?.url === target) committed = true; };
  const onNavigate = (e) => { event = e; };
  nav?.addEventListener("currententrychange", onCommit);
  nav?.addEventListener("navigate", onNavigate);
  try { location.assign(target); } finally {
    nav?.removeEventListener("currententrychange", onCommit);
    nav?.removeEventListener("navigate", onNavigate);
  }
  return committed || nav?.transition ? "stayed" : event?.defaultPrevented ? "cancelled" : "loading";
})()`;

type Cdp = (method: string, params: Record<string, unknown>) => Promise<any>;
type Frame = { id?: string; loaderId?: string; url?: string; unreachableUrl?: string };

export async function followAsLink(cdp: Cdp, params: any): Promise<{ frameId: string; loaderId?: string; errorText?: string } | null> {
  const raw = String(params?.url ?? "");
  if (params?.referrer || params?.transitionType || params?.frameId || !webHost(raw)) return null;
  const frameOf = async () => ((await cdp("Page.getFrameTree", {}).catch(() => null))?.frameTree?.frame ?? null) as Frame | null;
  const before = await frameOf();
  if (!before?.id || !before.url) return null;
  let url: string;
  try {
    const target = new URL(raw);
    const from = new URL(before.url);
    if (from.origin !== target.origin) return null;
    url = target.href;
    // The same page, or a fragment of it (the frame's url never carries one).
    if (url.split("#")[0] === from.href.split("#")[0]) return null;
  } catch {
    return null;
  }
  const ran = await cdp("Runtime.evaluate", { expression: followExpression(url), userGesture: true, returnByValue: true }).catch(() => null);
  if (!ran || ran.exceptionDetails || ran.result?.value === "cancelled") return null;
  if (ran.result?.value === "stayed") return { frameId: before.id };
  const deadline = Date.now() + FOLLOW_COMMIT_MS;
  while (Date.now() < deadline) {
    const now = await frameOf();
    if (now?.loaderId && now.loaderId !== before.loaderId) {
      return now.unreachableUrl ? { frameId: before.id, loaderId: now.loaderId, errorText: "net::ERR_FAILED" } : { frameId: before.id, loaderId: now.loaderId };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { frameId: before.id, errorText: "net::ERR_ABORTED" };
}
