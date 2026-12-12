// The access headers of the self-hosted server this phone talks to (the rules
// live in lib/accessHeaders): stored in SecureStore, read synchronously at
// boot with the server address, and applied to the server's exact origin only.
// Nothing is stored or sent on the build's own server.
//
// They are written AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: readable on a locked
// phone after its first unlock (as the address is), and never restored from a
// backup onto another device. The notification service extension cannot read
// them yet: its fetch is native and needs the next binary to send them.

import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { BOOT_SERVER } from './serverConfig';
import { sameServer } from './serverUrl';
import { setServerSourceHeaders } from './serverSources';
import {
  type AccessHeader,
  headerWebSocket,
  parseStoredAccessHeaders,
  redactAccessHeaders,
  serializeAccessHeaders,
  withAccessHeaders,
} from './accessHeaders';

const HEADERS_KEY = 'codecast.server_access_headers';
const WRITE = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
// Android's OkHttp keeps custom headers on cross-host redirects and strips
// only Authorization, so injecting access headers there could disclose them.
const INJECT_ACCESS_HEADERS = Platform.OS === 'ios';

function readHeaders(serverUrl: string): AccessHeader[] {
  try {
    return parseStoredAccessHeaders(SecureStore.getItem(HEADERS_KEY), serverUrl, sameServer);
  } catch {
    return [];
  }
}

/** The headers stored for this JS run's boot server. Changing them reloads the app. */
export const BOOT_ACCESS_HEADERS: readonly AccessHeader[] = BOOT_SERVER.custom ? readHeaders(BOOT_SERVER.convexUrl) : [];
setServerSourceHeaders(BOOT_SERVER.convexUrl, INJECT_ACCESS_HEADERS ? BOOT_ACCESS_HEADERS : []);

/** The headers stored for `serverUrl` now (for the sign-in form). */
export function storedAccessHeaders(serverUrl: string): AccessHeader[] {
  return readHeaders(serverUrl);
}

/** Store `headers` (already validated) for `serverUrl`, or clear them with
 *  null or an empty list. Resolves after deletion; takes effect on the next launch. */
export async function storeAccessHeaders(serverUrl: string | null, headers: readonly AccessHeader[] | null): Promise<void> {
  if (serverUrl && headers && headers.length > 0) {
    SecureStore.setItem(HEADERS_KEY, serializeAccessHeaders(serverUrl, headers), WRITE);
  } else {
    await SecureStore.deleteItemAsync(HEADERS_KEY);
  }
}

// A denial reported by any request; useServerHealth turns it into a notice.
type DenialListener = () => void;
const denialListeners = new Set<DenialListener>();

export function onProxyDenied(listener: DenialListener): () => void {
  denialListeners.add(listener);
  return () => denialListeners.delete(listener);
}

function reportDenied() {
  for (const listener of denialListeners) {
    try {
      listener();
    } catch {}
  }
}

/** The fetch React Native installed, before installServerFetch wraps it. */
export const baseFetch: typeof fetch = globalThis.fetch;

/** `fetch` for a request to `serverUrl` with `headers`, unwrapped by the boot
 *  server's: the sign-in form checks a server with the headers typed there. */
export function fetchWithHeaders(serverUrl: string, headers: readonly AccessHeader[], onDenied: (status: number) => void): typeof fetch {
  return withAccessHeaders(baseFetch, { serverUrl, headers: INJECT_ACCESS_HEADERS ? headers : [], onDenied });
}

/**
 * On a self-hosted server, wraps the global fetch so every request to the
 * server's origin carries its access headers and reports a proxy denial: the
 * catch-up client, uploads and the auth library's token refresh all use it.
 * Requests to anywhere else pass through untouched.
 */
export function installServerFetch(): void {
  if (!INJECT_ACCESS_HEADERS || !BOOT_SERVER.custom || !baseFetch) return;
  globalThis.fetch = withAccessHeaders(baseFetch, {
    serverUrl: BOOT_SERVER.convexUrl,
    headers: BOOT_ACCESS_HEADERS,
    onDenied: reportDenied,
  });
}

/** The socket class lib/convex hands the Convex client: the access headers on
 *  the server's socket, a refused handshake reported. */
export function serverWebSocket(Native: typeof WebSocket | undefined = globalThis.WebSocket): typeof WebSocket | undefined {
  if (!INJECT_ACCESS_HEADERS || !Native || !BOOT_SERVER.custom) return Native;
  return headerWebSocket(Native, { serverUrl: BOOT_SERVER.convexUrl, headers: BOOT_ACCESS_HEADERS, onDenied: reportDenied });
}

/**
 * Keeps the header values out of crash reports: every Sentry event and
 * breadcrumb is scrubbed of them. Call once, after analytics init.
 */
export function redactAccessHeadersInSentry(sentry: unknown): void {
  if (BOOT_ACCESS_HEADERS.length === 0 || !sentry) return;
  const s = sentry as {
    addEventProcessor?: (fn: (event: any) => any) => void;
    getClient?: () => { on?: (hook: string, fn: (crumb: any) => void) => void } | undefined;
  };
  try {
    s.addEventProcessor?.((event) => redactAccessHeaders(event, BOOT_ACCESS_HEADERS));
    s.getClient?.()?.on?.('beforeAddBreadcrumb', (crumb) => {
      if (!crumb || typeof crumb !== 'object') return;
      if (crumb.message !== undefined) crumb.message = redactAccessHeaders(crumb.message, BOOT_ACCESS_HEADERS);
      if (crumb.data !== undefined) crumb.data = redactAccessHeaders(crumb.data, BOOT_ACCESS_HEADERS);
    });
  } catch {}
}
