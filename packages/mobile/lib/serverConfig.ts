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
import { normalizeWebOrigin, resolveConvexUrl, resolveWebOrigin } from './serverUrl';

const SERVER_KEY = 'codecast.server_url';
const WEB_ORIGIN_KEY = 'codecast.server_web_origin';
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

function bootServer() {
  const stored = read(SERVER_KEY);
  const { url, custom } = resolveConvexUrl(stored.value, DEFAULT_CONVEX_URL);
  const webOrigin = resolveWebOrigin(custom, custom ? read(WEB_ORIGIN_KEY).value : null);
  return { convexUrl: url, custom, webOrigin, readFailed: !stored.ok };
}

/** The server this JS run was built for. Switching servers reloads the app. */
export const BOOT_SERVER: {
  convexUrl: string;
  custom: boolean;
  webOrigin: string | null;
  readFailed: boolean;
} = bootServer();

/** Store `url` (already validated) as the server, with the web origin it
 *  reported, or clear both with null. Resolves only after every write or
 *  deletion finishes; the caller reloads after that. */
export async function storeServer(url: string | null, webOrigin: string | null = null): Promise<void> {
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

/** Keep the web origin a custom server reported, for the next launch's links. */
export async function cacheWebOrigin(webOrigin: string | null): Promise<void> {
  const value = normalizeWebOrigin(webOrigin);
  if (value) SecureStore.setItem(WEB_ORIGIN_KEY, value, WRITE);
  else await SecureStore.deleteItemAsync(WEB_ORIGIN_KEY);
}
