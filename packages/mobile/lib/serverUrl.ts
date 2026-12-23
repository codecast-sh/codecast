// Which server the app talks to, with no React Native in it so bun can test it.
//
// Unset means the build's own server (codecast.sh). A person can point the app
// at a self-hosted Convex deployment from the sign-in screen or a
// codecast://server?url=... link; lib/serverConfig stores the choice and
// lib/convex builds its client from it at boot. URLs are parsed by regex,
// because `new URL` is a Hermes trap.

/** The web app of the default server. */
export const DEFAULT_WEB_ORIGIN = 'https://codecast.sh';

/** The lowest server API level (systemConfig.getServerInfo) this app is built
 *  against. A server below it gets a "needs an update" notice, not a block. */
export const APP_MIN_SERVER_API_LEVEL = 1;

/** The public query a server answers with its API level and web origin. */
export const SERVER_INFO_FUNCTION = 'systemConfig:getServerInfo';

/** `serverStamp` is the identity the server puts on its pushes and calls
 *  (convex lib/expoPushMessage serverStamp): its own idea of its host, which
 *  can differ from the address typed here. Null from a server that predates it. */
export type ServerInfo = { apiLevel: number; webOrigin: string | null; serverStamp: string | null };

export type ServerUrlCheck = { ok: true; url: string; host: string } | { ok: false; error: string };

