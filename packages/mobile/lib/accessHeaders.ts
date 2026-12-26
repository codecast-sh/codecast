// Extra request headers for a self-hosted server that sits behind an access
// proxy (Cloudflare Access service tokens, Pangolin access tokens), with no
// React Native in it so bun can test it. lib/accessHeadersConfig stores them
// and wires them into the socket, fetch and image loads.
//
// The headers go only to the configured server's exact origin (scheme, host
// and port). They are never sent to the web app's origin or anywhere else.
// A redirect carries a request's headers on by itself: React Native's iOS
// networking merges the cookies for the new URL into the next request and keeps
// the rest. The native module takes the named headers off a request that leaves
// the server's origin (lib/redirectGuard), so that needs an app build with it
// and an older build sends them on. A socket does not follow redirects. The
// proxy is the first gate; Convex auth stays the second, which is why the names
// Convex, cookies and the socket handshake own are refused.

import {
  type AccessHeader,
  accessHeadersFor,
  originOf,
  validateAccessHeaders,
} from '@codecast/shared/contracts/accessHeaders';

// The rules themselves (validation, the exact-origin test, redaction) live in
// the shared contract, which the CLI and the daemon use too.
export {
  type AccessHeader,
  type AccessHeadersCheck,
  MAX_ACCESS_HEADERS,
  REDACTED,
  accessHeadersFor,
  headerNameError,
  headerValueError,
  originOf,
  redactAccessHeaders,
  validateAccessHeaders,
} from '@codecast/shared/contracts/accessHeaders';

/** The stored form: the server they belong to and the pairs. */
export function serializeAccessHeaders(serverUrl: string, headers: readonly AccessHeader[]): string {
  return JSON.stringify({ url: serverUrl, headers: headers.map(({ name, value }) => ({ name, value })) });
}

/** The pairs stored for `serverUrl`, or [] when the stored value is for
 *  another server, unreadable, or holds anything that fails validation. */
export function parseStoredAccessHeaders(raw: string | null | undefined, serverUrl: string, sameServer: (a: string, b: string) => boolean): AccessHeader[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { url?: unknown; headers?: unknown };
    if (typeof parsed?.url !== 'string' || !sameServer(parsed.url, serverUrl) || !Array.isArray(parsed.headers)) return [];
    const rows = parsed.headers.map((h) => ({ name: String(h?.name ?? ''), value: String(h?.value ?? '') }));
    const check = validateAccessHeaders(rows);
    return check.ok ? check.headers : [];
  } catch {
    return [];
  }
}

export function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    const anyInput = input as { url?: unknown; href?: unknown };
    if (typeof anyInput.href === 'string') return anyInput.href;
    if (typeof anyInput.url === 'string') return anyInput.url;
  }
  return '';
}

function headerRecord(init: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  if (typeof (init as Headers).forEach === 'function' && !Array.isArray(init)) {
    (init as Headers).forEach((value, name) => { out[name] = value; });
  } else if (Array.isArray(init)) {
    for (const [name, value] of init as [string, string][]) out[name] = value;
  } else {
    Object.assign(out, init as Record<string, string>);
  }
  return out;
}

/** A proxy turned the request away: a 401, 403 or 407 that is not Convex's
 *  own JSON answer (Access and Pangolin answer with HTML), or a page that
 *  landed on another origin (a login redirect) where the server was asked. A
 *  fetch that does not follow such a redirect (the check of lib/clientCert)
 *  hands back the redirect itself, whose `location` says the same. */
export function isProxyDenial(res: { status: number; contentType?: string | null; finalUrl?: string | null; location?: string | null }, serverUrl: string): boolean {
  if (res.status >= 300 && res.status < 400 && res.location) return leavesOrigin(res.location, serverUrl);
  const json = /\bjson\b/i.test(res.contentType ?? '');
  if ((res.status === 401 || res.status === 403 || res.status === 407) && !json) return true;
  const landed = res.finalUrl ? originOf(res.finalUrl) : null;
  return !!landed && landed !== originOf(serverUrl) && /\bhtml\b/i.test(res.contentType ?? '');
}

/** Whether a redirect from `serverUrl` to `location` (maybe relative) goes to another origin. */
function leavesOrigin(location: string, serverUrl: string): boolean {
  try {
    return originOf(new URL(location, serverUrl).toString()) !== originOf(serverUrl);
  } catch {
    return false;
  }
}

