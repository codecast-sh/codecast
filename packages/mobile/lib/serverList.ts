// The servers this phone knows, with no React Native in it so bun can test it.
//
// The app binds to ONE server per JS run (lib/convex builds its client from
// the stored selection at boot), and switching restarts the JS on another.
// What makes a switch safe without signing out is that everything a server
// owns is keyed by it: its tokens live under the auth library's storage
// namespace (authNamespaceOf), and this module gives every server a short
// `ns` that keys the rest (the store's cache file, the last verified
// principal, the access headers).
//
// The library's own default namespace is the server URL with every
// non-alphanumeric character removed, which two different servers can share
// (https://convex-codecast.sh and https://convex.codecast.sh both become
// httpsconvexcodecastsh). So a server added through this list never uses it:
// it gets a namespace built from its ns. Only the two entries that existed
// before the list keep the URL one, so no existing sign-in is lost.
//
// The build's own server (codecast.sh) is implicit and always listed. An
// install from before this list had at most one custom server and one cache
// file: that custom server keeps ns "" (the legacy keys and the legacy cache
// file) and the build's own server moves to a new ns, so nobody loses their
// warm cache or an unsent message, and nothing asks the person to do anything.

import { hostOf, normalizeServerUrl, normalizeWebOrigin, resolveConvexUrl, sameServer } from './serverUrl';

export type SavedServer = {
  url: string;
  webOrigin: string | null;
  ns: string;
  /** The identity the server stamps on its pushes and calls (its own idea of
   *  its host, which need not be the address typed here). Unset until it said. */
  stamp?: string;
  /** A stamp it reported that another entry already went by (stampRefusal).
   *  Two servers then answer to it, so a push under it is nobody's here. */
  refusedStamp?: string;
};
export type ServerList = {
  /** The ns of the build's own server: "" until a legacy custom server owns that. */
  defaultNs: string;
  /** The build's own server's stamp, once it said. */
  defaultStamp?: string;
  /** A stamp the build's own server reported that an added server held first. */
  defaultRefusedStamp?: string;
  servers: SavedServer[];
};

const NS_SHAPE = /^[a-z0-9]{1,48}$/;
const DEFAULT_NS_WHEN_TAKEN = 'default';
// What the keys of a list nobody can read are built from (resolveServerList).
const UNREADABLE_DEFAULT_NS = 'unreadabledefault';
const UNREADABLE_PREFIX = 'unreadable';
/** The cache ns of a server the list refused: it holds no cache of anyone's.
 *  An underscore is a character NS_SHAPE rejects and serverKeyOf never emits, so
 *  no listed server (https://unlisted included) can have it. */
export const UNLISTED_CACHE_NS = '_unlisted';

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
 *  is stored but does not parse (a repeated ns, a version from a newer build) is
 *  NOT absent: it may say that a legacy server owns the ns "" and its cache, so
 *  no server takes "" while it stands. The active server and the build's own
 *  each get a key of their own, the same on every launch, and the stored list is
 *  never rewritten here (lib/serverConfig), so the build that wrote it reads it again. */
export function resolveServerList(
  raw: string | null | undefined,
  legacyUrl: string | null | undefined,
  legacyWebOrigin: string | null | undefined,
  fallbackUrl: string,
): ServerList {
  const parsed = parseServerList(raw, fallbackUrl);
  if (parsed) return parsed;
  const { url, custom } = resolveConvexUrl(legacyUrl, fallbackUrl);
  if (raw) {
    const servers = custom ? [{ url, webOrigin: normalizeWebOrigin(legacyWebOrigin), ns: `${UNREADABLE_PREFIX}${serverKeyOf(url)}` }] : [];
    return { defaultNs: UNREADABLE_DEFAULT_NS, servers };
  }
  if (!custom) return { defaultNs: '', servers: [] };
  return { defaultNs: DEFAULT_NS_WHEN_TAKEN, servers: [{ url, webOrigin: normalizeWebOrigin(legacyWebOrigin), ns: '' }] };
}

/** Whether `raw` is a list this module wrote: false while a single-server
 *  install's old keys are all there is (resolveServerList then derives the list). */
export function isStoredServerList(raw: string | null | undefined, fallbackUrl: string): boolean {
  return parseServerList(raw, fallbackUrl) !== null;
}

