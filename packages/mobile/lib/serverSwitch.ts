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
import { BOOT_SERVER, DEFAULT_CONVEX_URL, type ServerStoreSnapshot, cacheServerStamp, cacheWebOrigin, forgetServer, readServerList, readStoredServer, restoreServerStore, snapshotServerStore, storeServer } from '@/lib/serverConfig';
import { UNLISTED_CACHE_NS, nsOf, serverAddRefusal } from '@/lib/serverList';
import { deleteCacheFiles } from '@/lib/cacheFiles';
import { pushPrefetchNative } from '@/modules/codecast-push-prefetch';
import { setPendingServerLink, usePendingServerLink } from '@/lib/pendingServerLink';
import { SERVER_INFO_FUNCTION, accessProxyError, hostOf, probeServer, sameServer, type ServerProbe } from '@/lib/serverUrl';
import { BOOT_ACCESS_HEADERS, fetchWithHeaders, onProxyDenied, restoreAccessHeaders, snapshotAccessHeaders, storeAccessHeaders, storedAccessHeaders } from '@/lib/accessHeadersConfig';
import type { AccessHeader } from '@/lib/accessHeaders';
import { type CheckCert, certLayerForCheck, forgetClientCert, onClientCertRefused, storeClientCert } from '@/lib/clientCertConfig';
import { type CertChange, certRefusalMessage } from '@/lib/clientCert';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';

const serverInfo = makeFunctionReference<'query', Record<string, never>, { apiLevel: number; webOrigin: string | null; serverStamp?: string | null } | null>(SERVER_INFO_FUNCTION);

const PROBE_TIMEOUT_MS = 10_000;

// A check that is not the form's presents the identity stored for the server it asks.
const STORED_CERT: CheckCert = { handle: null, keepStored: true };

// A proxy turned the app away at most this often gets a notice.
const DENIAL_NOTICE_MS = 10 * 60_000;

