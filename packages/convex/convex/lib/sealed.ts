// A credential as it is stored: sealed for one workspace and one place
// (docs/architecture/vault.md "Encryption and where values travel"). Every secret this backend keeps
// goes through `seal` and `openSealed`: Vault values, shared MCP server keys, mod
// secrets, token connections, webhook secrets, and the Slack, GitHub and OAuth
// tokens.
//
//   k1.<head>.<wrapped key>.<iv>.<ciphertext>   under a workspace data key only the key service can unwrap
//   e1.<head>.<iv>.<ciphertext>                 under CONNECTION_SECRETS_KEY, for a deployment without a key service
//
// The head names the master key and the place (workspace, table, row, field).
// It is the cipher's associated data, wrapped key included, so a sealed value
// moved to another row, field or workspace no longer opens. The value carries
// its own wrapped key, so opening one needs no database read and works
// wherever a stored token is finally used.
//
// VAULT_KEY_SOURCE says what new values are written as: `kms`, `env`, or unset
// for the format before this one. Reads take all three, whatever it says.
import { decodeBase64, encodeBase64 } from "@platform/crypto/base64";
import { isSealed, SELECTED } from "./sealedPlaces";
import { internal } from "../_generated/api";
import { hmacSha256Hex } from "./hmac";
import { currentMasterKey, KeyServiceError, newDataKey, unwrapDataKey, type KeyPurpose, type WrappedKey } from "./keyService";

export const KEY_SOURCE_ENV = "VAULT_KEY_SOURCE";
export type KeySource = "kms" | "env" | "legacy";

/** Where a sealed value lives. `scope` is the workspace key (`team:…`, `user:…`), or the outside account a token belongs to. */
export type Place = { scope: string; table: string; row: string; field: string };

/** Previews read existing keys with runMutation set to null. A null context (a sign-in callback) makes a key for that one value. */
export type KeyCtx = { runQuery: (ref: any, args: any) => Promise<any>; runMutation: ((ref: any, args: any) => Promise<any>) | null } | null;

/** What new values are written as. A setting it does not know throws: a typo must not quietly keep the old way. */
export function keySource(): KeySource {
  const raw = process.env[KEY_SOURCE_ENV]?.trim();
  if (!raw) return "legacy";
  if (raw === "kms" || raw === "env") return raw;
  throw new KeyServiceError("NotConfigured", `${KEY_SOURCE_ENV} is "${raw}": it takes kms, env or nothing`);
}

const text = new TextEncoder();
const AES = "AES-GCM";
const b64 = (bytes: Uint8Array) => encodeBase64(bytes, "base64url");
const unb64 = (s: string) => decodeBase64(s, "base64url") as Uint8Array<ArrayBuffer>;

export { isSealed };

const headOf = (master: string, p: Place) => b64(text.encode(JSON.stringify([master, p.scope, p.table, p.row, p.field])));

function readHead(head: string): { master: string; place: Place } | null {
  try {
    const parts = JSON.parse(new TextDecoder().decode(unb64(head)));
    if (!Array.isArray(parts) || parts.length !== 5 || parts.some((p) => typeof p !== "string")) return null;
    const [master, scope, table, row, field] = parts;
    return { master, place: { scope, table, row, field } };
  } catch {
    return null;
  }
}

const samePlace = (a: Place, b: Place) => a.scope === b.scope && a.table === b.table && a.row === b.row && a.field === b.field;

const aesKey = (raw: Uint8Array) => crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, AES, false, ["encrypt", "decrypt"]);

// ── Data keys ────────────────────────────────────────────────────────────────

// Unwrapped keys, in this isolate's memory only: one call opens a workspace's
// hundred values with one question to the key service.
const KEEP_MS = 5 * 60_000;
const KEEP_MAX = 500;
const kept = new Map<string, { raw: Promise<Uint8Array | null>; until: number }>();

/** Forget every unwrapped key (tests). */
export const forgetDataKeys = () => kept.clear();

function keep(id: string, raw: Promise<Uint8Array | null>): Promise<Uint8Array | null> {
  if (kept.size >= KEEP_MAX) kept.clear();
  kept.set(id, { raw, until: Date.now() + KEEP_MS });
  raw.catch(() => kept.delete(id)); // a failure is not an answer
  return raw;
}

const keptId = (key: WrappedKey, scope: string, purpose: KeyPurpose) => JSON.stringify([key.master, key.wrapped, scope, purpose]);

function unwrap(key: WrappedKey, scope: string, purpose: KeyPurpose): Promise<Uint8Array | null> {
  const id = keptId(key, scope, purpose);
  const hit = kept.get(id);
  return hit && hit.until > Date.now() ? hit.raw : keep(id, unwrapDataKey(key, scope, purpose));
}

