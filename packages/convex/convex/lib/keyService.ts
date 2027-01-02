// The key service that holds the Vault's master key (docs/architecture/vault.md
// "Encryption and where values travel"): AWS KMS. The master key never leaves it. This backend asks it
// for a new data key (which comes back twice, plain and wrapped) and to unwrap
// one; only the wrapped form is ever stored.
//
// Each request names the workspace as KMS's encryption context, so a wrapped
// key opens only for the workspace it was made for, and each unwrap is in
// CloudTrail under that name.
//
// Two more KMS keys only sign, for the same credential: one signs sign-in
// tokens (lib/signInTokens.ts), the other is the GitHub App's
// (lib/githubAppToken.ts).
//
// Only an action can call it: queries and mutations have no network.
// A leaf module with no Convex imports. Nothing here logs or throws a key.
import { decodeBase64, encodeBase64 } from "@platform/crypto/base64";
import { amzTimestamp, sha256Hex, sigV4Signature } from "./awsSigV4";

export const KMS_KEY_ENV = "VAULT_KMS_KEY_ARN";
/** The master key being replaced: read under, never written under. */
export const KMS_PREVIOUS_KEY_ENV = "VAULT_KMS_KEY_ARN_PREVIOUS";
const ACCESS_KEY_ENV = "VAULT_KMS_ACCESS_KEY_ID";
const SECRET_KEY_ENV = "VAULT_KMS_SECRET_ACCESS_KEY";

const KEY_ARN = /^arn:aws:kms:([a-z]{2}(?:-[a-z]+)+-\d):\d{12}:key\/((?:mrk-)?[0-9a-f-]{32,36})$/;
const TIMEOUT_MS = 4_000;
const ATTEMPTS = 3;

/** The key service could not be used, so nothing was stored or opened. Its message is written for the person waiting and names no key, value or workspace. */
export class KeyServiceError extends Error {
  constructor(readonly code: string, message = "The Vault's key service did not answer, so nothing was saved or opened. Try again in a minute.") {
    super(message);
    this.name = "KeyServiceError";
  }
}

/** An action's answer when the key service cannot be used: its sentence as `{ error }`, the way every other refusal reaches the caller. */
export async function orKeyServiceError<T>(work: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof KeyServiceError) return { error: error.message };
    throw error;
  }
}

const notConfigured = (what: string) => new KeyServiceError("NotConfigured", `The Vault's key service is not configured on this deployment: ${what}`);

type MasterKey = { arn: string; region: string; id: string };

function masterKey(env: string): MasterKey | null {
  const arn = process.env[env]?.trim();
  if (!arn) return null;
  const m = KEY_ARN.exec(arn);
  if (!m) throw notConfigured(`${env} is not a KMS key ARN`);
  return { arn, region: m[1], id: m[2] };
}

/** The master key new data keys are made under. Its id is stored in every sealed value. */
export function currentMasterKey(): MasterKey {
  const key = masterKey(KMS_KEY_ENV);
  if (!key) throw notConfigured(`set ${KMS_KEY_ENV}`);
  return key;
}

function masterKeyById(id: string): MasterKey {
  for (const env of [KMS_KEY_ENV, KMS_PREVIOUS_KEY_ENV]) {
    const key = masterKey(env);
    if (key?.id === id) return key;
  }
  throw notConfigured(`a stored value needs master key ${id}: set it as ${KMS_KEY_ENV} or ${KMS_PREVIOUS_KEY_ENV}`);
}

// The answers that say this wrapped key is not one this workspace may open. Every other failure is the service's or the setup's.
const REFUSED = new Set(["InvalidCiphertextException", "IncorrectKeyException"]);