function parseServerList(raw: string | null | undefined, fallbackUrl: string): ServerList | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { v?: unknown; defaultNs?: unknown; servers?: unknown };
    if (value?.v !== 1 || !Array.isArray(value.servers) || typeof value.defaultNs !== 'string') return null;
    if (value.defaultNs !== '' && !NS_SHAPE.test(value.defaultNs)) return null;
    const list: ServerList = { defaultNs: value.defaultNs, servers: [] };
    const defaultStamp = cleanStamp((value as { defaultStamp?: unknown }).defaultStamp);
    if (defaultStamp) list.defaultStamp = defaultStamp;
    const defaultRefused = cleanStamp((value as { defaultRefusedStamp?: unknown }).defaultRefusedStamp);
    if (defaultRefused) list.defaultRefusedStamp = defaultRefused;
    const taken = new Set<string>([list.defaultNs]);
    for (const item of value.servers as Array<Record<string, unknown>>) {
      const check = typeof item?.url === 'string' ? normalizeServerUrl(item.url) : null;
      if (!check?.ok || sameServer(check.url, fallbackUrl)) continue;
      if (list.servers.some((s) => sameServer(s.url, check.url))) continue;
      const ns = typeof item.ns === 'string' && (item.ns === '' || NS_SHAPE.test(item.ns)) ? item.ns : null;
      if (ns === null || taken.has(ns)) return null;
      taken.add(ns);
      const stamp = cleanStamp(item.stamp);
      const refusedStamp = cleanStamp(item.refusedStamp);
      list.servers.push({ url: check.url, webOrigin: normalizeWebOrigin(item.webOrigin), ns, ...(stamp ? { stamp } : {}), ...(refusedStamp ? { refusedStamp } : {}) });
    }
    return list;
  } catch {
    return null;
  }
}

export function serializeServerList(list: ServerList): string {
  const { defaultNs, defaultStamp, defaultRefusedStamp, servers } = list;
  return JSON.stringify({ v: 1, defaultNs, ...(defaultStamp ? { defaultStamp } : {}), ...(defaultRefusedStamp ? { defaultRefusedStamp } : {}), servers });
}

/** A server stamp as the list keeps it: a lowercase host[:port], or null. */
export function cleanStamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return /^[a-z0-9.:\[\]-]{1,260}$/.test(text) ? text : null;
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
 *  and stamp updated when given. The build's own server is never listed, and a
 *  server whose URL-derived auth namespace is one an entry still using those
 *  keys already holds is never added (serverAddRefusal says why). */
export function withServer(list: ServerList, url: string, webOrigin: string | null, fallbackUrl: string, stamp: string | null = null): ServerList {
  const check = normalizeServerUrl(url);
  if (!check.ok || sameServer(check.url, fallbackUrl)) return list;
  const known = findServer(list, check.url);
  if (known) {
    const origin = normalizeWebOrigin(webOrigin) ?? known.webOrigin;
    const next = stampedEntry(known, list, check.url, stamp, fallbackUrl);
    if (origin === known.webOrigin && next === known) return list;
    return { ...list, servers: list.servers.map((s) => (s === known ? { ...next, webOrigin: origin } : s)) };
  }
  if (serverAddRefusal(list, check.url, fallbackUrl)) return list;
  const entry: SavedServer = { url: check.url, webOrigin: normalizeWebOrigin(webOrigin), ns: freshNs(check.url, takenNs(list)) };
  return { ...list, servers: [...list.servers, stampedEntry(entry, list, check.url, stamp, fallbackUrl)] };
}

/** The list with the stamp `url` reported (null url: the build's own server). */
export function withStamp(list: ServerList, url: string | null, stamp: string | null, fallbackUrl: string): ServerList {
  if (!url || sameServer(url, fallbackUrl)) {
    const next = cleanStamp(stamp);
    if (!next) return list;
    if (stampRefusal(list, null, next, fallbackUrl)) return list.defaultRefusedStamp === next ? list : { ...list, defaultRefusedStamp: next };
    if (list.defaultStamp === next && !list.defaultRefusedStamp) return list;
    const { defaultRefusedStamp: _dropped, ...rest } = list;
    return { ...rest, defaultStamp: next };
  }
  const known = findServer(list, url);
  if (!known) return list;
  const next = stampedEntry(known, list, url, stamp, fallbackUrl);
  return next === known ? list : { ...list, servers: list.servers.map((s) => (s === known ? next : s)) };
}

/** `entry` with the stamp it reported: kept when no other entry goes by it,
 *  else kept aside as refused, so a push under it is ambiguous rather than the
 *  other entry's (lib/pushServer). A clash with the build's own server is not
 *  kept aside: no added server shares codecast.sh's identity for real, and one
 *  that claims it must not make codecast.sh's pushes unroutable. */
function stampedEntry(entry: SavedServer, list: ServerList, url: string, stamp: string | null, fallbackUrl: string): SavedServer {
  const next = cleanStamp(stamp);
  if (!next) return entry;
  if (stampRefusal(list, url, next, fallbackUrl)) {
    if (next === hostOf(fallbackUrl) || next === list.defaultStamp || entry.refusedStamp === next) return entry;
    return { ...entry, refusedStamp: next };
  }
  if (entry.stamp === next && !entry.refusedStamp) return entry;
  const { refusedStamp: _dropped, ...rest } = entry;
  return { ...rest, stamp: next };
}

