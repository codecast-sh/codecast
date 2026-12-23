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
  /** Deletes the .p12 and .pfx files an earlier run's picker left behind; the count. */
  cleanPicked(): number;
  /** Writes a staged identity to the keychain under `key`, in place. The handle stays valid. */
  keep(handle: string, key: string): CertInfo;
  /** What `key` holds, `{ locked: true }` when the keychain cannot be read now, or null. */
  describe(key: string): CertInfo | { locked: true } | null;
  /** Names (never values) of the access headers set for `origin` (an http or https origin, in the form originOf gives): a redirect that leaves it is handed on without them. Empty names remove the entry. Installs the redirect hook with the first name; true when it is in place. */
  guardHeaders(origin: string, names: string[]): boolean;
  remove(key: string): void;
  /** Arms the server this launch is on, and installs the hooks; call before its first request. An empty origin disarms. */
  arm(origin: string, key: string | null): CertSupport;
  /** One request in a session of its own that presents a staged identity, the one `key` holds, or none. Rejects with ERR_CERT_REQUIRED, ERR_CERT_REJECTED, ERR_KEYCHAIN_LOCKED or ERR_NETWORK. */
  check(options: CheckOptions): Promise<CheckResult>;
  /** Why a request to `origin` that began at `since` (ms) failed, once, when it was the certificate. */
  takeRefusal(origin: string, since: number): CertRefusal | null;
};

export const clientCertNative: ClientCertNative | null = requireOptionalNativeModule<ClientCertNative>('CodecastClientCert');
