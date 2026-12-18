// The rules for extra request headers that a self-hosted server's access proxy
// wants (Cloudflare Access service tokens, Pangolin access tokens): which pairs
// are valid, which origin they may go to, and how a value is kept out of
// reports. Pure, so the phone app, the CLI and the daemon share one copy
// (packages/electron/accessHeaders.js keeps a mirror its parity test holds to
// this file, since the desktop shell cannot import TypeScript).
//
// The headers go only to the configured server's exact origin (scheme, host
// and port), never anywhere else. The proxy is the first gate; Convex auth
// stays the second, which is why the names Convex, cookies and the socket
// handshake own are refused.

export type AccessHeader = { name: string; value: string };

export const MAX_ACCESS_HEADERS = 8;
export const MAX_NAME_LENGTH = 128;
export const MAX_VALUE_LENGTH = 4096;

// RFC 9110 token characters.
export const NAME_SHAPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Visible ASCII, space and tab: no CR, LF, NUL or other control characters.
export const VALUE_SHAPE = /^[\t\x20-\x7e]+$/;

export const REFUSED_NAMES = new Set(['authorization', 'cookie', 'host', 'origin', 'connection', 'upgrade', 'content-type', 'content-length', 'transfer-encoding']);

/** Why `name` cannot be an access header, or null when it can. */
export function headerNameError(name: string): string | null {
  const n = (name ?? '').trim();
  if (!n) return 'Enter a header name';
  if (n.length > MAX_NAME_LENGTH || !NAME_SHAPE.test(n)) return `${n.slice(0, 40)} is not a header name`;
  const lower = n.toLowerCase();
  if (REFUSED_NAMES.has(lower) || lower.startsWith('sec-websocket-')) return `${n} can't be an access header`;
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