/** Why the stamp `url` reported (null url: the build's own server) is not
 *  kept, or null when it is: another entry already goes by it. A stamp is what
 *  routes a push's ids, so two servers must never share one, and a server must
 *  never take the one codecast.sh (the build's own) or another added server
 *  goes by, whether it reported it or it is the host that entry was typed as.
 *  An entry that is refused keeps none, and is then matched on its typed host
 *  only while no other entry goes by that too (lib/pushServer). */
export function stampRefusal(list: ServerList, url: string | null, stamp: string | null, fallbackUrl: string): string | null {
  const next = cleanStamp(stamp);
  if (!next) return null;
  const own = !url || sameServer(url, fallbackUrl);
  if (!own && (next === hostOf(fallbackUrl) || next === list.defaultStamp)) return `${next} is the build's own server`;
  for (const s of list.servers) {
    if (!own && sameServer(s.url, url)) continue;
    if ((own ? s.stamp : s.stamp ?? hostOf(s.url)) === next) return `${next} is already ${hostOf(s.url)}'s`;
  }
  return null;
}

/** The stamp the server at `url` pushes under: the one it reported, else the
 *  host the phone knows it by (what a server that never reported is matched on). */
export function stampOf(list: ServerList, url: string | null, fallbackUrl: string): string {
  const own = !url || sameServer(url, fallbackUrl);
  const stored = own ? list.defaultStamp : findServer(list, url)?.stamp;
  return stored ?? hostOf(own ? fallbackUrl : url);
}

export function withoutServer(list: ServerList, url: string): ServerList {
  return { ...list, servers: list.servers.filter((s) => !sameServer(s.url, url)) };
}

/** The keychain key the Convex auth library stores `key` under for the storage
 *  namespace it was given (`<key>_<namespace without punctuation>`, the
 *  library's own derivation). `namespace` comes from authNamespaceOf. */
export function authStorageKeyFor(namespace: string, key: string): string {
  return `${key}_${namespace.replace(/[^a-zA-Z0-9]/g, '')}`;
}

// A namespace of a server added through the list: letters and digits only, so
// the library's escaping leaves it alone, and never starting with "https" (so
// it cannot equal any URL-derived one). `ns` is unique per list.
const ISOLATED_PREFIX = 'srv';
// An entry that kept URL-derived keys but would share them with another one is
// moved here: nobody is signed in under it, so it starts signed out.
const COLLIDING_NS = 'legacysrv';
// A server the list does not hold: no session either.
const UNLISTED_NS = 'unlistedsrv';

function urlNamespace(url: string): string {
  return authStorageKeyFor(url, '');
}

/** The auth storage namespace of the server at `url`, as ConvexAuthProvider's
 *  `storageNamespace` and every reader of its keys must use it (null url: the
 *  build's own server). The build's own server and the legacy entry (ns "")
 *  keep the library's URL-derived one so their sign-ins carry over; any other
 *  entry gets one built from its ns. A legacy entry whose URL-derived keys
 *  equal the build's own server's is isolated, so it is signed out and never
 *  reads the other's tokens. */
export function authNamespaceOf(list: ServerList, url: string | null, fallbackUrl: string): string {
  if (!url || sameServer(url, fallbackUrl)) return fallbackUrl;
  const entry = findServer(list, url);
  if (!entry) return UNLISTED_NS;
  if (entry.ns !== '') return `${ISOLATED_PREFIX}${entry.ns}`;
  return urlNamespace(entry.url) === urlNamespace(fallbackUrl) ? COLLIDING_NS : entry.url;
}

/** Why `url` may not be added: its URL-derived auth namespace equals that of
 *  an entry that keeps URL-derived keys (the build's own server, a legacy
 *  entry), the lookalike the library would give that entry's tokens to. Null
 *  when it may. */
export function serverAddRefusal(list: ServerList, url: string, fallbackUrl: string): string | null {
  const key = urlNamespace(url);
  if (sameServer(url, fallbackUrl)) return null;
  if (key === urlNamespace(fallbackUrl)) return `That address looks like ${hostOf(fallbackUrl)} to the app and could read its sign-in`;
  const legacy = list.servers.find((s) => s.ns === '' && !sameServer(s.url, url) && urlNamespace(s.url) === key);
  return legacy ? `That address looks like ${hostOf(legacy.url)} to the app and could read its sign-in` : null;
}

/** Whether a legacy entry (ns "", URL-derived keys) shares the build's own
 *  server's auth keys: authNamespaceOf isolates it, so it starts signed out,
 *  but whatever it signed in with is still under the build's own server's keys. */
export function collidesWithDefault(list: ServerList, fallbackUrl: string): boolean {
  return list.servers.some((s) => s.ns === '' && authNamespaceOf(list, s.url, fallbackUrl) === COLLIDING_NS);
}