/** The workspace's data key for `purpose`: the stored one, or a new one stored for the next write. */
async function dataKeyFor(ctx: KeyCtx, scope: string, purpose: KeyPurpose): Promise<WrappedKey & { raw: Uint8Array }> {
  let stored: WrappedKey | null = ctx ? await ctx.runQuery((internal as any).dataKeys.current, { scope, purpose, master: currentMasterKey().id }) : null;
  if (!stored) {
    const { plain, ...made } = await newDataKey(scope, purpose);
    // Still validate recovery settings during a preview, without choosing a permanent key.
    const recovery = ctx ? await recoveryCopy(plain) : undefined;
    stored = ctx?.runMutation ? ((await ctx.runMutation((internal as any).dataKeys.keep, { scope, purpose, ...made, recovery })) as WrappedKey) : made;
    if (stored.wrapped === made.wrapped) {
      void keep(keptId(made, scope, purpose), Promise.resolve(plain));
      return { ...made, raw: plain };
    }
  }
  const raw = await unwrap(stored, scope, purpose);
  if (!raw) throw new KeyServiceError("KeyRefused", "The workspace's Vault key does not open, so nothing was saved.");
  return { ...stored, raw };
}

/** Make sure a workspace's key is at hand before something that cannot be undone: a refresh spends the old token, so a key service that is away must say so first. */
export async function readyToSeal(ctx: KeyCtx, scope: string): Promise<void> {
  const source = keySource();
  if (source === "kms") await dataKeyFor(ctx, scope, "value");
  if (source === "env") await envAesKey(writeSecret(), scope);
}

// ── The recovery copy ────────────────────────────────────────────────────────

export const RECOVERY_KEY_ENV = "VAULT_RECOVERY_PUBLIC_KEY";

/**
 * The data key encrypted to the recovery key, whose private half is kept
 * offline: the way back if the AWS account is lost
 * (scripts/vault-recover.ts). Stored beside the wrapped key.
 */
async function recoveryCopy(raw: Uint8Array): Promise<string | undefined> {
  const spki = process.env[RECOVERY_KEY_ENV]?.replace(/\s|-----[A-Z ]+-----/g, "");
  if (!spki) return undefined;
  try {
    const key = await crypto.subtle.importKey("spki", decodeBase64(spki) as Uint8Array<ArrayBuffer>, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    return b64(new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, raw as Uint8Array<ArrayBuffer>)));
  } catch {
    throw new KeyServiceError("NotConfigured", `${RECOVERY_KEY_ENV} is not an RSA public key, so nothing was saved`);
  }
}

// ── The deployment's own key ─────────────────────────────────────────────────

const ENV_MASTER = "env";
const envKeys = () => [process.env.CONNECTION_SECRETS_KEY, process.env.CONNECTION_SECRETS_KEY_PREVIOUS].filter((k): k is string => !!k);

function writeSecret(): string {
  const secret = process.env.CONNECTION_SECRETS_KEY;
  if (!secret) throw new KeyServiceError("NotConfigured", "Stored credentials are not configured on this deployment: set CONNECTION_SECRETS_KEY");
  return secret;
}

async function envAesKey(secret: string, scope: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.importKey("raw", text.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: text.encode(`codecast-sealed-e1:${scope}`) }, raw, { name: AES, length: 256 }, false, ["encrypt", "decrypt"]);
}

// ── Seal and open ────────────────────────────────────────────────────────────

/** Seal a value for one place, as `VAULT_KEY_SOURCE` says (never called while it is unset). */
export async function seal(ctx: KeyCtx, plain: string, place: Place): Promise<string> {
  const source = keySource();
  let prefix: string;
  let key: CryptoKey;
  if (source === "kms") {
    const data = await dataKeyFor(ctx, place.scope, "value");
    prefix = `k1.${headOf(data.master, place)}.${data.wrapped}`;
    key = await aesKey(data.raw);
  } else {
    if (source === "legacy") throw new KeyServiceError("NotConfigured", "Stored credentials are not configured on this deployment: set CONNECTION_SECRETS_KEY");
    prefix = `e1.${headOf(ENV_MASTER, place)}`;
    key = await envAesKey(writeSecret(), place.scope);
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: AES, iv, additionalData: text.encode(prefix) }, key, text.encode(plain));
  return `${prefix}.${b64(iv)}.${b64(new Uint8Array(ct))}`;
}

/** A sealed value taken apart, or null when it is not one. `wrapped` is the data key it carries (key service only). */
export function sealedParts(stored: string) {
  const parts = stored.split(".");
  const kms = parts[0] === "k1";
  if (!isSealed(stored) || parts.length !== (kms ? 5 : 4)) return null;
  const head = readHead(parts[1]);
  if (!head) return null;
  const [iv, ct] = parts.slice(-2);
  return { ...head, wrapped: kms ? parts[2] : null, iv, ct, aad: parts.slice(0, -2).join(".") };
}

