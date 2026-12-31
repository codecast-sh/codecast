// JS face of the client certificate module (ios/CodecastClientCertModule.swift).
//
// Never imported statically: lib/clientCertConfig loads this through
// optionalNative, so a binary built before the module existed has no certificate
// row and nothing else changes (see the guarded-native-require rule).

import { requireOptionalNativeModule } from 'expo';
import type { CertInfo, CertRefusal, CheckOptions, CheckResult } from '../../lib/clientCert';

/** The hooks this binary carries: fetch and image loads, and the live socket. */
export type CertSupport = { fetch: boolean; socket: boolean };

export type ClientCertNative = {
  /** Whether each hook could be installed. Only looks: nothing is installed. */
  support(): CertSupport;
  /** What is installed now (a diagnostic): `redirect` is the access header redirect guard, which goes in with the first named header. */
  hooksInstalled(): CertSupport & { redirect?: boolean };
  /** Opens the .p12 at `uri` into memory. Rejects with a code (ERR_WRONG_PASSPHRASE, ERR_NOT_P12, ERR_NO_KEY, ERR_NO_CERT, ERR_UNSUPPORTED_P12, ERR_UNREADABLE). */
  stage(uri: string, passphrase: string): Promise<{ handle: string; info: CertInfo }>;
  discard(handle: string): void;
  /** Deletes a file the picker made (a copy in its own folders only). */
  discardFile(uri: string): Promise<void>;
  /** Empties the picker's tmp `*-Inbox` folders of what an earlier run left there, whatever it is named; the count. */
  cleanPicked(): number;
  /** Writes a staged identity to the keychain under `key`, kept for `origin` (an https origin), in place. The handle stays valid. */
  keep(handle: string, key: string, origin: string): CertInfo;
  /** What `key` holds for `origin`, `{ locked: true }` when the keychain cannot be read now, or null. An item kept for another origin (or for none) is not this server's: null. */
  describe(key: string, origin: string): CertInfo | { locked: true } | null;
  /** Forgets what `key` holds for `origin`; an item kept for another origin stays. */
  remove(key: string, origin: string): void;
  /** Names (never values) of the access headers set for `origin` (an http or https origin, in the form originOf gives): a redirect that leaves it is handed on without them. Empty names remove the entry. Installs the redirect hook with the first name; true when it is in place. */
  guardHeaders(origin: string, names: string[]): boolean;
  /** Arms the server this launch is on, and installs the hooks; call before its first request. An empty origin disarms. */
  arm(origin: string, key: string | null): CertSupport;
  /** One request in a session of its own that presents a staged identity, the one `key` holds, or none. Rejects with ERR_CERT_REQUIRED, ERR_CERT_REJECTED, ERR_KEYCHAIN_LOCKED or ERR_NETWORK. */
  check(options: CheckOptions): Promise<CheckResult>;
  /** Why a request to `origin` that began at `since` (ms) failed, once, when it was the certificate. */
  takeRefusal(origin: string, since: number): CertRefusal | null;
};

export const clientCertNative: ClientCertNative | null = requireOptionalNativeModule<ClientCertNative>('CodecastClientCert');
