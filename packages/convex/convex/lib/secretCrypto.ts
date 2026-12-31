// How a Vault value is sealed and digested (docs/architecture/vault.md
// "Encryption and where values travel"): for its workspace and its secret,
// through lib/sealed.ts. Until VAULT_KEY_SOURCE is set, and for values written
// before it, under the deployment's connection key with the workspace in the
// derivation.
import type { SecretKind, SecretPayload } from "@codecast/shared/contracts/secrets";
import { encryptRefreshToken } from "../googleOAuth";
import { connectionKey, connectionSecretsKey, decryptUnderConnectionKeys, previousConnectionKey } from "../tokenConnectors";
import { envDigest, keySource, openOr, sealOr, workspaceDigest, type KeyCtx, type Place } from "./sealed";
import { digestInput, valueDigest } from "./secretDigest";

/** What a workspace's older ciphertexts are derived for. */
export const secretHkdfInfo = (workspace: string) => `codecast-secret-v1:${workspace}`;

/** The row name a secret's values are sealed for: its own id, or the one chosen before its row existed. */
export const sealRowOf = (secret: { _id: unknown; seal_id?: string }): string => secret.seal_id ?? String(secret._id);

/** Where a secret's values live, current and kept alike, whichever table holds the ciphertext. */
export const secretPlace = (workspace: string, sealRow: string): Place => ({ scope: workspace, table: "secrets", row: sealRow, field: "value" });

/** What a digest is taken over: the kind with the value, so a key and a file never match. */
export function digestText(kind: SecretKind, payload: SecretPayload): string | null {
  const input = digestInput(kind, payload);
  return input === null ? null : `${kind}:${input}`;
}

/** The digest stored with a value, or undefined for a kind that has none. */
export async function secretDigestOf(ctx: KeyCtx, kind: SecretKind, payload: SecretPayload, workspace: string): Promise<string | undefined> {
  const input = digestText(kind, payload);
  if (input === null) return undefined;
  return (await workspaceDigest(ctx, input, workspace)) ?? (await valueDigest(kind, payload, connectionKey("Vault")));
}

/** Alternate deployment-key digests for comparison only. For an exposed KMS digest, secrets.ts compares the payload before clearing exposure. */
export async function otherDigestsOf(kind: SecretKind, payload: SecretPayload, workspace: string): Promise<string[]> {
  const input = digestText(kind, payload);
  const key = connectionSecretsKey();
  if (input === null || !key) return [];
  const source = keySource();
  const previous = previousConnectionKey(key);
  const out: (string | undefined)[] = [];
  if (source !== "legacy") out.push(await valueDigest(kind, payload, key));
  if (source !== "env") out.push(await envDigest(key, input, workspace));
  if (previous) out.push(await valueDigest(kind, payload, previous), await envDigest(previous, input, workspace));
  return out.filter((d): d is string => !!d);
}

/** Seal a payload for a secret (`sealRow`: sealRowOf, or the id a new row will carry as seal_id). */
export async function encryptSecret(ctx: KeyCtx, payload: SecretPayload, workspace: string, sealRow: string): Promise<string> {
  const json = JSON.stringify(payload);
  return sealOr(ctx, json, secretPlace(workspace, sealRow), () => encryptRefreshToken(json, connectionKey("Vault"), secretHkdfInfo(workspace)));
}

/** The payload, or null when the ciphertext is not this secret's (or its key is gone). Throws KeyServiceError when the key service gave no answer. */
export async function decryptSecret(enc: string, workspace: string, sealRow: string): Promise<SecretPayload | null> {
  const json = await openOr(enc, secretPlace(workspace, sealRow), () => decryptUnderConnectionKeys(enc, secretHkdfInfo(workspace)));
  return json === null ? null : JSON.parse(json);
}
