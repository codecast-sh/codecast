// Extra request headers for a self-hosted server that sits behind an access
// proxy (Cloudflare Access service tokens, Pangolin access tokens), with no
// React Native in it so bun can test it. lib/accessHeadersConfig stores them
// and wires them into the socket, fetch and image loads.
//
// The headers go only to the configured server's exact origin (scheme, host
// and port). They are never sent to the web app's origin or anywhere else, and
// a redirect never carries them: React Native's iOS networking rebuilds the
// headers of every redirected request from cookies alone, and a socket does
// not follow redirects. The proxy is the first gate; Convex auth stays the
// second, which is why the names Convex, cookies and the socket handshake own
// are refused.

export type AccessHeader = { name: string; value: string };

export const MAX_ACCESS_HEADERS = 8;
const MAX_NAME_LENGTH = 128;
const MAX_VALUE_LENGTH = 4096;

// RFC 9110 token characters.
const NAME_SHAPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Visible ASCII, space and tab: no CR, LF, NUL or other control characters.
const VALUE_SHAPE = /^[\t\x20-\x7e]+$/;

const REFUSED = new Set(['authorization', 'cookie', 'host', 'origin', 'connection', 'upgrade', 'content-type', 'content-length', 'transfer-encoding']);

/** Why `name` cannot be an access header, or null when it can. */
export function headerNameError(name: string): string | null {
  const n = (name ?? '').trim();
  if (!n) return 'Enter a header name';
  if (n.length > MAX_NAME_LENGTH || !NAME_SHAPE.test(n)) return `${n.slice(0, 40)} is not a header name`;
  const lower = n.toLowerCase();
  if (REFUSED.has(lower) || lower.startsWith('sec-websocket-')) return `${n} can't be an access header`;
  return null;
}

/** Why `value` cannot be a header value, or null when it can. */
export function headerValueError(name: string, value: string): string | null {
  const v = (value ?? '').trim();
  if (!v) return `Enter a value for ${name.trim()}`;
  if (v.length > MAX_VALUE_LENGTH || !VALUE_SHAPE.test(v)) return `The value of ${name.trim()} has characters a header can't carry`;
  return null;
}

export type AccessHeadersCheck = { ok: true; headers: AccessHeader[] } | { ok: false; error: string };

/** Pairs typed or stored, trimmed and checked. Fully empty rows are dropped. */
export function validateAccessHeaders(input: readonly AccessHeader[]): AccessHeadersCheck {
  const rows = (input ?? []).filter((h) => (h?.name ?? '').trim() || (h?.value ?? '').trim());
  if (rows.length > MAX_ACCESS_HEADERS) return { ok: false, error: `At most ${MAX_ACCESS_HEADERS} headers` };
  const seen = new Set<string>();
  const headers: AccessHeader[] = [];
  for (const row of rows) {
    const error = headerNameError(row.name) ?? headerValueError(row.name, row.value);
    if (error) return { ok: false, error };
    const name = row.name.trim();
    if (seen.has(name.toLowerCase())) return { ok: false, error: `${name} is there twice` };
    seen.add(name.toLowerCase());
    headers.push({ name, value: row.value.trim() });
  }
  return { ok: true, headers };
}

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

const DEFAULT_PORT: Record<string, string> = { https: '443', http: '80' };

/** scheme://host[:port] of an http(s) or ws(s) URL, lowercased, with ws mapped
 *  to http and the default port dropped; null for anything else, including a
 *  URL with credentials in it. Regex, because `new URL` is a Hermes trap. */
export function originOf(url: string): string | null {
  const m = /^(https?|wss?):\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec((url ?? '').trim());
  if (!m || m[2].includes('@')) return null;
  const scheme = m[1].toLowerCase().replace(/^ws/, 'http');
  const hp = /^([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i.exec(m[2]);
  if (!hp) return null;
  const host = hp[1].toLowerCase();
  const port = hp[2] && hp[2] !== DEFAULT_PORT[scheme] ? `:${hp[2]}` : '';
  return `${scheme}://${host}${port}`;
}

/** The headers to send with a request to `url`: the pairs when its origin is
 *  exactly the server's, else none. */
export function accessHeadersFor(url: string, serverUrl: string, headers: readonly AccessHeader[]): Record<string, string> | null {
  if (headers.length === 0) return null;
  const target = originOf(url);
  if (!target || target !== originOf(serverUrl)) return null;
  const out: Record<string, string> = {};
  for (const h of headers) out[h.name] = h.value;
  return out;
}

function requestUrl(input: unknown): string {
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
 *  landed on another origin (a login redirect) where the server was asked. */
export function isProxyDenial(res: { status: number; contentType?: string | null; finalUrl?: string | null }, serverUrl: string): boolean {
  const json = /\bjson\b/i.test(res.contentType ?? '');
  if ((res.status === 401 || res.status === 403 || res.status === 407) && !json) return true;
  const landed = res.finalUrl ? originOf(res.finalUrl) : null;
  return !!landed && landed !== originOf(serverUrl) && /\bhtml\b/i.test(res.contentType ?? '');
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
      denied = isProxyDenial({ status: res.status, contentType, finalUrl: res.url || null }, opts.serverUrl);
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

export const REDACTED = '[redacted]';
const MIN_SECRET_LENGTH = 4;
const MAX_DEPTH = 10;

/**
 * `value` with every header value replaced by [redacted], deep: in strings
 * (anywhere they occur) and under any key named like a header. For Sentry
 * events and breadcrumbs. Returns the input itself when nothing matched.
 */
export function redactAccessHeaders<T>(value: T, headers: readonly AccessHeader[]): T {
  const secrets = headers.map((h) => h.value).filter((v) => v.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  const names = new Set(headers.map((h) => h.name.toLowerCase()));
  if (secrets.length === 0 && names.size === 0) return value;
  const seen = new WeakMap<object, unknown>();
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      let out = v;
      for (const s of secrets) if (out.includes(s)) out = out.split(s).join(REDACTED);
      return out;
    }
    if (!v || typeof v !== 'object' || depth > MAX_DEPTH) return v;
    if (seen.has(v)) return seen.get(v);
    if (Array.isArray(v)) {
      const arr: unknown[] = [];
      seen.set(v, arr);
      let changed = false;
      v.forEach((item, i) => {
        arr[i] = walk(item, depth + 1);
        if (arr[i] !== item) changed = true;
      });
      return changed ? arr : v;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v;
    const obj: Record<string, unknown> = {};
    seen.set(v, obj);
    let changed = false;
    for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
      const next = names.has(k.toLowerCase()) && item != null ? REDACTED : walk(item, depth + 1);
      obj[k] = next;
      if (next !== item) changed = true;
    }
    return changed ? obj : v;
  };
  return walk(value, 0) as T;
}

/** The pairs a form's rows stand for: a typed value, else the saved one, and
 *  the saved one only while the address is still the server it was saved for
 *  (a saved secret never follows an edited address to another server). */
export function headersFromRows(rows: readonly { name: string; value: string; saved?: string }[], keepSaved: boolean): AccessHeader[] {
  return rows.map((r) => ({ name: r.name, value: r.value.trim() ? r.value : keepSaved ? (r.saved ?? '') : '' }));
}

/** The same pairs in the same order. */
export function sameAccessHeaders(a: readonly AccessHeader[], b: readonly AccessHeader[]): boolean {
  return a.length === b.length && a.every((h, i) => h.name === b[i].name && h.value === b[i].value);
}
