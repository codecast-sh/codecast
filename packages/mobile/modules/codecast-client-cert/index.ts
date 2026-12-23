// JS face of the client certificate module (ios/CodecastClientCertModule.swift).
//
// Never imported statically: lib/clientCertConfig loads this through
// optionalNative, so a binary built before the module existed has no certificate
// row and nothing else changes (see the guarded-native-require rule).

import { requireOptionalNativeModule } from 'expo';
import type { CertInfo, CertRefusal } from '../../lib/clientCert';

/** The hooks this binary carries: fetch and image loads, and the live socket. */
export type CertSupport = { fetch: boolean; socket: boolean };

export type ClientCertNative = {
  support(): CertSupport;
  /** Opens the .p12 at `uri` into memory. Rejects with a code (ERR_WRONG_PASSPHRASE, ERR_NOT_P12, ERR_NO_KEY, ERR_NO_CERT, ERR_UNREADABLE). */
  stage(uri: string, passphrase: string): Promise<{ handle: string; info: CertInfo }>;
  discard(handle: string): void;
  /** Deletes the picked file when it is a copy in the app's cache. */
  discardFile(uri: string): Promise<void>;
  /** Writes a staged identity to the keychain under `key`. */
  keep(handle: string, key: string): CertInfo;
  describe(key: string): CertInfo | null;
  remove(key: string): void;
  /** Arms the server this launch is on; call before its first request. */
  arm(origin: string, key: string | null): CertSupport;
  /** Arms `origin` for the form's check with a staged identity, the one `key` holds, or none. */
  armCheck(origin: string, handle: string | null, key: string | null): void;
  disarmCheck(origin: string): void;
  /** Why the last request to an armed origin failed, once, when it was the certificate. */
  takeRefusal(): CertRefusal | null;
};

export const clientCertNative: ClientCertNative | null = requireOptionalNativeModule<ClientCertNative>('CodecastClientCert');
