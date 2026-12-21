// A keyed hash of a secret's value (docs/architecture/vault.md "Same value"),
// stored beside the ciphertext so the Vault can say "this is already saved as
// stripe-test" without decrypting anything. Keyed by the deployment key, so a
// digest read out of the database tells nothing about the value. A sign-in
// has none: its cookies change on every use.
import type { FilePayload, KeyPayload, LoginPayload, SecretKind, SecretPayload } from "@codecast/shared/contracts/secrets";

const DIGEST_PREFIX = "codecast-vault-digest-v1:";
const text = new TextEncoder();

/** What two secrets must share to hold the same value: a key's value, a login's username and password, a file's content. */
export function digestInput(kind: SecretKind, payload: SecretPayload): string | null {
  if (kind === "key") return (payload as KeyPayload).value?.trim() || null;
  if (kind === "login") {
    const p = payload as LoginPayload;
    return p.password ? `${(p.username ?? "").trim()}\n${p.password}` : null;
  }
  if (kind === "file") return (payload as FilePayload).content || null;
  return null;
}

export async function valueDigest(kind: SecretKind, payload: SecretPayload, deploymentKey: string): Promise<string | undefined> {
  const input = digestInput(kind, payload);
  if (!input) return undefined;
  const key = await crypto.subtle.importKey("raw", text.encode(DIGEST_PREFIX + deploymentKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode(`${kind}:${input}`)));
  return Array.from(sig.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}
