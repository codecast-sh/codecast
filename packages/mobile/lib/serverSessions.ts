// Which servers this phone holds a session for, with no React Native in it.
// A session is the Convex auth refresh token under the server's own keychain
// key (the auth namespace lib/serverList authNamespaceOf gives it, the one
// ConvexAuthProvider is configured with); the library removes exactly that
// item on sign-out, so one server's sign-out never shows here for another.

import { currentAuthItemKey } from './authStorage';
import { type ServerList, authNamespaceOf, authStorageKeyFor } from './serverList';
import { sameServer } from './serverUrl';

const REFRESH_KEY = '__convexAuthRefreshToken';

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
