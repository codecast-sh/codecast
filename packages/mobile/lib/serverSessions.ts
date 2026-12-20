// Which servers this phone holds a session for, with no React Native in it.
// A session is the Convex auth refresh token under the server's own keychain
// key (the auth namespace lib/serverList authNamespaceOf gives it, the one
// ConvexAuthProvider is configured with); the library removes exactly that
// item on sign-out, so one server's sign-out never shows here for another.

import { currentAuthItemKey } from './authStorage';
import { type ServerList, authNamespaceOf, authStorageKeyFor, collidesWithDefault } from './serverList';
import { sameServer } from './serverUrl';

const REFRESH_KEY = '__convexAuthRefreshToken';
const JWT_KEY = '__convexAuthJWT';

/** Whether the server with auth namespace `namespace` holds a refresh token.
 *  `read` is the keychain's synchronous read; a read that throws counts as no
 *  session. */
export function hasSession(namespace: string, read: (key: string) => string | null): boolean {
  const key = authStorageKeyFor(namespace, REFRESH_KEY);
  try {
    return (read(currentAuthItemKey(key)) ?? read(key)) != null;
  } catch {
    return false;
  }
}

/** The servers among `urls`, other than `activeUrl`, that hold a session. */
export function otherSignedInServers(
  list: ServerList,
  urls: readonly string[],
  activeUrl: string,
  defaultUrl: string,
  read: (key: string) => string | null,
): string[] {
  return urls.filter((url) => !sameServer(url, activeUrl) && hasSession(authNamespaceOf(list, url, defaultUrl), read));
}

/** The keychain items that hold the build's own server's tokens: the JWT and
 *  the refresh token, each under the item the store writes now and the one it
 *  used before (lib/authStorage). */
export function defaultAuthItems(defaultUrl: string): string[] {
  return [JWT_KEY, REFRESH_KEY].flatMap((base) => {
    const key = authStorageKeyFor(defaultUrl, base);
    return [key, currentAuthItemKey(key)];
  });
}

/** A legacy custom server whose URL-derived auth keys equal the build's own
 *  server's moved to its own isolated namespace and starts signed out, but the
 *  tokens it signed in with are still under the shared keys, where switching to
 *  the build's own server would send them. Deletes those items, so the build's
 *  own server starts signed out too. Runs once, when that entry is first
 *  resolved (the list is not stored yet): after it the list is written, and
 *  the shared keys then hold only what the build's own server put there. A
 *  delete that throws leaves the list unwritten, so the next launch retries. */
export async function dropCollidingLegacyAuth(
  list: ServerList,
  stored: boolean,
  defaultUrl: string,
  deleteItem: (key: string) => Promise<void>,
): Promise<boolean> {
  if (stored || !collidesWithDefault(list, defaultUrl)) return false;
  for (const key of defaultAuthItems(defaultUrl)) await deleteItem(key);
  return true;
}
