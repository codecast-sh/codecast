// Where /a/<slug> sends a viewer. The document itself is never served here: it
// comes from the Convex HTTP origin's /cli/a/<slug>, which on codecast.sh sits
// behind the a.codecast.sh edge cache (infra/artifact-edge). A self-hosted
// server has no such edge, so by default it sends the viewer to its own
// backend's /cli/a/<slug> instead of leaking the slug to codecast.sh's edge,
// which cannot serve a page that only this backend holds. This server's own
// origin cannot answer /a/<slug> (this very route would redirect to itself),
// so the backend's site origin is the safe own-origin default; a setup that
// proxies /cli/* on the web origin (docs/SELF-HOSTING.md) can point
// ARTIFACT_EDGE_URL at that origin's /cli/a instead.
// A leaf module with no imports, so a unit test loads it alone.

const CODECAST_EDGE = "https://a.codecast.sh";
const CODECAST_BACKEND_HOST = "convex.codecast.sh";

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The redirect target for a published page.
 * - `edgeUrl` (ARTIFACT_EDGE_URL) set: that edge, `<edge>/<slug>`.
 * - Otherwise a codecast.sh backend: a.codecast.sh, as always.
 * - Otherwise (any other backend, or one that cannot be read): the backend's
 *   own HTTP origin, `<site>/cli/a/<slug>`.
 * `search` forwards the query so past-version links (?v=N) survive the hop.
 */
export function artifactRedirectTarget(input: { edgeUrl?: string; convexUrl: string; convexSite: string; slug: string; search: string }): string {
  const edge = (input.edgeUrl ?? "").trim().replace(/\/+$/, "");
  if (edge) return `${edge}/${input.slug}${input.search}`;
  if (hostnameOf(input.convexUrl) === CODECAST_BACKEND_HOST) return `${CODECAST_EDGE}/${input.slug}${input.search}`;
  return `${input.convexSite.replace(/\/+$/, "")}/cli/a/${input.slug}${input.search}`;
}
