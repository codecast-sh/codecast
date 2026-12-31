// The server this phone talks to, kept in SecureStore and read synchronously
// while this module evaluates, before lib/convex builds its client. Nothing
// stored means the build's own server, exactly as before. The decisions live
// in lib/serverUrl; this is the storage half.
//
// The address is written AFTER_FIRST_UNLOCK so a background launch on a locked
// phone still reads it. Before the first unlock after a reboot the read throws:
// cache ownership stays unreadable (lib/cachePrincipal), and lib/serverSwitch
// reloads once the keychain opens (BOOT_SERVER.readFailed).

import * as SecureStore from 'expo-secure-store';
import { dropCollidingLegacyAuth, otherSignedInServers } from './serverSessions';
import { normalizeWebOrigin, resolveConvexUrl, resolveWebOrigin, sameServer } from './serverUrl';
import {
  type ServerList,
  authNamespaceOf,
  findServer,
  UNLISTED_CACHE_NS,
  isStoredServerList,
  stampRefusal,
  nsOf,
  serverAddRefusal,
  withStamp,
  resolveServerList,
  serializeServerList,
  withServer,
  withoutServer,
} from './serverList';

// The active server (unset: the build's own) and its web origin keep their old
// keys, so a phone from before the server list reads exactly what it wrote.
// The list of every server the phone knows is one more entry (lib/serverList).
const SERVER_KEY = 'codecast.server_url';
const WEB_ORIGIN_KEY = 'codecast.server_web_origin';
const LIST_KEY = 'codecast.servers';
const WRITE = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

// Fall back to production, never to "": build 28 shipped with a stale
// EXPO_PUBLIC_CONVEX_URL (the pre-migration Convex Cloud deployment) and every
// sign-in method errored under App Store review. Local/dev flows always set
// the env var, so the fallback only engages when a build would otherwise be
// pointed at nothing.
export const DEFAULT_CONVEX_URL = process.env.EXPO_PUBLIC_CONVEX_URL || 'https://convex.codecast.sh';

function read(key: string): { value: string | null; ok: boolean } {
  try {
    return { value: SecureStore.getItem(key), ok: true };
  } catch {
    return { value: null, ok: false };
  }
}

/** The custom server address in the keychain now (null for the default);
 *  ok is false while the keychain cannot be read. */
export function readStoredServer(): { value: string | null; ok: boolean } {
  return read(SERVER_KEY);
}

/** Every server the phone knows now, with the ns that keys what each owns. */
export function readServerList(): ServerList {
  const active = read(SERVER_KEY).value;
  return resolveServerList(read(LIST_KEY).value, active, read(WEB_ORIGIN_KEY).value, DEFAULT_CONVEX_URL);
}

/** Whether a server other than the one this run is on holds a session, so a
 *  push or a sign-out has to tell servers apart. A keychain that cannot be read says no. */
export function otherServerSignedIn(): boolean {
  try {
    const list = readServerList();
    const urls = [DEFAULT_CONVEX_URL, ...list.servers.map((s) => s.url)];
    return otherSignedInServers(list, urls, BOOT_SERVER.convexUrl, DEFAULT_CONVEX_URL, (key) => SecureStore.getItem(key)).length > 0;
  } catch {
    return false;
  }
}

function bootServer() {
  const stored = read(SERVER_KEY);
  const { url, custom } = resolveConvexUrl(stored.value, DEFAULT_CONVEX_URL);
  const list = withServer(readServerList(), url, null, DEFAULT_CONVEX_URL);
  const entry = custom ? list.servers.find((s) => sameServer(s.url, url)) : null;
  const webOrigin = resolveWebOrigin(custom, custom ? entry?.webOrigin ?? read(WEB_ORIGIN_KEY).value : null);
  // While the keychain cannot be read the selection is the fallback, and the
  // cache stays unreadable (lib/cachePrincipal); the ns is moot then.
  return {
    convexUrl: url,
    custom,
    webOrigin,
    readFailed: !stored.ok,
    // A server the list refused holds no cache of anyone's.
    ns: nsOf(list, custom ? url : null, DEFAULT_CONVEX_URL) ?? UNLISTED_CACHE_NS,
    authNamespace: authNamespaceOf(list, custom ? url : null, DEFAULT_CONVEX_URL),
  };
}

/** The server this JS run was built for. Switching servers reloads the app. */
export const BOOT_SERVER: {
  convexUrl: string;
  custom: boolean;
  webOrigin: string | null;
  readFailed: boolean;
  /** Keys what this server owns apart from the others' (lib/serverList). */
  ns: string;
  /** The namespace of this server's tokens: ConvexAuthProvider's `storageNamespace`
   *  and the key every reader of them derives (lib/serverList authNamespaceOf). */
  authNamespace: string;
} = bootServer();

// A list this build cannot read was written by another build (a newer one an
// OTA rolled back past): rewriting it from the keys derived here would lose
// the servers it holds, so it stays as it is and this run works from the derived one.
function storedListUnreadable(): boolean {
  const raw = read(LIST_KEY);
  return raw.ok && !!raw.value && !isStoredServerList(raw.value, DEFAULT_CONVEX_URL);
}

