// Which servers this phone holds a session for, with no React Native in it.
// A session is the Convex auth refresh token under the server's own keychain
// key (lib/serverList authStorageKeyFor); the library removes exactly that
// item on sign-out, so one server's sign-out never shows here for another.

import { currentAuthItemKey } from './authStorage';
import { authStorageKeyFor } from './serverList';
import { sameServer } from './serverUrl';

const REFRESH_KEY = '__convexAuthRefreshToken';

/** Whether `serverUrl` holds a refresh token. `read` is the keychain's
 *  synchronous read; a read that throws counts as no session. */
export function hasSession(serverUrl: string, read: (key: string) => string | null): boolean {
  const key = authStorageKeyFor(serverUrl, REFRESH_KEY);
  try {
    return (read(currentAuthItemKey(key)) ?? read(key)) != null;
  } catch {
    return false;
  }
}

/** The servers among `urls`, other than `activeUrl`, that hold a session. */
export function otherSignedInServers(urls: readonly string[], activeUrl: string, read: (key: string) => string | null): string[] {
  return urls.filter((url) => !sameServer(url, activeUrl) && hasSession(url, read));
}
