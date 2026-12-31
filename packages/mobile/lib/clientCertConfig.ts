// The client certificate of the self-hosted server this phone talks to (the
// rules live in lib/clientCert): kept by the native module in the app's own
// keychain under the server's key, armed at boot for the server's exact origin,
// and wired into fetch, image loads and the live socket by the native hooks.
// Nothing is stored or sent on the build's own server, on Android, or on a
// binary built before the module existed (optionalNative then gives null and
// every function here answers as if there were no certificate).
//
// The identity is stored AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY (the native side):
// readable on a locked phone after its first unlock, and never restored from a
// backup onto another device. The notification service extension cannot present
// it: its prefetch runs in its own process and stays as it is.

import { Platform } from 'react-native';
import { BOOT_SERVER, DEFAULT_CONVEX_URL, readServerList } from './serverConfig';
import { nsOf, scopedKey } from './serverList';
import { sameServer } from './serverUrl';
import { originOf } from './accessHeaders';
import { optionalNative } from './optionalNative';
import {
  CLIENT_CERT_KEY,
  type CertChange,
  type CertDraft,
  type CertInfo,
  type CertRefusal,
  certRefusalOf,
  certRefusalWebSocket,
  nativeCheckFetch,
  withClientCertRefusal,
} from './clientCert';

type ClientCertNative = import('../modules/codecast-client-cert').ClientCertNative;

let loaded: { native: ClientCertNative | null } | null = null;

/** The native module, or null on Android and on a binary that lacks it. Loaded
 *  on first use, through optionalNative, so a missing module never throws. */
function certNative(): ClientCertNative | null {
  if (Platform.OS !== 'ios') return null;
  loaded ??= {
    native: optionalNative('CodecastClientCert', () => require('../modules/codecast-client-cert').clientCertNative as ClientCertNative | null),
  };
  return loaded.native;
}

/** Whether this binary can present a certificate for fetch, image loads and the
 *  socket. The certificate row shows only when it can: a half-working hook would
 *  save an identity that some requests then never present. */
export function clientCertSupported(): boolean {
  try {
    const found = certNative()?.support();
    return !!found?.fetch && !!found.socket;
  } catch {
    return false;
  }
}

// Each server's identity lives under its own key (lib/serverList scopedKey), so
// one stored for a server is not read for another. A server not in the list yet
// has none. A list's short name is not enough, though: a list that cannot be read
// builds it from the active address alone, and two addresses can share one
// (https://convex-a.example.com and https://convex.a-example.com). So the key
// ends in the server's origin, and saving one server's identity never writes
// over another's. The item also holds the origin it was kept for, and every
// read and removal names the origin it is for (the native side refuses an item
// of another one), which is what keeps one server's identity from being
// presented to another.
function certKeyFor(serverUrl: string): string | null {
  const ns = nsOf(readServerList(), serverUrl, DEFAULT_CONVEX_URL);
  const origin = originOf(serverUrl);
  return ns === null || !origin ? null : `${scopedKey(CLIENT_CERT_KEY, ns)}.${origin}`;
}

/** The keychain key and the origin of `serverUrl`'s identity; null when the
 *  server has no key (not listed) or no origin to keep one for. */
function certTargetFor(serverUrl: string): { key: string; origin: string } | null {
  const key = certKeyFor(serverUrl);
  const origin = originOf(serverUrl);
  return key && origin ? { key, origin } : null;
}

/** What the keychain holds for `serverUrl` now: the identity's description,
 *  'locked' when it cannot be read yet (the phone has not been unlocked since a
 *  restart), or null when there is none. The form must not show 'locked' as none. */
export function storedClientCertState(serverUrl: string): CertInfo | 'locked' | null {
  try {
    const target = certTargetFor(serverUrl);
    const found = target ? certNative()?.describe(target.key, target.origin) ?? null : null;
    if (found && 'locked' in found) return 'locked';
    return found;
  } catch {
    return null;
  }
}

/** The certificate row's starting state for `serverUrl`: what is stored, or
 *  that something is stored the keychain cannot read yet. */
export function storedCertDraft(serverUrl: string): CertDraft {
  const found = storedClientCertState(serverUrl);
  return { saved: found === 'locked' ? null : found, locked: found === 'locked', staged: null, removed: false };
}

/** The identity stored for `serverUrl`, or null when there is none or it cannot be read now. */
export function storedClientCert(serverUrl: string): CertInfo | null {
  const found = storedClientCertState(serverUrl);
  return found === 'locked' ? null : found;
}

/** Applies what the form decided to `serverUrl`, which must be in the list
 *  (storeServer adds it first): keeps a staged identity, removes the stored
 *  one, or leaves it. Another server's identity is never touched. Takes effect
 *  on the next launch. The build's own server never has one. */
export function storeClientCert(serverUrl: string | null, change: CertChange): void {
  if (!serverUrl || !change) return;
  const target = certTargetFor(serverUrl);
  const native = certNative();
  if (!target || !native) return;
  if (change.kind === 'set') native.keep(change.handle, target.key, target.origin);
  else native.remove(target.key, target.origin);
}

/** Removing a server removes its identity, as it removes its access headers.
 *  Throws when the keychain keeps it, so the server stays listed and can be
 *  removed again rather than leave a key behind that nothing names. */
export function forgetClientCert(serverUrl: string): void {
  const target = certTargetFor(serverUrl);
  if (target) certNative()?.remove(target.key, target.origin);
}

/** Opens the .p12 the picker copied to `uri` into memory (nothing is kept yet).
 *  Rejects with the native error, whose `code` names the refusal. */
export function stageClientCert(uri: string, passphrase: string): Promise<{ handle: string; info: CertInfo }> {
  const native = certNative();
  return native ? native.stage(uri, passphrase) : Promise.reject(new Error('no certificate support'));
}