async function decryptUnder(at: NonNullable<ReturnType<typeof sealedParts>>, key: CryptoKey): Promise<string | null> {
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: AES, iv: unb64(at.iv), additionalData: text.encode(at.aad) }, key, unb64(at.ct)));
  } catch {
    return null;
  }
}

/** One opened with its data key already in hand (scripts/vault-recover.ts), or null. */
export async function openWithDataKey(stored: string, raw: Uint8Array): Promise<string | null> {
  const at = sealedParts(stored);
  return at?.wrapped ? decryptUnder(at, await aesKey(raw)) : null;
}

/**
 * A sealed value opened, or null when it does not open: damaged, moved from
 * another place, or its key is gone. `place` is where the caller found it.
 * Throws KeyServiceError when the key service gave no answer, which says
 * nothing about the value. `secrets`: the deployment keys an `e1` value is tried under.
 */
export async function openSealed(stored: string, place: Place, secrets: string[] = envKeys()): Promise<string | null> {
  const at = sealedParts(stored);
  if (!at || !place || !samePlace(at.place, place)) return null;
  if (at.wrapped) {
    const raw = await unwrap({ master: at.master, wrapped: at.wrapped }, at.place.scope, "value");
    return raw && decryptUnder(at, await aesKey(raw));
  }
  for (const secret of secrets) {
    const plain = await decryptUnder(at, await envAesKey(secret, at.place.scope));
    if (plain !== null) return plain;
  }
  return null;
}

/** Whether a stored string is already what a write would make now: same format, same master key. Says nothing about whether it opens. */
export function sealedAsNow(stored: string): boolean {
  const source = keySource();
  const at = source === "legacy" ? null : sealedParts(stored);
  return !!at && (source === "kms" ? !!at.wrapped && at.master === currentMasterKey().id : !at.wrapped);
}

/** The value, when it is stored exactly as a write would store it now and opens there; null when it is not. */
export const openAsNow = async (stored: string, place: Place): Promise<string | null> => (sealedAsNow(stored) ? openSealed(stored, place, envKeys().slice(0, 1)) : null);

/** Store a value: sealed once VAULT_KEY_SOURCE is set, by `legacy` before that. */
export const sealOr = (ctx: KeyCtx, plain: string, place: Place, legacy: () => string | Promise<string>): Promise<string> =>
  keySource() === "legacy" ? Promise.resolve(legacy()) : seal(ctx, plain, place);

/** Read one back, whichever way it was stored. */
export const openOr = (stored: string, place: Place, legacy: () => Promise<string | null>): Promise<string | null> => (isSealed(stored) ? openSealed(stored, place) : legacy());

// ── Tokens that were stored as they are ──────────────────────────────────────

/** A provider token ready to store: sealed once VAULT_KEY_SOURCE is set, as it is before that. */
export const sealToken = (ctx: KeyCtx, token: string, place: Place): Promise<string> => sealOr(ctx, token, place, () => token);

/** The token to send, from what is stored: called where the request is made, so what travels between functions stays sealed. */
export async function openToken(stored: string, expected: Place | "github" | "slack"): Promise<string> {
  let place: Place;
  if (typeof expected === "string") {
    if (!stored.startsWith(SELECTED)) {
      if (!isSealed(stored)) return stored;
      throw new KeyServiceError("Undecryptable", "Missing account for stored sign-in");
    }
    [place, stored] = JSON.parse(stored.slice(SELECTED.length));
    const allowed = expected === "github" ? place.table === "users" : place.table === "slack_installations" || place.table === "slack_user_tokens";
    if (!allowed) throw new KeyServiceError("Undecryptable", "Wrong service for stored sign-in");
  } else {
    if (stored.startsWith(SELECTED)) throw new KeyServiceError("Undecryptable", "Invalid stored credential");
    if (!isSealed(stored)) return stored;
    place = expected;
  }
  const token = await openSealed(stored, place);
  if (token === null) throw new KeyServiceError("Undecryptable", "The stored sign-in for this service no longer opens: connect it again");
  return token;
}

// ── Digests ──────────────────────────────────────────────────────────────────

/** A keyed digest that only this workspace's own digests compare with, or null while VAULT_KEY_SOURCE is unset. */
export async function workspaceDigest(ctx: KeyCtx, input: string, scope: string): Promise<string | null> {
  const source = keySource();
  if (source === "legacy") return null;
  if (source === "kms") {
    const { raw } = await dataKeyFor(ctx, scope, "digest");
    return `k1:${(await hmacSha256Hex(b64(raw), input)).slice(0, 32)}`;
  }
  return envDigest(writeSecret(), input, scope);
}

/** The same under a given deployment key: `e1:` digests are recomputed under the previous one while it is replaced. */
export const envDigest = async (secret: string, input: string, scope: string) =>
  `e1:${(await hmacSha256Hex(`codecast-vault-digest-e1:${scope}:${secret}`, input)).slice(0, 32)}`;