const URL_SHAPE = /^https:\/\/([a-z0-9.-]+(?::\d{1,5})?)(\/[^?#]*)?$/i;
const HOST_SHAPE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i;

/** A typed server address as the URL the client connects to: https only, no
 *  credentials, query or fragment, lowercase host, no trailing slash. A bare
 *  host gets https:// in front. */
export function normalizeServerUrl(input: string): ServerUrlCheck {
  const trimmed = (input ?? '').trim();
  if (!trimmed) return { ok: false, error: 'Enter the server address' };
  if (trimmed.length > 2048) return { ok: false, error: 'That address is too long' };
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (/^http:/i.test(withScheme)) return { ok: false, error: 'The server must use https://' };
  if (!/^https:\/\//i.test(withScheme)) return { ok: false, error: 'The address must start with https://' };
  const match = URL_SHAPE.exec(withScheme);
  if (!match || !HOST_SHAPE.test(match[1])) return { ok: false, error: 'That is not a server address' };
  const host = match[1].toLowerCase();
  if (/\.convex\.site$/.test(host.replace(/:\d+$/, ''))) {
    return { ok: false, error: 'Use the .convex.cloud address, not .convex.site' };
  }
  const path = (match[2] ?? '').replace(/\/+$/, '');
  return { ok: true, url: `https://${host}${path}`, host };
}

/** The host:port of a URL, for showing a person which server they are on. */
export function hostOf(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
  return m ? m[1].toLowerCase() : url;
}

/** Two addresses that name the same server. */
export function sameServer(a: string, b: string): boolean {
  const left = normalizeServerUrl(a);
  const right = normalizeServerUrl(b);
  if (left.ok && right.ok) return left.url === right.url;
  return a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase();
}

/** The URL the client connects to: the stored server when it is a valid one
 *  other than the build's own, else the build's own server, exactly as before. */
export function resolveConvexUrl(stored: string | null | undefined, fallback: string): { url: string; custom: boolean } {
  if (!stored) return { url: fallback, custom: false };
  const check = normalizeServerUrl(stored);
  if (!check.ok || sameServer(check.url, fallback)) return { url: fallback, custom: false };
  return { url: check.url, custom: true };
}

/** A web origin a server reported (or the cache kept): http(s) with a host,
 *  trailing slashes stripped. Anything else is null. */
export function normalizeWebOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\/+$/, '');
  const m = /^(https?):\/\/([^/?#\s@]+)(\/[^?#\s]*)?$/i.exec(trimmed);
  if (!m || !HOST_SHAPE.test(m[2])) return null;
  return `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3] ?? ''}`;
}

/** The web app links are built on: codecast.sh on the default server, the
 *  server's own on a custom one, null when a custom server never said. */
export function resolveWebOrigin(custom: boolean, cached: string | null | undefined): string | null {
  if (!custom) return DEFAULT_WEB_ORIGIN;
  return normalizeWebOrigin(cached);
}

/** An absolute link to `path` on the web app, or null without one. */
export function webUrl(origin: string | null, path: string): string | null {
  if (!origin) return null;
  return `${origin}${path.startsWith('/') ? path : `/${path}`}`;
}

/** The path of a URL on the server's own web app (so the phone routes it like
 *  a codecast.sh link), or null for any other URL. */
export function pathOnWebOrigin(url: string, origin: string | null): string | null {
  if (!origin || origin === DEFAULT_WEB_ORIGIN) return null;
  const lower = url.toLowerCase();
  if (!lower.startsWith(origin)) return null;
  const rest = url.slice(origin.length);
  if (rest === '') return '/';
  return /^[/?#]/.test(rest) ? (rest.startsWith('/') ? rest : `/${rest}`) : null;
}

/** The server address a codecast://server?url=... link carries (also its
 *  path form, /server?url=...), unvalidated; null for any other link. */
export function parseServerLink(link: string): string | null {
  const m = /^(?:codecast:\/\/|\/)(?:--\/)?server\/?\?([^#]*)/i.exec((link ?? '').trim());
  if (!m) return null;
  for (const pair of m[1].split('&')) {
    const eq = pair.indexOf('=');
    if (eq < 0 || pair.slice(0, eq) !== 'url') continue;
    try {
      const value = decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' ')).trim();
      return value || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** A getServerInfo answer, or null when it is not one. */
export function parseServerInfo(value: unknown): ServerInfo | null {
  if (!value || typeof value !== 'object') return null;
  const { apiLevel, webOrigin, serverStamp } = value as Record<string, unknown>;
  if (typeof apiLevel !== 'number' || !Number.isInteger(apiLevel) || apiLevel < 0) return null;
  const stamp = typeof serverStamp === 'string' ? serverStamp.trim().toLowerCase() : '';
  return { apiLevel, webOrigin: normalizeWebOrigin(webOrigin), serverStamp: /^[a-z0-9.:[\]-]{1,260}$/.test(stamp) ? stamp : null };
}

/** ok: the server serves what this app needs. outdated: it says it is older.
 *  unknown: it predates the server info query, or answered something else. */
export type ServerCompat = 'ok' | 'outdated' | 'unknown';

export function serverCompat(info: ServerInfo | null): ServerCompat {
  if (!info) return 'unknown';
  return info.apiLevel >= APP_MIN_SERVER_API_LEVEL ? 'ok' : 'outdated';
}

/** A Convex deployment that lacks the query still answers, naming the missing
 *  function: that proves the address is a Convex server, just an older one. */
export function isMissingFunctionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /Could not find public function/i.test(message);
}

/** A request an access proxy turned away (lib/accessHeaders isProxyDenial):
 *  the server may be fine, the phone's access headers are not. */
export function accessProxyError(status: number): Error {
  return Object.assign(new Error(`access proxy refused the request (${status})`), { accessProxyDenied: true });
}

export function isAccessProxyError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { accessProxyDenied?: unknown }).accessProxyDenied === true;
}

/** Why a server turned the phone's certificate away (lib/clientCert): it wanted
 *  one and none was sent, or it refused the one sent. */
export type CertRefusalKind = 'required' | 'rejected';

/** The refusal an error carries, set by lib/clientCert certRefusedError. */
export function clientCertRefusalOf(err: unknown): CertRefusalKind | null {
  const kind = err && typeof err === 'object' ? (err as { clientCertRefused?: unknown }).clientCertRefused : undefined;
  return kind === 'required' || kind === 'rejected' ? kind : null;
}

/** What the server form says when a check was turned away for want of a
 *  certificate: it names the server and points to the row that fixes it. */
export function clientCertProbeError(host: string, kind: CertRefusalKind): string {
  return kind === 'required' ? `${host} needs a certificate. Use Add certificate` : `${host} refused the certificate. Use Replace`;
}

export type ServerProbe =
  | { ok: true; url: string; host: string; info: ServerInfo | null; compat: ServerCompat }
  | { ok: false; error: string };

/** Checks that `input` names a reachable Convex deployment by asking it the
 *  server info query. `ask` runs the query against a URL (the caller's Convex
 *  HTTP client), so this stays testable. */
export async function probeServer(input: string, ask: (url: string) => Promise<unknown>): Promise<ServerProbe> {
  const check = normalizeServerUrl(input);
  if (!check.ok) return check;
  try {
    const info = parseServerInfo(await ask(check.url));
    return { ok: true, url: check.url, host: check.host, info, compat: serverCompat(info) };
  } catch (err) {
    if (isMissingFunctionError(err)) return { ok: true, url: check.url, host: check.host, info: null, compat: 'unknown' };
    if (isAccessProxyError(err)) return { ok: false, error: `The access proxy at ${check.host} refused the app. Check the access headers.` };
    const refusal = clientCertRefusalOf(err);
    if (refusal) return { ok: false, error: clientCertProbeError(check.host, refusal) };
    // The stored certificate cannot be read until the phone is unlocked: not a server problem.
    if (err && typeof err === 'object' && (err as { clientCertLocked?: unknown }).clientCertLocked) return { ok: false, error: String((err as { message?: unknown }).message) };
    return { ok: false, error: `Couldn't reach a codecast server at ${check.host}` };
  }
}
