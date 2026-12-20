// The servers this phone knows, with no React Native in it so bun can test it.
//
// The app binds to ONE server per JS run (lib/convex builds its client from
// the stored selection at boot), and switching restarts the JS on another.
// What makes a switch safe without signing out is that everything a server
// owns is keyed by it: its tokens already live under the Convex client's
// namespace (the server URL, see authStorageKeyFor), and this module gives
// every server a short `ns` that keys the rest (the store's cache file, the
// last verified principal, the access headers).
//
// The build's own server (codecast.sh) is implicit and always listed. An
// install from before this list had at most one custom server and one cache
// file: that custom server keeps ns "" (the legacy keys and the legacy cache
// file) and the build's own server moves to a new ns, so nobody loses their
// warm cache or an unsent message, and nothing asks the person to do anything.

import { normalizeServerUrl, normalizeWebOrigin, resolveConvexUrl, sameServer } from './serverUrl';

export type SavedServer = { url: string; webOrigin: string | null; ns: string };
export type ServerList = {
  /** The ns of the build's own server: "" until a legacy custom server owns that. */
  defaultNs: string;
  servers: SavedServer[];
};

const NS_SHAPE = /^[a-z0-9]{1,48}$/;
const DEFAULT_NS_WHEN_TAKEN = 'default';

/** `<base>` for the legacy ns "", else `<base>.<ns>`: a keychain key a server owns. */
export function scopedKey(base: string, ns: string): string {
  return ns ? `${base}.${ns}` : base;
}

/** A short key for a server address: letters and digits of host and path. */
export function serverKeyOf(url: string): string {
  const check = normalizeServerUrl(url);
  const text = (check.ok ? check.url : url).replace(/^https?:\/\//i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return text.slice(0, 40) || 'server';
}

function freshNs(url: string, taken: ReadonlySet<string>): string {
  const base = serverKeyOf(url);
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const next = `${base}${i}`;
    if (!taken.has(next)) return next;
  }
}

function takenNs(list: ServerList): Set<string> {
  return new Set([list.defaultNs, ...list.servers.map((s) => s.ns)]);
}

/** The stored list, or what a single-server install implies. `legacyUrl` and
 *  `legacyWebOrigin` are the keychain's old single-server entries. A list that
 *  does not parse is treated as absent. */
export function resolveServerList(
  raw: string | null | undefined,
  legacyUrl: string | null | undefined,
  legacyWebOrigin: string | null | undefined,
  fallbackUrl: string,
): ServerList {
  const parsed = parseServerList(raw, fallbackUrl);
  if (parsed) return parsed;
  const { url, custom } = resolveConvexUrl(legacyUrl, fallbackUrl);
  if (!custom) return { defaultNs: '', servers: [] };
  return { defaultNs: DEFAULT_NS_WHEN_TAKEN, servers: [{ url, webOrigin: normalizeWebOrigin(legacyWebOrigin), ns: '' }] };
}

function parseServerList(raw: string | null | undefined, fallbackUrl: string): ServerList | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { v?: unknown; defaultNs?: unknown; servers?: unknown };
    if (value?.v !== 1 || !Array.isArray(value.servers) || typeof value.defaultNs !== 'string') return null;
    if (value.defaultNs !== '' && !NS_SHAPE.test(value.defaultNs)) return null;
    const list: ServerList = { defaultNs: value.defaultNs, servers: [] };
    const taken = new Set<string>([list.defaultNs]);
    for (const item of value.servers as Array<Record<string, unknown>>) {
      const check = typeof item?.url === 'string' ? normalizeServerUrl(item.url) : null;
      if (!check?.ok || sameServer(check.url, fallbackUrl)) continue;
      if (list.servers.some((s) => sameServer(s.url, check.url))) continue;
      const ns = typeof item.ns === 'string' && (item.ns === '' || NS_SHAPE.test(item.ns)) ? item.ns : null;
      if (ns === null || taken.has(ns)) return null;
      taken.add(ns);
      list.servers.push({ url: check.url, webOrigin: normalizeWebOrigin(item.webOrigin), ns });
    }
    return list;
  } catch {
    return null;
  }
}

export function serializeServerList(list: ServerList): string {
  return JSON.stringify({ v: 1, defaultNs: list.defaultNs, servers: list.servers });
}

export function findServer(list: ServerList, url: string): SavedServer | null {
  return list.servers.find((s) => sameServer(s.url, url)) ?? null;
}

/** The ns that keys what `url` owns: the build's own server (null or its
 *  address) uses `defaultNs`, a listed one its own, an unlisted one nothing. */
export function nsOf(list: ServerList, url: string | null, fallbackUrl: string): string | null {
  if (!url || sameServer(url, fallbackUrl)) return list.defaultNs;
  return findServer(list, url)?.ns ?? null;
}

/** The list with `url` in it (a new one gets a fresh ns) and its web origin
 *  updated when one is given. The build's own server is never listed. */
export function withServer(list: ServerList, url: string, webOrigin: string | null, fallbackUrl: string): ServerList {
  const check = normalizeServerUrl(url);
  if (!check.ok || sameServer(check.url, fallbackUrl)) return list;
  const known = findServer(list, check.url);
  if (known) {
    const origin = normalizeWebOrigin(webOrigin) ?? known.webOrigin;
    if (origin === known.webOrigin) return list;
    return { ...list, servers: list.servers.map((s) => (s === known ? { ...s, webOrigin: origin } : s)) };
  }
  const ns = freshNs(check.url, takenNs(list));
  return { ...list, servers: [...list.servers, { url: check.url, webOrigin: normalizeWebOrigin(webOrigin), ns }] };
}

export function withoutServer(list: ServerList, url: string): ServerList {
  return { ...list, servers: list.servers.filter((s) => !sameServer(s.url, url)) };
}

/** The keychain key the Convex auth library stores `key` under for the
 *  deployment at `serverUrl` (`<key>_<namespace without punctuation>`, the
 *  namespace being the URL the client was built with). */
export function authStorageKeyFor(serverUrl: string, key: string): string {
  return `${key}_${serverUrl.replace(/[^a-zA-Z0-9]/g, '')}`;
}
