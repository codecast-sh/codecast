// A Convex deployment serves its functions at `<name>.convex.cloud` and its
// HTTP actions (the ingest door, published pages, /cli/*) at
// `<name>.convex.site`. A leaf module with no imports.
//
// The site is derived only from a hostname that really ends in `.convex.cloud`
// (parsed and anchored), never by replacing ".cloud" in the text:
// `acme.cloudfront.net` and `convex.cloud.acme.io` would otherwise turn into
// `acme.sitefront.net` and `convex.site.acme.io`. Any other address (a custom
// domain, a self-hosted deployment, a proxy that serves both on one origin) is
// already where its HTTP actions are and comes back unchanged.

/** The origin that answers HTTP actions for a Convex URL: `<name>.convex.site` for `<name>.convex.cloud`, else the URL's own origin. Null when it is not an http(s) URL. */
export function convexSiteOf(convexUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(convexUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.convex\.cloud$/.test(host)) return url.origin;
  return `${url.protocol}//${host.slice(0, -".cloud".length)}.site${url.port ? `:${url.port}` : ""}`;
}
