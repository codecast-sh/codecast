// How a Vault value is encrypted and digested: under the deployment's
// connection key, with its workspace in the derivation (docs/architecture/vault.md
// "Encryption and where values travel").
import type { SecretKind, SecretPayload } from "@codecast/shared/contracts/secrets";
import { encryptRefreshToken } from "../googleOAuth";
import { connectionKey, decryptUnderConnectionKeys, previousConnectionKey } from "../tokenConnectors";
import { valueDigest } from "./secretDigest";

/** What a workspace's ciphertexts are derived for. */
export const secretHkdfInfo = (workspace: string) => `codecast-secret-v1:${workspace}`;

const deploymentKey = () => connectionKey("Vault");
export const secretDigestOf = (kind: SecretKind, payload: SecretPayload) => valueDigest(kind, payload, deploymentKey());
/** The same value's digest under the previous key, while the key is being replaced: a stored digest may still be that one, so every comparison takes both. */
export async function previousDigestOf(kind: SecretKind, payload: SecretPayload): Promise<string | undefined> {
  const previous = previousConnectionKey(deploymentKey());
  return previous ? await valueDigest(kind, payload, previous) : undefined;
}

export async function encryptSecret(payload: SecretPayload, workspace: string): Promise<string> {
  return encryptRefreshToken(JSON.stringify(payload), deploymentKey(), secretHkdfInfo(workspace));
}

/** The payload, or null when the ciphertext does not belong to this workspace (or the key changed). */
export async function decryptSecret(enc: string, workspace: string): Promise<SecretPayload | null> {
  const json = await decryptUnderConnectionKeys(enc, deploymentKey(), secretHkdfInfo(workspace));
  return json === null ? null : JSON.parse(json);
}
