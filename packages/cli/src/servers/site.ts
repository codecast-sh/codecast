// The HTTP-actions address ("site") a server's heartbeat, command results and token calls go to.
//
// A Convex deployment serves its functions at `<name>.convex.cloud` and its HTTP actions at
// `<name>.convex.site`. The address of an extra server is typed by a person, so the site is
// derived only from a hostname that really ends in `.convex.cloud` (parsed, anchored), never by
// replacing the first ".cloud" in the text: `acme.cloudfront.net` and `convex.cloud.acme.io`
// would otherwise send the server's token to `acme.sitefront.net` or `convex.site.acme.io`. Any
// other address (a self-hosted deployment) states its site with `--site-url`, kept in the
// server's entry. A server with neither has no site, and nothing is sent to one.
//
// A stored token goes to a site only when the sign-in recorded that pairing (store.ts
// storedToken: `token_origin` for the address, `token_site` for an explicit site), so editing
// either address in the file afterwards sends the token nowhere until `cast server login`.

import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { isLoopbackOrigin } from "./rules.js";

export type SiteFields = { url: string; site_url?: string };

/** `<name>.convex.site` for `<name>.convex.cloud`, or undefined for any other address. */
export function derivedSiteOf(convexUrl: string): string | undefined {
  const origin = originOf(convexUrl);
  if (!origin) return undefined;
  const parsed = new URL(origin);
  if (parsed.protocol !== "https:" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.convex\.cloud$/.test(parsed.hostname)) return undefined;
  return `https://${parsed.hostname.slice(0, -".cloud".length)}.site${parsed.port ? `:${parsed.port}` : ""}`;
}

/** The origin of a site address a person stored, or undefined when it is not one a token may be sent to (not http(s), or plain http beyond this machine). */
export function explicitSiteOf(siteUrl: string): string | undefined {
  const origin = originOf(siteUrl);
  return origin && (origin.startsWith("https:") || isLoopbackOrigin(origin)) ? origin : undefined;
}

/** A stored server's site: the one stored with it, else the one its address derives, else undefined. */
export function siteOfServer(server: SiteFields): string | undefined {
  return server.site_url !== undefined ? explicitSiteOf(server.site_url) : derivedSiteOf(server.url);
}

export function noSiteMessage(name: string, url: string): string {
  return `server ${name} (${url}) has no site address: only <name>.convex.cloud addresses derive one, and a token is never sent to a guessed address. Store it: cast server rm ${name}, then cast server add ${name} ${url} --site-url <https address of its HTTP actions>`;
}

/** Why the daemon's command executor may not run `name`'s commands: it derives the site by replacing `.cloud`, which must reach the stored site. */
export function executorSiteMismatch(name: string, url: string, site: string): string | undefined {
  const derived = originOf(url.replace(".cloud", ".site"));
  return derived === site ? undefined : `server ${name}'s commands would be answered at ${derived ?? url}, not its site ${site}, so this machine runs none of them (its sessions still sync)`;
}
