// Sign-in tokens signed by the key service (docs/architecture/vault.md
// "Signing people in"). The library signs with JWT_PRIVATE_KEY, which is a
// setting and so sits in the database: whoever holds a copy could sign
// themselves in as anyone. With SIGN_IN_KEY_SOURCE=kms the token is signed by a
// KMS key instead, in the action, after the library's mutation has made the
// session.
//
// These tokens name their own issuer with its own key set
// (auth.config.ts), beside the library's. One shared set does not work: a token
// from before carries no key id, and the backend refuses one of those as soon
// as the set holds two keys, which would sign everybody out.
//
// Unset, the library signs as before: a deployment without a key service.
import { decodeBase64, encodeBase64 } from "@platform/crypto/base64";
import { DEFAULT_JWT_DURATION_MS } from "@platform/auth/convex";
import { signInIssuer } from "./httpPaths";
import { KeyServiceError, signRs256 } from "./keyService";

export const SIGN_IN_SOURCE_ENV = "SIGN_IN_KEY_SOURCE";
export const SIGN_IN_KEY_ENV = "SIGN_IN_KMS_KEY_ARN";
/** The public halves, as a key set. scripts/vault-kms-setup.sh writes it. */
export const SIGN_IN_JWKS_ENV = "SIGN_IN_JWKS";

/** What `store` hands its action: the library's tokens, and whom they are for. */
export type StoredTokens = { token: string; refreshToken: string; subject?: string };

/** Whether tokens are signed by the key service. A setting it does not know throws: a typo must not quietly keep the old key. */
export function signsWithKeyService(): boolean {
  const raw = process.env[SIGN_IN_SOURCE_ENV]?.trim();
  if (!raw) return false;
  if (raw === "kms") return true;
  throw new KeyServiceError("NotConfigured", `${SIGN_IN_SOURCE_ENV} is "${raw}": it takes kms or nothing`);
}

/** The published key set: empty until the keys are set. */
export const signInKeySet = () => process.env[SIGN_IN_JWKS_ENV]?.trim() || '{"keys":[]}';

const text = new TextEncoder();
const part = (value: unknown) => encodeBase64(text.encode(JSON.stringify(value)), "base64url");

const notPublished = () => new KeyServiceError("NotConfigured", `Signing in is not configured on this deployment: ${SIGN_IN_JWKS_ENV} does not hold the key that signs`);

/** Sign a token for `subject` (`<user>|<session>`). Checked against the published key first: one the backend would refuse must not replace one that works. */
export async function signInToken(subject: string, now = Date.now()): Promise<string> {
  const site = process.env.CONVEX_SITE_URL;
  if (!site) throw new KeyServiceError("NotConfigured", "Signing in is not configured on this deployment: CONVEX_SITE_URL is not set");
  const kid = process.env[SIGN_IN_KEY_ENV]?.trim().split("/").pop();
  if (!kid) throw new KeyServiceError("NotConfigured", `Signing in is not configured on this deployment: set ${SIGN_IN_KEY_ENV}`);
  let jwk: (JsonWebKey & { kid?: string }) | undefined;
  try {
    jwk = JSON.parse(signInKeySet()).keys.find((k: { kid?: string }) => k.kid === kid);
  } catch {}
  if (!jwk) throw notPublished();
  const iat = Math.floor(now / 1000);
  const claims = { sub: subject, iat, iss: signInIssuer(site), aud: "convex", exp: iat + Math.floor(DEFAULT_JWT_DURATION_MS / 1000) };
  const input = `${part({ alg: "RS256", typ: "JWT", kid })}.${part(claims)}`;
  const signature = (await signRs256(SIGN_IN_KEY_ENV, text.encode(input))) as Uint8Array<ArrayBuffer>;
  const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, rsa, false, ["verify"]);
  if (!(await crypto.subtle.verify(rsa, key, signature, text.encode(input)))) throw notPublished();
  return `${input}.${encodeBase64(signature, "base64url")}`;
}

/** Sign a token nobody can use (it ended in 1971), to learn whether signing works. */
export const trySigning = () => signInToken("check|check", 0);

/** Asked before a sign-in spends its code or starts its session. */
export async function readyToSignIn(): Promise<void> {
  if (signsWithKeyService()) await trySigning();
}

/** The pair a client gets, from what `store` answered. */
export async function finishTokens<T extends StoredTokens | null | undefined>(tokens: T): Promise<T extends null | undefined ? T : { token: string; refreshToken: string }> {
  if (!tokens) return tokens as any;
  const { subject, refreshToken } = tokens;
  if (!signsWithKeyService()) return { token: tokens.token, refreshToken } as any;
  if (!subject) throw new Error("store answered tokens without saying whom they are for");
  return { token: await signInToken(subject), refreshToken } as any;
}