function writeList(list: ServerList): void {
  if (storedListUnreadable()) return;
  SecureStore.setItem(LIST_KEY, serializeServerList(list), WRITE);
}

// A legacy custom server that shares the build's own server's auth keys starts
// signed out; the tokens it left under those keys are deleted once, and the list
// is written after, so the keys are never cleared again once codecast.sh owns
// them (lib/serverSessions dropCollidingLegacyAuth). A switch waits for it.
function settleCollidingLegacy(): Promise<void> {
  const raw = read(LIST_KEY);
  if (!raw.ok || !read(SERVER_KEY).ok) return Promise.resolve();
  const list = readServerList();
  return dropCollidingLegacyAuth(list, isStoredServerList(raw.value, DEFAULT_CONVEX_URL), DEFAULT_CONVEX_URL, (key) => SecureStore.deleteItemAsync(key))
    .then((dropped) => {
      if (dropped) writeList(list);
    })
    .catch(() => {});
}
const collidingLegacySettled = settleCollidingLegacy();

function logStampRefusal(list: ServerList, url: string | null, stamp: string | null): void {
  const why = stampRefusal(list, url, stamp, DEFAULT_CONVEX_URL);
  if (why) console.warn(`Ignoring the stamp ${url ?? 'the build\'s own server'} reported: ${why}`);
}

/** Make `url` (already validated; null: the build's own) the active server,
 *  adding it to the list first, with the web origin it reported. Resolves only
 *  after every write finishes; the caller reloads after that. Nothing of any
 *  other server is touched: their tokens and caches stay where they are. */
export async function storeServer(url: string | null, webOrigin: string | null = null, stamp: string | null = null): Promise<void> {
  // The list is written before the selection moves, so a phone from before the
  // list (a legacy custom server) never loses the ns its cache lives under.
  await collidingLegacySettled;
  let list = readServerList();
  logStampRefusal(list, url, stamp);
  if (url) {
    list = withServer(list, url, webOrigin, DEFAULT_CONVEX_URL, stamp);
    // A refused address never becomes the selection.
    if (!findServer(list, url)) throw new Error(serverAddRefusal(list, url, DEFAULT_CONVEX_URL) ?? 'That address cannot be added');
  } else {
    list = withStamp(list, null, stamp, DEFAULT_CONVEX_URL);
  }
  writeList(list);
  if (url) {
    SecureStore.setItem(SERVER_KEY, url, WRITE);
    await cacheWebOrigin(webOrigin);
  } else {
    await Promise.all([
      SecureStore.deleteItemAsync(SERVER_KEY),
      SecureStore.deleteItemAsync(WEB_ORIGIN_KEY),
    ]);
  }
}

/** What the stores of the server list and the active selection hold, to put
 *  back when a switch fails part way (lib/serverSwitch). */
export type ServerStoreSnapshot = { list: string | null; server: string | null; webOrigin: string | null };

/** Throws when the keychain cannot be read: a value taken as absent would be
 *  deleted by the restore. */
export function snapshotServerStore(): ServerStoreSnapshot {
  return { list: SecureStore.getItem(LIST_KEY), server: SecureStore.getItem(SERVER_KEY), webOrigin: SecureStore.getItem(WEB_ORIGIN_KEY) };
}

/** Puts back what `snapshotServerStore` read, writing only what differs.
 *  Tries every one, and rejects when any could not be put back. */
export async function restoreServerStore(snapshot: ServerStoreSnapshot): Promise<void> {
  const put = async (key: string, value: string | null) => {
    if (SecureStore.getItem(key) === value) return;
    if (value === null) await SecureStore.deleteItemAsync(key);
    else SecureStore.setItem(key, value, WRITE);
  };
  const done = await Promise.allSettled([
    put(LIST_KEY, snapshot.list),
    put(SERVER_KEY, snapshot.server),
    put(WEB_ORIGIN_KEY, snapshot.webOrigin),
  ]);
  const failed = done.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

/** Forget a server that is not the active one: it leaves the list. Its
 *  tokens, cache and headers are the caller's to clear (they only exist while
 *  it was signed in, and signing out clears them). */
export function forgetServer(url: string): void {
  writeList(withoutServer(readServerList(), url));
}

/** Keep the stamp a server reported (`url` null: the build's own) on its list
 *  entry, so pushes and calls are matched on it. */
export function cacheServerStamp(url: string | null, stamp: string | null): void {
  const list = readServerList();
  logStampRefusal(list, url, stamp);
  const next = withStamp(list, url, stamp, DEFAULT_CONVEX_URL);
  if (next !== list) writeList(next);
}

/** Keep the web origin the active custom server reported, for the next
 *  launch's links, on its list entry too. */
export async function cacheWebOrigin(webOrigin: string | null): Promise<void> {
  const value = normalizeWebOrigin(webOrigin);
  if (value) {
    SecureStore.setItem(WEB_ORIGIN_KEY, value, WRITE);
    if (BOOT_SERVER.custom) writeList(withServer(readServerList(), BOOT_SERVER.convexUrl, value, DEFAULT_CONVEX_URL));
  } else await SecureStore.deleteItemAsync(WEB_ORIGIN_KEY);
}
