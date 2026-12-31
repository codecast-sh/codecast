import { hmac } from '@noble/hashes/hmac';
import { sha1 } from '@noble/hashes/legacy';
import { sha256, sha512 } from '@noble/hashes/sha2';
import { totp } from '@codecast/shared/contracts/secrets';

// Hermes has no SubtleCrypto. Keep parsing, counter and truncation shared with web.
const hashes = { 'SHA-1': sha1, 'SHA-256': sha256, 'SHA-512': sha512 };

export function vaultOtp(seed: string, atMs = Date.now()) {
  return totp(seed, atMs, async (key, message, algorithm) =>
    new Uint8Array(hmac(hashes[algorithm], key, message)));
}
