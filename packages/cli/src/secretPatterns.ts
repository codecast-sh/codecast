// Patterns that mean a file holds a live credential, shared by the cloud
// mirror (cloud/mirror) and `cast ship checkout` (land/shipCheckout.ts).
// Only the unambiguous ones live here: a private key block, a vendor token
// with its prefix, a file named like a credential store.
import * as path from "node:path";
import { VENDOR_TOKEN_RE } from "@codecast/shared/contracts/secretShapes";

export const PRIVATE_KEY_RE = /^\s*-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/m;
// The vendor tokens are transcript redaction's own shapes (shared/contracts/secretShapes.ts).
export { VENDOR_TOKEN_RE };
const CREDENTIAL_FILE_NAMES = ["auth.json", ".credentials.json", "oauth_creds.json", "google_accounts.json", "hosts.yml", ".netrc", ".npmrc", ".pgpass", "pass.txt", "passwords.txt", "passwords.csv"];

/** Keys, token files and stores by name, `*` within one name: what the mirror, a cloud start (cloud/mirror/discovery.ts) and a snapshot (snapshotFiles.ts) leave where it is. */
export const CREDENTIAL_NAME_PATTERNS: readonly string[] = [
  ".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".npmrc", ".pgpass", ".git-credentials", ".credentials.json", "auth.json", "oauth_creds.json", "hosts.yml",
  ".env*", "*.pem", "*.key", "*.p8", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "*.keychain", "*.keychain-db",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ecdsa_sk", "id_ed25519_sk", "credentials*.json", "auth.json.*", "pass.txt", "passwords.txt", "passwords.csv", "*.1password",
];

/** A path named like a credential store: .env files, keys, token files. */
export function isCredentialFilePath(rel: string): boolean {
  return /(?:^|\/)\.env(?:\.[^/]*)?$/.test(rel)
    || /\.(?:pem|key|p8|p12|pfx|der|jks|keystore|kdbx|1password|keychain(?:-db)?)$/i.test(rel)
    || CREDENTIAL_FILE_NAMES.includes(path.posix.basename(rel).toLowerCase());
}

const KEY_WORDS = "(?:api[-_]?key|key|token|secret|passw(?:or)?d|credential)s?";
const KEY_FILE_NAME_RE = new RegExp(`^\\.?(?:(?:[\\w.-]+[-_.])?${KEY_WORDS}|(?:(?:api|access|auth|private|client|secret)[-_]?)?${KEY_WORDS}\\.txt)$`, "i");

/** A file called just `key`, `token`, `api-key` or `secret.txt`, as tools that read ~/.config/<tool>/key name it. By its name alone, wherever it lies. */
export function isKeyFileName(file: string): boolean {
  return KEY_FILE_NAME_RE.test(path.posix.basename(file));
}

// A folder set aside for secrets, wherever it lies: an agent's, a skill's or a project's may hold a credential as well as
// ~/.secrets. A skill or a source folder of such a name stays behind too, is named, and travels by its files' exact paths.
// Exact folder names only: `design-tokens` or `secrets.d` is not covered. A path rule, not complete credential detection.
const KEY_FOLDER_RE = /(?:^|\/)\.?(?:secrets?|credentials?|tokens?|keys)\//i;

/** A key by its home-relative path: named like one, or in a folder set aside for secrets, whatever its own name. */
export function isKeyPath(homeRel: string): boolean {
  return isKeyFileName(homeRel) || KEY_FOLDER_RE.test(homeRel);
}

/** A vendor-shaped token written by hand for a test or a doc: an alphabet run, a repeated character, a placeholder word. */
export function isPlaceholderToken(token: string): boolean {
  const t = token.toLowerCase();
  return /abcdefgh|bcdefghi|01234567|12345678|(.)\1{5,}/.test(t) || /fake|example|dummy|redacted|placeholder|test|sample|your|xxxx|changeme/.test(t);
}

/** The first vendor token in `text` that looks live, or null. */
export function liveVendorToken(text: string): string | null {
  for (const m of text.matchAll(new RegExp(VENDOR_TOKEN_RE.source, "g"))) {
    if (!isPlaceholderToken(m[0])) return m[0];
  }
  return null;
}
