// Image and WebView sources for the server this phone talks to, with no
// native module in it, so any component (and its bun test) can import it.
// lib/accessHeadersConfig hands it the boot server's access headers while
// lib/convex evaluates, before anything renders; until then, and on the
// build's own server, every source is the plain { uri }.

import { type AccessHeader, accessHeadersFor, originOf } from './accessHeaders';

let server: { url: string; headers: readonly AccessHeader[] } = { url: '', headers: [] };

export function setServerSourceHeaders(url: string, headers: readonly AccessHeader[]): void {
  server = { url, headers };
}

/** An image source for `uri`: with the access headers when it is on the
 *  server's exact origin (stored files), plain otherwise. */
export function serverImageSource(uri: string): { uri: string; headers?: Record<string, string> } {
  const headers = accessHeadersFor(uri, server.url, server.headers);
  return headers ? { uri, headers } : { uri };
}

/** A WebView source for `uri`. The headers ride the first load only: the
 *  page's own requests after it go out without them. */
export const serverWebSource = serverImageSource;

/** Whether a WebView loaded from `sourceUrl` may start this navigation. Custom
 *  source headers can survive a cross-origin redirect, so a top-level request
 *  is allowed only on the source's exact origin. */
export function serverWebNavigationAllowed(sourceUrl: string, request: { url: string; isTopFrame?: boolean }): boolean {
  if (request.isTopFrame === false || request.url === 'about:blank') return true;
  const target = originOf(request.url);
  return !!target && target === originOf(sourceUrl);
}
