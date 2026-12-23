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
import { originOf } from './accessHeaders';
import { optionalNative } from './optionalNative';
import {
  CLIENT_CERT_KEY,
  type CertChange,
  type CertInfo,
  type CertRefusal,
  certRefusalWebSocket,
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
// one stored for a server is never read, let alone sent, for another. A server
// not in the list yet has none.
function certKeyFor(serverUrl: string): string | null {
  const ns = nsOf(readServerList(), serverUrl, DEFAULT_CONVEX_URL);
  return ns === null ? null : scopedKey(CLIENT_CERT_KEY, ns);
}

/** What the keychain holds for `serverUrl` now (for the sign-in form). */
export function storedClientCert(serverUrl: string): CertInfo | null {
  try {
    const key = certKeyFor(serverUrl);
    return key ? certNative()?.describe(key) ?? null : null;
  } catch {
    return null;
  }
}

/** Applies what the form decided to `serverUrl`, which must be in the list
 *  (storeServer adds it first): keeps a staged identity, removes the stored
 *  one, or leaves it. Another server's identity is never touched. Takes effect
 *  on the next launch. The build's own server never has one. */
export function storeClientCert(serverUrl: string | null, change: CertChange): void {
  if (!serverUrl || !change) return;
  const key = certKeyFor(serverUrl);
  const native = certNative();
  if (!key || !native) return;
  if (change.kind === 'set') native.keep(change.handle, key);
  else native.remove(key);
}

/** Removing a server removes its identity, as it removes its access headers. */
export function forgetClientCert(serverUrl: string): void {
  try {
    const key = certKeyFor(serverUrl);
    if (key) certNative()?.remove(key);
  } catch {}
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
export const BOOT_CLIENT_CERT: { armed: boolean; info: CertInfo | null } = armBootServer();

// Arms the boot server's origin before the first request, whether or not it
// holds an identity: without one, a server that asks for a certificate is still
// named as such. A server on http never gets a certificate.
function armBootServer(): { armed: boolean; info: CertInfo | null } {
  try {
    const origin = BOOT_SERVER.custom ? originOf(BOOT_SERVER.convexUrl) : null;
    const secure = !!origin?.startsWith('https://');
    const native = certNative();
    // The process outlives a reload of the JS, so a launch that arms nothing
    // says so, or the server before it keeps its identity.
    if (!origin || !secure || !native) {
      try { native?.arm('', null); } catch {}
      return { armed: false, info: null };
    }
    const key = certKeyFor(BOOT_SERVER.convexUrl);
    const found = native.arm(origin, key);
    return { armed: found.fetch && found.socket, info: key ? native.describe(key) : null };
  } catch {
    return { armed: false, info: null };
  }
}

function takeRefusal(): CertRefusal | null {
  try {
    return certNative()?.takeRefusal() ?? null;
  } catch {
    return null;
  }
}

/** `base` that names a certificate refusal from the boot server. */
export function withBootCertRefusal<F extends (input: any, init?: any) => Promise<Response>>(base: F): F {
  if (!BOOT_CLIENT_CERT.armed) return base;
  return withClientCertRefusal(base, { serverUrl: BOOT_SERVER.convexUrl, takeRefusal, onRefused: reportRefused });
}

/** The socket class that names a certificate refusal from the boot server. */
export function withBootCertSocket(Native: typeof WebSocket): typeof WebSocket {
  if (!BOOT_CLIENT_CERT.armed) return Native;
  return certRefusalWebSocket(Native, { serverUrl: BOOT_SERVER.convexUrl, takeRefusal, onRefused: reportRefused });
}

/** What a check of `serverUrl` in the form presents: the identity staged in the
 *  form, else the one stored for that server (unless the form removed it). */
export type CheckCert = { handle: string | null; keepStored: boolean };

/**
 * Arms `serverUrl`'s origin for one check with `cert`, and wraps `base` so a
 * refusal comes back as an error that names it. `done` disarms; the identity is
 * presented to that origin only while the check runs. Null when this binary
 * cannot present one, so the check runs as it always did.
 */
export function certLayerForCheck(serverUrl: string, cert: CheckCert): { wrap: <F extends (input: any, init?: any) => Promise<Response>>(base: F) => F; done: () => void } | null {
  const native = certNative();
  const origin = originOf(serverUrl);
  if (!native || !origin?.startsWith('https://')) return null;
  try {
    const key = cert.keepStored ? certKeyFor(serverUrl) : null;
    native.armCheck(origin, cert.handle, key);
    return {
      wrap: (base) => withClientCertRefusal(base, { serverUrl, takeRefusal }),
      done: () => { try { native.disarmCheck(origin); } catch {} },
    };
  } catch {
    return null;
  }
}