/** A socket handshake the proxy refused. iOS reports the status in the error
 *  ("Received bad response code from server: 403."). */
export function isProxySocketError(message: unknown): boolean {
  return typeof message === 'string' && /\b(401|403|407)\b/.test(message);
}

type FetchLike = (input: any, init?: any) => Promise<Response>;

/**
 * `baseFetch` that adds the access headers to requests for the server's exact
 * origin (never replacing a header the caller set) and reports a proxy denial
 * from that origin to `onDenied`. A recognized denial throws TypeError so the
 * caller treats it as a transient failure. Every other request passes through.
 */
export function withAccessHeaders<F extends FetchLike>(
  baseFetch: F,
  opts: { serverUrl: string; headers: readonly AccessHeader[]; onDenied?: (status: number) => void },
): F {
  const serverOrigin = originOf(opts.serverUrl);
  const wrapped = async (input: any, init?: any) => {
    const url = requestUrl(input);
    if (!serverOrigin || originOf(url) !== serverOrigin) return baseFetch(input, init);
    const extra = accessHeadersFor(url, opts.serverUrl, opts.headers);
    let nextInit = init;
    if (extra) {
      // A Request's own headers are kept: passing init.headers replaces them.
      const own = headerRecord(init?.headers ?? (typeof input === 'object' ? (input as { headers?: unknown }).headers : undefined));
      const present = new Set(Object.keys(own).map((k) => k.toLowerCase()));
      const merged = { ...own };
      for (const [name, value] of Object.entries(extra)) if (!present.has(name.toLowerCase())) merged[name] = value;
      nextInit = { ...(init ?? {}), headers: merged };
    }
    const res = await baseFetch(input, nextInit);
    let denied = false;
    try {
      const contentType = res.headers?.get?.('content-type') ?? null;
      denied = isProxyDenial({ status: res.status, contentType, finalUrl: res.url || null, location: res.headers?.get?.('location') ?? null }, opts.serverUrl);
    } catch {}
    if (denied) {
      try { opts.onDenied?.(res.status); } catch {}
      // A login page is not a Convex response. In particular, the auth refresh
      // parser must see a transient network failure, not HTML it treats as a
      // permanent token refusal.
      throw new TypeError(`Access proxy refused the server request (${res.status})`);
    }
    return res;
  };
  return wrapped as F;
}

type SocketCtor = new (url: string | URL, protocols?: string | string[], options?: { headers?: Record<string, string> }) => WebSocket;

/**
 * `Native` that opens sockets to the server's exact origin with the access
 * headers (React Native's WebSocket takes them as a third argument) and
 * reports a refused handshake to `onDenied`. Other sockets open as before.
 */
export function headerWebSocket(
  Native: typeof WebSocket,
  opts: { serverUrl: string; headers: readonly AccessHeader[]; onDenied?: () => void },
): typeof WebSocket {
  const Base = Native as unknown as SocketCtor;
  class AccessHeaderSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      const headers = accessHeadersFor(String(url), opts.serverUrl, opts.headers);
      super(url, protocols, headers ? { headers } : undefined);
      if (opts.onDenied && originOf(String(url)) === originOf(opts.serverUrl)) {
        this.addEventListener('error', (event) => {
          if (isProxySocketError((event as unknown as { message?: unknown }).message)) opts.onDenied?.();
        });
      }
    }
  }
  return AccessHeaderSocket as unknown as typeof WebSocket;
}

/** The pairs a form's rows stand for: a typed value, else the saved one, and
 *  the saved one only while the address is still the server it was saved for
 *  (a saved secret never follows an edited address to another server). */
export function headersFromRows(rows: readonly { name: string; value: string; saved?: string }[], keepSaved: boolean): AccessHeader[] {
  return rows.map((r) => ({ name: r.name, value: r.value.trim() ? r.value : keepSaved ? (r.saved ?? '') : '' }));
}

/** What adding a server sends: the pairs typed, else the ones already saved for
 *  that address. An add shows no saved rows (an edit does), so nothing typed
 *  means "keep what the list holds", not "none". */
export function headersForAdd(typed: readonly AccessHeader[], saved: readonly AccessHeader[]): AccessHeader[] {
  return typed.length > 0 ? [...typed] : [...saved];
}

/** The same pairs in the same order. */
export function sameAccessHeaders(a: readonly AccessHeader[], b: readonly AccessHeader[]): boolean {
  return a.length === b.length && a.every((h, i) => h.name === b[i].name && h.value === b[i].value);
}
