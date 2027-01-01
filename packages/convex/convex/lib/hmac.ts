// HMAC-SHA256 and the constant-time compare that verifying one needs, over
// @platform/crypto (the one implementation Stripe, Slack, Google, Linear,
// Sentry and AWS request signing share). These wrappers keep the ArrayBuffer
// key shape AWS signing chains through, the hex-string compare webhook checks
// call, and the signed OAuth `state` both connectors carry through consent.
import { encodeHex, timingSafeEqual } from "@platform/crypto/hex";
import { hmac_sha256, hmacSha256Hex } from "@platform/crypto/hmac_sha256";
import { encodeUTF8 } from "@platform/crypto/text";

export { hmacSha256Hex };

export const hex = (bytes: ArrayBuffer) => encodeHex(new Uint8Array(bytes));

export async function hmacSha256(key: ArrayBuffer, value: string): Promise<ArrayBuffer> {
  return (await hmac_sha256(new Uint8Array(key), encodeUTF8(value))).buffer as ArrayBuffer;
}

/** Constant-time hex-string compare, so a signature check can't be timing-probed. */
export const timingSafeEqualHex = timingSafeEqual;

/**
 * Whether `signature` is `prefix` and the hex HMAC-SHA256 of `message` under
 * `secret`, or under `previous` while the secret is being replaced
 * (lib/previousSecret). Without a `secret` nothing matches, `previous` or not.
 */
export async function signedUnder(message: string, signature: string, secret: string | null | undefined, previous?: string | null, prefix = ""): Promise<boolean> {
  if (!secret) return false;
  if (timingSafeEqual(signature, prefix + (await hmacSha256Hex(secret, message)))) return true;
  return !!previous && timingSafeEqual(signature, prefix + (await hmacSha256Hex(previous, message)));
}

/**
 * Whether `signature` is the lowercase hex HMAC-SHA256 of the raw `body`
 * under `secret`, the scheme Linear and Sentry webhooks use. Fails closed: no
 * secret or no signature is never a match. A sender's uppercase hex is
 * folded, since the digest is the same either way.
 */
export async function verifyHmacHex(body: string, signature: string | null | undefined, secret: string | null | undefined, previous?: string | null): Promise<boolean> {
  if (!secret || !signature) return false;
  return signedUnder(body, signature.trim().toLowerCase(), secret, previous);
}

export type GithubSignatureVerdict = "ok" | "no_secret" | "no_signature" | "bad_signature";

/**
 * The one GitHub webhook signature check (`X-Hub-Signature-256`, "sha256=" plus
 * the hex HMAC of the raw body): the adapter and both GitHub routes call it, so
 * they cannot disagree. Fails closed, and judges in this order: no secret, no
 * signature, then the compare. Each caller words its own response.
 */
export async function verifyGithubSignature(
  secret: string | null | undefined,
  rawBody: string,
  signature: string | null | undefined,
  previous?: string | null,
): Promise<GithubSignatureVerdict> {
  if (!secret) return "no_secret";
  if (!signature) return "no_signature";
  return (await signedUnder(rawBody, signature, secret, previous, "sha256=")) ? "ok" : "bad_signature";
}

// ── OAuth state ─────────────────────────────────────────────────────────────
// An install or connect `state` names who the grant binds to, so it must be
// tamper-proof: `<base64 json>.<hex hmac>` under the app's client secret, with
// a `ts` checked on the callback so a leaked state expires.

/** The default life of a signed state: long enough for a consent screen. */
export const STATE_MAX_AGE_MS = 5 * 60_000;

export async function signStateWith(secret: string, payload: Record<string, unknown>): Promise<string> {
  const body = btoa(JSON.stringify(payload));
  return `${body}.${await hmacSha256Hex(secret, body)}`;
}

/** The payload of a state `signStateWith` made under `secret`, or null when
 *  the signature does not match, the payload is not JSON, or its `ts` is
 *  missing or older than `maxAgeMs`. An empty secret verifies nothing, since
 *  anyone could sign under it. */
export async function verifyStateWith(secret: string, state: string, maxAgeMs = STATE_MAX_AGE_MS): Promise<Record<string, any> | null> {
  if (!secret) return null;
  const dot = state.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = state.slice(0, dot);
  if (!timingSafeEqual(state.slice(dot + 1), await hmacSha256Hex(secret, body))) return null;
  try {
    const payload = JSON.parse(atob(body));
    // A state with no numeric ts would never expire, defeating the replay window.
    if (typeof payload.ts !== "number" || Date.now() - payload.ts > maxAgeMs) return null;
    return payload;
  } catch {
    return null;
  }
}
