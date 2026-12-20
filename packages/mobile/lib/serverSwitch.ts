// Checking, switching and watching the server this phone talks to (the
// storage is lib/serverConfig, the decisions lib/serverUrl).
//
// The server info query is named by string, not through the generated api,
// so this works against servers that predate it: a server without it answers
// "Could not find public function", which still proves it is a Convex server.

import { useEffect } from 'react';
import { AppState, DevSettings } from 'react-native';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { BOOT_SERVER, DEFAULT_CONVEX_URL, cacheWebOrigin, forgetServer, readStoredServer, storeServer } from '@/lib/serverConfig';
import { setPendingServerLink, usePendingServerLink } from '@/lib/pendingServerLink';
import { SERVER_INFO_FUNCTION, accessProxyError, hostOf, probeServer, sameServer, type ServerProbe } from '@/lib/serverUrl';
import { BOOT_ACCESS_HEADERS, fetchWithHeaders, onProxyDenied, storeAccessHeaders } from '@/lib/accessHeadersConfig';
import type { AccessHeader } from '@/lib/accessHeaders';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';

const serverInfo = makeFunctionReference<'query', Record<string, never>, { apiLevel: number; webOrigin: string | null } | null>(SERVER_INFO_FUNCTION);

const PROBE_TIMEOUT_MS = 10_000;

// A proxy turned the app away at most this often gets a notice.
const DENIAL_NOTICE_MS = 10 * 60_000;

async function askServerInfo(url: string, headers: readonly AccessHeader[]): Promise<unknown> {
  let denied = 0;
  const client = new ConvexHttpClient(url, { fetch: fetchWithHeaders(url, headers, (status) => { denied = status; }) });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.query(serverInfo, {}),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    throw denied ? accessProxyError(denied) : err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Asks the server at `input` who it is, sending `headers` to its origin.
 *  Contacts it, so only on a press. */
export function checkServer(input: string, headers: readonly AccessHeader[] = []): Promise<ServerProbe> {
  return probeServer(input, (url) => askServerInfo(url, headers));
}

/** Restarts the JS so lib/convex builds its client for the stored server. */
export function reloadApp(): void {
  Promise.resolve()
    .then(() => (require('expo-updates') as typeof import('expo-updates')).reloadAsync())
    .catch(() => {
      try {
        DevSettings.reload();
      } catch {}
    });
}

/** Makes `url` (null: the build's own) the active server and restarts on it.
 *  Nothing is signed out: each server keeps its own tokens, cache and access
 *  headers, so a server signed in before comes back signed in with a warm cache.
 *  `headers` replaces the server's stored access headers; leave it out to keep
 *  them. The build's own server never gets access headers. */
export async function switchServer(url: string | null, webOrigin: string | null, headers?: readonly AccessHeader[]): Promise<void> {
  const target = url && !sameServer(url, DEFAULT_CONVEX_URL) ? url : null;
  try {
    // The list entry first: the headers are stored under the entry's own key.
    await storeServer(target, webOrigin);
    if (headers) await storeAccessHeaders(target, headers);
  } catch {
    appAlert("Couldn't switch server", 'The phone could not save the address. Try again.');
    return;
  }
  reloadApp();
}

/** Takes a server that is not the active one off the list. */
export function removeServer(url: string): void {
  try {
    forgetServer(url);
    void storeAccessHeaders(url, null).catch(() => {});
  } catch {
    appAlert("Couldn't remove the server", 'The phone could not save the list. Try again.');
  }
}

/**
 * A boot that could not read the keychain (locked since the reboot) re-reads
 * it once the app is active and restarts with the resolved selection, even
 * when that is the default, so auth and cache ownership leave their fail-closed
 * boot state. Mounted above the auth provider: auth must not hold recovery
 * shut while it resolves against the fallback server.
 */
export function useServerBootRecovery(): void {
  useEffect(() => {
    if (!BOOT_SERVER.readFailed) return;
    const recover = () => {
      const stored = readStoredServer();
      if (!stored.ok) return;
      sub.remove();
      reloadApp();
    };
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') recover();
    });
    // The phone can become active before this hook mounts. Do not wait for
    // another AppState event that will never come.
    recover();
    return () => sub.remove();
  }, []);
}

/**
 * Mounted once while the app runs. On a self-hosted server it asks the server
 * its API level once per launch, keeps the web origin it names for the next
 * launch, and says so (a quiet notice, nothing blocks) when the server is
 * older than this app expects. A server that is unreachable says nothing here.
 * A request an access proxy turned away says so in a notice, at most every
 * ten minutes, and never signs the person out.
 */
export function useServerHealth(isAuthenticated: boolean): void {
  useEffect(() => {
    if (!BOOT_SERVER.custom) return;
    let lastNoticeAt = 0;
    return onProxyDenied(() => {
      const now = Date.now();
      if (now - lastNoticeAt < DENIAL_NOTICE_MS) return;
      lastNoticeAt = now;
      showNotice(`Access proxy refused ${hostOf(BOOT_SERVER.convexUrl)}`);
    });
  }, []);

  useEffect(() => {
    if (!BOOT_SERVER.custom || !isAuthenticated) return;
    let cancelled = false;
    void checkServer(BOOT_SERVER.convexUrl, BOOT_ACCESS_HEADERS).then((probe) => {
      if (cancelled || !probe.ok) return;
      if (probe.info) void cacheWebOrigin(probe.info.webOrigin).catch(() => {});
      if (probe.compat !== 'ok') showNotice(`${probe.host} needs an update`);
    });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated]);
}

/**
 * A codecast://server link that arrives while signed in: the server list is
 * where it is confirmed (and where the phone switches without signing out), so
 * open it there. The list shows the address and takes the person through the
 * same check as a typed one; nothing connects before they press Connect.
 */
export function useServerLinkWhileSignedIn(isAuthenticated: boolean, isLoading: boolean, openServers: () => void): void {
  const pending = usePendingServerLink();
  useEffect(() => {
    if (!pending || !isAuthenticated || isLoading) return;
    openServers();
  }, [pending, isAuthenticated, isLoading]);
}
