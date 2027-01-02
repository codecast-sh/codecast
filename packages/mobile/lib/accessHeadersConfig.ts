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
import { BOOT_SERVER, DEFAULT_CONVEX_URL, readServerList } from './serverConfig';
import { nsOf, scopedKey } from './serverList';
import { sameServer } from './serverUrl';
import { setServerSourceHeaders } from './serverSources';
import { withBootCertRefusal, withBootCertSocket } from './clientCertConfig';
import { optionalNative } from './optionalNative';
import { type RedirectGuardNative, createRedirectGuard } from './redirectGuard';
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

// React Native's iOS networking carries every header of a request on to the
// target of a redirect. The native module takes the named access headers off a
// request that leaves the server's exact origin (lib/redirectGuard), which
// needs an app build that has it: an older build sends them on. Android sends no
// access headers at all (above). JS names headers to it, never values.
const redirectGuard = createRedirectGuard(() =>
  optionalNative('CodecastClientCert', () => require('../modules/codecast-client-cert').clientCertNative as RedirectGuardNative | null),
);

// Each server's headers live under its own key (lib/serverList scopedKey), so
// a header stored for one server is never read, let alone sent, for another.
// A server not in the list yet has none.
function headersKeyFor(serverUrl: string): string | null {
  const ns = nsOf(readServerList(), serverUrl, DEFAULT_CONVEX_URL);
  return ns === null ? null : scopedKey(HEADERS_KEY, ns);
}

function readHeaders(serverUrl: string): AccessHeader[] {
  try {
    const key = headersKeyFor(serverUrl);
    return key ? parseStoredAccessHeaders(SecureStore.getItem(key), serverUrl, sameServer) : [];
  } catch {
    return [];
  }
}

/** The headers stored for this JS run's boot server. Changing them reloads the app. */
export const BOOT_ACCESS_HEADERS: readonly AccessHeader[] = BOOT_SERVER.custom ? readHeaders(BOOT_SERVER.convexUrl) : [];
setServerSourceHeaders(BOOT_SERVER.convexUrl, INJECT_ACCESS_HEADERS ? BOOT_ACCESS_HEADERS : []);
// Before the first request: the boot server's headers stay on its origin.
if (INJECT_ACCESS_HEADERS) redirectGuard.keep(BOOT_SERVER.convexUrl, BOOT_ACCESS_HEADERS);

/** The headers stored for `serverUrl` now (for the sign-in form). */
export function storedAccessHeaders(serverUrl: string): AccessHeader[] {
  return readHeaders(serverUrl);
}

/** Store `headers` (already validated) for `serverUrl`, which must be in the
 *  list (storeServer adds it), or clear them with null or an empty list.
 *  Another server's headers are never touched. Resolves after deletion; takes
 *  effect on the next launch. The build's own server never has any. */
export async function storeAccessHeaders(serverUrl: string | null, headers: readonly AccessHeader[] | null): Promise<void> {
  if (!serverUrl) return;
  const key = headersKeyFor(serverUrl);
  if (!key) return;
  if (headers && headers.length > 0) {
    SecureStore.setItem(key, serializeAccessHeaders(serverUrl, headers), WRITE);
  } else {
    await SecureStore.deleteItemAsync(key);
  }
}

/** What the store holds for `serverUrl`'s headers, to put back when a switch
 *  fails part way. Throws when it cannot be read: headers taken as absent would
 *  be deleted by the restore. */
export function snapshotAccessHeaders(serverUrl: string): string | null {
  const key = headersKeyFor(serverUrl);
  return key ? SecureStore.getItem(key) : null;
}

/** Puts back what `snapshotAccessHeaders` read. The server must still be listed. */
export async function restoreAccessHeaders(serverUrl: string, stored: string | null): Promise<void> {
  const key = headersKeyFor(serverUrl);
  if (!key) return;
  if (stored === null) await SecureStore.deleteItemAsync(key);
  else SecureStore.setItem(key, stored, WRITE);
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
 *  server's: the sign-in form checks a server with the headers typed there.
 *  `inner` wraps the network fetch first (the certificate layer of that check). */
export function fetchWithHeaders(
  serverUrl: string,
  headers: readonly AccessHeader[],
  onDenied: (status: number) => void,
  inner: (base: typeof fetch) => typeof fetch = (base) => base,
): typeof fetch {
  const sent = INJECT_ACCESS_HEADERS ? headers : [];
  return redirectGuard.around(withAccessHeaders(inner(baseFetch), { serverUrl, headers: sent, onDenied }), serverUrl, sent);
}

/**
 * On a self-hosted server, wraps the global fetch so every request to the
 * server's origin carries its access headers and reports a proxy denial: the
 * catch-up client, uploads and the auth library's token refresh all use it.
 * Requests to anywhere else pass through untouched.
 */
export function installServerFetch(): void {
  if (!INJECT_ACCESS_HEADERS || !BOOT_SERVER.custom || !baseFetch) return;
  globalThis.fetch = withAccessHeaders(withBootCertRefusal(baseFetch), {
    serverUrl: BOOT_SERVER.convexUrl,
    headers: BOOT_ACCESS_HEADERS,
    onDenied: reportDenied,
  });
}

/** The socket class lib/convex hands the Convex client: the access headers on
 *  the server's socket, a refused handshake reported. */
export function serverWebSocket(Native: typeof WebSocket | undefined = globalThis.WebSocket): typeof WebSocket | undefined {
  if (!INJECT_ACCESS_HEADERS || !Native || !BOOT_SERVER.custom) return Native;
  return headerWebSocket(withBootCertSocket(Native), { serverUrl: BOOT_SERVER.convexUrl, headers: BOOT_ACCESS_HEADERS, onDenied: reportDenied });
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