async function call(key: MasterKey, action: "GenerateDataKey" | "Decrypt" | "Sign", request: Record<string, unknown>): Promise<Record<string, any> | null> {
  const accessKeyId = process.env[ACCESS_KEY_ENV]?.trim();
  const secretAccessKey = process.env[SECRET_KEY_ENV]?.trim();
  if (!accessKeyId || !secretAccessKey) throw notConfigured(`set ${ACCESS_KEY_ENV} and ${SECRET_KEY_ENV}`);
  const host = `kms.${key.region}.amazonaws.com`;
  const body = JSON.stringify({ KeyId: key.arn, ...request });
  const target = `TrentService.${action}`;
  const type = "application/x-amz-json-1.1";
  let code = "NoAnswer";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    // Signed again each time: a signature carries its own time.
    const timestamp = amzTimestamp(new Date());
    const date = timestamp.slice(0, 8);
    const signed = "content-type;host;x-amz-date;x-amz-target";
    const canonical = ["POST", "/", "", `content-type:${type}`, `host:${host}`, `x-amz-date:${timestamp}`, `x-amz-target:${target}`, "", signed, await sha256Hex(body)].join("\n");
    const scope = `${date}/${key.region}/kms/aws4_request`;
    const signature = await sigV4Signature(secretAccessKey, date, key.region, "kms", ["AWS4-HMAC-SHA256", timestamp, scope, await sha256Hex(canonical)].join("\n"));
    try {
      const res = await fetch(`https://${host}/`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": type,
          "X-Amz-Date": timestamp,
          "X-Amz-Target": target,
          Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const answer: any = await res.json().catch(() => null);
      if (res.ok && answer) return answer;
      code = String(answer?.__type ?? `HTTP ${res.status}`).split("#").pop()!.replace(/[^A-Za-z0-9 ]/g, "").slice(0, 60);
      if (REFUSED.has(code)) return null;
      if (res.status < 500 && !/Throttling|LimitExceeded|TooManyRequests/.test(code)) break; // asking again changes nothing
    } catch {
      code = "NoAnswer";
    }
    if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
  }
  console.error(`[vault] key service ${action}: ${code}`);
  throw new KeyServiceError(code);
}

/** An RS256 signature made by the KMS key `env` names, or a KeyServiceError. */
export async function signRs256(env: string, bytes: Uint8Array): Promise<Uint8Array> {
  const key = masterKey(env);
  if (!key) throw notConfigured(`set ${env}`);
  const got = await call(key, "Sign", { Message: encodeBase64(bytes), MessageType: "RAW", SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256" });
  if (typeof got?.Signature !== "string") throw new KeyServiceError("BadAnswer");
  try {
    return decodeBase64(got.Signature);
  } catch {
    throw new KeyServiceError("BadAnswer");
  }
}

const jwtPart = (value: unknown) => encodeBase64(new TextEncoder().encode(JSON.stringify(value)), "base64url");

/** What an RS256 JWT's signature is made over. */
export const jwtInput = (claims: object, kid?: string) => `${jwtPart({ alg: "RS256", typ: "JWT", ...(kid ? { kid } : {}) })}.${jwtPart(claims)}`;

const contextOf = (scope: string, purpose: string) => ({ app: "codecast", workspace: scope, purpose });

/** What a data key is for. The purpose is in its encryption context too, so one never opens as the other. */
export type KeyPurpose = "value" | "digest";
export type WrappedKey = { master: string; wrapped: string };

/** A new 256-bit data key for one workspace, plain (for this call) and wrapped (to store). */
export async function newDataKey(scope: string, purpose: KeyPurpose): Promise<WrappedKey & { plain: Uint8Array }> {
  const key = currentMasterKey();
  const got = await call(key, "GenerateDataKey", { KeySpec: "AES_256", EncryptionContext: contextOf(scope, purpose) });
  if (typeof got?.Plaintext !== "string" || typeof got.CiphertextBlob !== "string") throw new KeyServiceError("BadAnswer");
  const plain = decodeBase64(got.Plaintext);
  if (plain.length !== 32) throw new KeyServiceError("BadAnswer");
  return { plain, master: key.id, wrapped: encodeBase64(decodeBase64(got.CiphertextBlob), "base64url") };
}

/** A wrapped data key opened again, or null when it was not made for this workspace and purpose. */
export async function unwrapDataKey(key: WrappedKey, scope: string, purpose: KeyPurpose): Promise<Uint8Array | null> {
  const got = await call(masterKeyById(key.master), "Decrypt", {
    CiphertextBlob: encodeBase64(decodeBase64(key.wrapped, "base64url")),
    EncryptionContext: contextOf(scope, purpose),
    EncryptionAlgorithm: "SYMMETRIC_DEFAULT",
  });
  if (!got) return null;
  if (typeof got.Plaintext !== "string") throw new KeyServiceError("BadAnswer");
  return decodeBase64(got.Plaintext);
}

/** Whether a host is the key service: the backend's own requests to it carry a signature, and no request someone else shapes may go there from our address (lib/guardedFetch). */
export function isKeyServiceHost(host: string): boolean {
  return /(^|\.)kms(-fips)?[.-]/.test(host) && /\.(amazonaws\.com(\.cn)?|api\.aws|amazonaws\.eu)$/.test(host);
}
