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
import { BOOT_SERVER, DEFAULT_CONVEX_URL, cacheWebOrigin, readStoredServer, storeServer } from '@/lib/serverConfig';
import { setPendingServerLink, usePendingServerLink } from '@/lib/pendingServerLink';
import { SERVER_INFO_FUNCTION, hostOf, normalizeServerUrl, probeServer, sameServer, type ServerProbe } from '@/lib/serverUrl';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';

const serverInfo = makeFunctionReference<'query', Record<string, never>, { apiLevel: number; webOrigin: string | null } | null>(SERVER_INFO_FUNCTION);

const PROBE_TIMEOUT_MS = 10_000;

async function askServerInfo(url: string): Promise<unknown> {
  const client = new ConvexHttpClient(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.query(serverInfo, {}),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Asks the server at `input` who it is. Contacts it, so only on a press. */
export function checkServer(input: string): Promise<ServerProbe> {
  return probeServer(input, askServerInfo);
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

/** Stores the server (null: the build's own) and restarts on it. The tokens
 *  are kept per server, so the new one starts signed out. */
export async function switchServer(url: string | null, webOrigin: string | null): Promise<void> {
  const target = url && !sameServer(url, DEFAULT_CONVEX_URL) ? url : null;
  try {
    await storeServer(target, webOrigin);
  } catch {
    appAlert("Couldn't switch server", 'The phone could not save the address. Try again.');
    return;
  }
  reloadApp();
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
 */
export function useServerHealth(isAuthenticated: boolean): void {
  useEffect(() => {
    if (!BOOT_SERVER.custom || !isAuthenticated) return;
    let cancelled = false;
    void checkServer(BOOT_SERVER.convexUrl).then((probe) => {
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
 * A codecast://server link that arrives while signed in: the switch happens on
 * the sign-in screen, so offer to sign out first; the sign-in screen then
 * shows the address to confirm. Cancel drops the link.
 */
export function useServerLinkWhileSignedIn(isAuthenticated: boolean, isLoading: boolean, signOut: () => Promise<void>): void {
  const pending = usePendingServerLink();
  useEffect(() => {
    if (!pending || !isAuthenticated || isLoading) return;
    const target = normalizeServerUrl(pending);
    appAlert('Use another server?', `Sign out of ${hostOf(BOOT_SERVER.convexUrl)} to connect to ${target.ok ? target.host : pending}.`, [
      { text: 'Cancel', style: 'cancel', onPress: () => setPendingServerLink(null) },
      { text: 'Sign out', style: 'destructive', onPress: () => void signOut().catch(() => {}) },
    ]);
  }, [pending, isAuthenticated, isLoading]);
}