async function askServerInfo(url: string, headers: readonly AccessHeader[], cert?: CheckCert): Promise<unknown> {
  let denied = 0;
  // A check that involves a certificate runs in a session of its own inside the
  // native module: it shares no connection or TLS session with the app's requests.
  const layer = cert ? certLayerForCheck(url, cert) : null;
  const client = new ConvexHttpClient(url, { fetch: fetchWithHeaders(url, headers, (status) => { denied = status; }, layer?.wrap) });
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

/** Asks the server at `input` who it is, sending `headers` to its origin and
 *  presenting `cert` to it. Contacts it, so only on a press. */
export function checkServer(input: string, headers: readonly AccessHeader[] = [], cert?: CheckCert): Promise<ServerProbe> {
  return probeServer(input, (url) => askServerInfo(url, headers, cert));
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

/** Why an address may not be added as a server (null when it may): the
 *  Check step shows it and switchServer refuses on it. */
export function addRefusal(url: string): string | null {
  return sameServer(url, DEFAULT_CONVEX_URL) ? null : serverAddRefusal(readServerList(), url, DEFAULT_CONVEX_URL);
}

// The extension's saved rows belong to the server it read them from, and its
// cache has no server on it. Switching leaves them to the next server's merge,
// which would put the old server's rows into the new one's store. So a switch
// takes the extension's access token away (no further fetch for the old server
// can land) and drops whatever it saved; the next sign-in shares its own token.
function dropPushPrefetch(): void {
  try {
    pushPrefetchNative?.setToken(null);
    pushPrefetchNative?.takeAll();
  } catch {}
}

/** Makes `url` (null: the build's own) the active server and restarts on it.
 *  Nothing is signed out: each server keeps its own tokens, cache, access
 *  headers and certificate, so a server signed in before comes back signed in
 *  with a warm cache. `headers` replaces the server's stored access headers;
 *  leave it out to keep them. The build's own server never gets access headers
 *  or a certificate. `stamp` is the identity the server reported (pushes and
 *  calls are matched on it). `cert` keeps a staged certificate, removes the
 *  stored one, or (null) leaves it. */
export async function switchServer(url: string | null, webOrigin: string | null, headers?: readonly AccessHeader[], stamp: string | null = null, cert: CertChange = null): Promise<boolean> {
  const target = url && !sameServer(url, DEFAULT_CONVEX_URL) ? url : null;
  const refusal = target ? addRefusal(target) : null;
  if (refusal) {
    appAlert("Can't use that server", refusal);
    return false;
  }
  // What is written, in an order where each failure can be undone: the list
  // entry (the keys of the headers and the certificate hang on it), then the
  // headers, then the certificate last, whose own write leaves what it held when
  // it fails. A failure puts back what was written before it and says which step.
  let before: ServerStoreSnapshot;
  let headersBefore: string | null = null;
  try {
    before = snapshotServerStore();
    if (target && headers) headersBefore = snapshotAccessHeaders(target);
  } catch {
    appAlert(`Couldn't switch server`, 'The phone could not read its server list. Nothing was changed. Try again.');
    return false;
  }
  let step: 'address' | 'headers' | 'certificate' = 'address';
  try {
    await storeServer(target, webOrigin, stamp);
    step = 'headers';
    if (headers) await storeAccessHeaders(target, headers);
    step = 'certificate';
    storeClientCert(target, cert);
  } catch {
    // The headers first: their key is found through the list the next step puts back.
    let restored = true;
    const undo = (work: Promise<void>) => work.catch(() => { restored = false; });
    if (target && headers && step === 'certificate') await undo(restoreAccessHeaders(target, headersBefore));
    await undo(restoreServerStore(before));
    const what = step === 'certificate' ? 'the certificate' : step === 'headers' ? 'the access headers' : 'the address';
    appAlert(`Couldn't switch server`, restored
      ? `The phone could not save ${what}. Nothing was changed. Try again.`
      : `The phone could not save ${what}, and only part of the change was undone. Try again before you close the app.`);
    return false;
  }
  if (!sameServer(target ?? DEFAULT_CONVEX_URL, BOOT_SERVER.convexUrl)) dropPushPrefetch();
  // A document of the server being left must not stay over the one being switched to.
  // Loaded here so the boot path gains nothing static.
  try { require('./fileViewerConfig').closeFileViewerForSignOut(); } catch {}
  reloadApp();
  return true;
}

/** Takes a server that is not the active one off the list. Its certificate
 *  and access headers go first: they are stored under the list entry's key,
 *  which is gone after.
 *  Then its cache and pending-input files go (best effort: disk left behind
 *  never keeps a server listed), found by the ns the entry held. */
export async function removeServer(url: string): Promise<void> {
  const ns = nsOf(readServerList(), url, DEFAULT_CONVEX_URL);
  try {
    forgetClientCert(url);
    await storeAccessHeaders(url, null);
    forgetServer(url);
  } catch {
    appAlert("Couldn't remove the server", 'The phone could not save the list. Try again.');
    return;
  }
  // The files this run has open are its own server's, and a stand-in ns names none.
  if (ns !== null && ns !== BOOT_SERVER.ns && ns !== UNLISTED_CACHE_NS) await deleteCacheFiles(ns);
}

let stampRefresh: Promise<void> | null = null;

/** Asks the servers whose stamp matters who they are, and keeps the answer on
 *  their list entries: the one this launch is on (always, it may have changed)
 *  and any added server that never reported one (an install from before the
 *  stamp existed). The build's own server is asked only when the app is on it.
 *  Pushes and calls are matched on these. */
export function refreshServerStamps(): Promise<void> {
  stampRefresh ??= (async () => {
    const list = readServerList();
    const targets: Array<{ url: string; listUrl: string | null; headers: readonly AccessHeader[] }> = [
      { url: BOOT_SERVER.convexUrl, listUrl: BOOT_SERVER.custom ? BOOT_SERVER.convexUrl : null, headers: BOOT_ACCESS_HEADERS },
      ...list.servers
        .filter((s) => !s.stamp && !sameServer(s.url, BOOT_SERVER.convexUrl))
        .map((s) => ({ url: s.url, listUrl: s.url, headers: storedAccessHeaders(s.url) })),
    ];
    // The build's own server has no certificate; a listed one presents its own.
    await Promise.all(targets.map(async (t) => {
      try {
        const probe = await checkServer(t.url, t.headers, t.listUrl ? STORED_CERT : undefined);
        if (probe.ok && probe.info?.serverStamp) cacheServerStamp(t.listUrl, probe.info.serverStamp);
      } catch {}
    }));
  })().finally(() => { stampRefresh = null; });
  return stampRefresh;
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
  // Signed in is when the phone can be pushed to: keep the stamps current.
  useEffect(() => {
    if (isAuthenticated) void refreshServerStamps();
  }, [isAuthenticated]);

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

  // A certificate the server wants, or turned away, says so the same way.
  useEffect(() => {
    if (!BOOT_SERVER.custom) return;
    let lastNoticeAt = 0;
    return onClientCertRefused((kind) => {
      const now = Date.now();
      if (now - lastNoticeAt < DENIAL_NOTICE_MS) return;
      lastNoticeAt = now;
      showNotice(certRefusalMessage(BOOT_SERVER.convexUrl, kind));
    });
  }, []);

  useEffect(() => {
    if (!BOOT_SERVER.custom || !isAuthenticated) return;
    let cancelled = false;
    void checkServer(BOOT_SERVER.convexUrl, BOOT_ACCESS_HEADERS, STORED_CERT).then((probe) => {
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