export function discardStagedCert(handle: string): void {
  try { certNative()?.discard(handle); } catch {}
}

/** Deletes the picker's copy of the file: it holds a private key. */
export function discardPickedFile(uri: string): void {
  try { void certNative()?.discardFile(uri).catch(() => {}); } catch {}
}

// A refusal reported by any request; useServerHealth turns it into a notice.
type RefusalListener = (kind: CertRefusal) => void;
const refusalListeners = new Set<RefusalListener>();

export function onClientCertRefused(listener: RefusalListener): () => void {
  refusalListeners.add(listener);
  return () => refusalListeners.delete(listener);
}

function reportRefused(kind: CertRefusal) {
  for (const listener of refusalListeners) {
    try {
      listener(kind);
    } catch {}
  }
}

/** The identity state of this JS run's boot server. Changing it reloads the app. */
export const BOOT_CLIENT_CERT: { armed: boolean; info: CertInfo | null; held: boolean } = armBootServer();
cleanPickedFiles();

// A run that was killed at the passphrase prompt leaves the picker's copy of the
// file, which holds a private key, under any name the person's file had. The
// native side empties the tmp `*-Inbox` folders (and touches nothing else: not
// Caches/DocumentPicker, where chat attachments are uploaded from).
function cleanPickedFiles(): void {
  try { certNative()?.cleanPicked(); } catch {}
}

// Arms the boot server's origin before the first request, whether or not it
// holds an identity: without one, a server that asks for a certificate is still
// named as such. The app boots only on https servers, and the native side arms nothing else.
// `held` is true for an identity the keychain cannot read yet, too.
function armBootServer(): { armed: boolean; info: CertInfo | null; held: boolean } {
  try {
    const origin = BOOT_SERVER.custom ? originOf(BOOT_SERVER.convexUrl) : null;
    const native = certNative();
    // The process outlives a reload of the JS, so a launch that arms nothing
    // says so, or the server before it keeps its identity.
    if (!origin || !native) {
      try { native?.arm('', null); } catch {}
      return { armed: false, info: null, held: false };
    }
    const key = certKeyFor(BOOT_SERVER.convexUrl);
    const found = native.arm(origin, key);
    const described = key ? native.describe(key, origin) : null;
    return { armed: found.fetch && found.socket, info: described && !('locked' in described) ? described : null, held: described !== null };
  } catch {
    return { armed: false, info: null, held: false };
  }
}

function takeRefusal(origin: string, since: number): CertRefusal | null {
  try {
    return certNative()?.takeRefusal(origin, since) ?? null;
  } catch {
    return null;
  }
}

// A socket that failed before it opened, with no reason the native layer could
// give: a proxy that answers with nginx's 400 page says so only over HTTP. The
// same address is asked once as a plain request (which names a refusal and
// reports it as any request does), at most once a minute, and not again for five
// minutes after it failed some other way (offline, the server down).
const SOCKET_PROBE_EVERY_MS = 60_000;
const SOCKET_PROBE_BACKOFF_MS = 5 * 60_000;
let nextSocketProbeAt = 0;

function askOverFetch(socketUrl: string): void {
  const now = Date.now();
  if (now < nextSocketProbeAt) return;
  nextSocketProbeAt = now + SOCKET_PROBE_EVERY_MS;
  const url = socketUrl.replace(/^wss:/i, 'https:');
  if (!/^https:/i.test(url)) return;
  void globalThis.fetch(url, { method: 'GET' }).then(
    () => {},
    (err) => {
      if (!certRefusalOf(err)) nextSocketProbeAt = Date.now() + SOCKET_PROBE_BACKOFF_MS;
    },
  );
}

/** `base` that names a certificate refusal from the boot server. */
export function withBootCertRefusal<F extends (input: any, init?: any) => Promise<Response>>(base: F): F {
  if (!BOOT_CLIENT_CERT.armed) return base;
  return withClientCertRefusal(base, { serverUrl: BOOT_SERVER.convexUrl, takeRefusal, onRefused: reportRefused });
}

/** The socket class that names a certificate refusal from the boot server. */
export function withBootCertSocket(Native: typeof WebSocket): typeof WebSocket {
  if (!BOOT_CLIENT_CERT.armed) return Native;
  return certRefusalWebSocket(Native, { serverUrl: BOOT_SERVER.convexUrl, takeRefusal, onRefused: reportRefused, holdsCert: BOOT_CLIENT_CERT.held, onHandshakeFailed: askOverFetch });
}

/** What a check of `serverUrl` in the form presents: the identity staged in the
 *  form, else the one stored for that server (unless the form removed it). */
export type CheckCert = { handle: string | null; keepStored: boolean };

/**
 * The fetch for one check of `serverUrl` that presents `cert`: the staged
 * identity, else the one stored for that server, else none. It runs in a session
 * of its own inside the module (nothing an open connection, a resumed TLS
 * session or the app's own requests hold can stand in), and presents the
 * identity to that origin only. Null for the build's own server, an address that
 * is not https and a binary without the module, so the check runs as it always did.
 */
export function certLayerForCheck(serverUrl: string, cert: CheckCert): { wrap: (base: typeof fetch) => typeof fetch } | null {
  const native = certNative();
  const origin = originOf(serverUrl);
  if (!native || !origin?.startsWith('https://') || sameServer(serverUrl, DEFAULT_CONVEX_URL)) return null;
  const key = cert.keepStored ? certKeyFor(serverUrl) : null;
  return {
    wrap: (base) => nativeCheckFetch((options) => native.check(options), { serverUrl, handle: cert.handle, key, timeoutMs: CHECK_TIMEOUT_MS, passthrough: base }) as typeof fetch,
  };
}

const CHECK_TIMEOUT_MS = 10_000;
