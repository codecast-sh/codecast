// A pass to read one closed picture (closedPictures.ts) for a minute. The
// backend seals it after checking the reader; the worker in infra/picture-edge
// opens it and sends the bytes, so no backend function carries them.
//
// Sealed with AES-GCM: the pass hides the file's storage uuid, whose address
// never expires, and cannot be changed. It opens only together with the
// reader's proof, a keyed hash handed out beside it, so a pass that ends up
// somewhere alone opens nothing. Both travel in headers, never in an address.
import { CLOSED_PICTURE_ROUTE } from "./closedPictures";

export const PICTURE_PASS_HEADER = "X-Picture-Pass";
export const PICTURE_READER_HEADER = "X-Picture-Reader";
/** How long a pass opens its picture, and so how late a withdrawn right takes effect. */
export const PICTURE_PASS_MS = 60_000;

/** What the backend's closedPictures:pass answers. "unset": this server has no worker, so the bytes come from CLOSED_PICTURE_ROUTE. */
export type PicturePassAnswer = "unset" | "signed-out" | null | { url: string; pass: string; reader: string };

const VERSION = "codecast-picture-pass-v1";
const PASS = /^[\w-]{16}\.[\w-]{40,600}$/;
/** One path segment, so a file can never be another address of the backend. */
const FILE = /^[\w=+-]{20,80}$/;
const TYPE = /^image\/(?:png|jpeg|webp|gif)$/;

const text = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** One key per use, so nothing made for one is good for another. */
async function keyFor(secret: string, use: "seal" | "nonce" | "reader"): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", text.encode(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode(`${VERSION} ${use}`) }, base, 256);
  return use === "seal"
    ? await crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt", "decrypt"])
    : await crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
const keyedHash = async (secret: string, use: "nonce" | "reader", value: string) =>
  new Uint8Array(await crypto.subtle.sign("HMAC", await keyFor(secret, use), text.encode(value)));

/** `file` is the last part of its storage address, `userId` who was checked. Neither can be read from what comes back. */
export async function sealPicturePass(secret: string, { file, type, userId, now }: { file: string; type: string; userId: string; now: number }): Promise<{ pass: string; reader: string }> {
  const until = now + PICTURE_PASS_MS;
  const reader = toBase64(await keyedHash(secret, "reader", `${userId} ${file} ${until}`));
  const inside = JSON.stringify([file, type, until, reader]);
  // From the content, not from chance: a query has no system randomness, and
  // two different passes never share a nonce this way.
  const iv = (await keyedHash(secret, "nonce", inside)).slice(0, 12);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(VERSION) }, await keyFor(secret, "seal"), text.encode(inside));
  return { pass: `${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`, reader };
}

function same(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

/** The file a pass opens for this reader now, or null, whatever is wrong with it. `secrets`: the current one, then the previous one while it is being changed. */
export async function openPicturePass(secrets: ReadonlyArray<string | undefined>, pass: string | null, reader: string | null, now: number): Promise<{ file: string; type: string } | null> {
  if (!pass || !reader || !PASS.test(pass)) return null;
  for (const secret of secrets) {
    if (!secret) continue;
    try {
      const [iv, sealed] = pass.split(".").map(fromBase64);
      const inside = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: text.encode(VERSION) }, await keyFor(secret, "seal"), sealed);
      const [file, type, until, wanted] = JSON.parse(new TextDecoder().decode(inside));
      return same(reader, wanted) && now < until && FILE.test(file) && TYPE.test(type) ? { file, type } : null;
    } catch { /* sealed with another secret, or changed */ }
  }
  return null;
}

/** Answers that say the backend is busy: its slower route would only add to that. */
const BUSY = new Set([429, 502, 503, 504]);

/**
 * A closed picture as the server answers it: 200 with the bytes, 401 signed
 * out, 404 not for this person. By pass where the server has the worker, else,
 * and when the worker does not deliver, from the route that checks and sends
 * in one. `ask` is fetch, or a caller's own with its time limits.
 */
export async function fetchClosedPicture(
  ask: (url: string, init: RequestInit) => Promise<Response>,
  { api, site, token, signIn }: { api: string; site: string; token: string; signIn: { jwt: string } | { apiToken: string } },
): Promise<Response> {
  const header: Record<string, string> = "jwt" in signIn ? { Authorization: `Bearer ${signIn.jwt}` } : {};
  try {
    const args = "jwt" in signIn ? { token } : { token, api_token: signIn.apiToken };
    const res = await ask(`${api}/api/query`, {
      method: "POST", cache: "no-store",
      headers: { ...header, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "closedPictures:pass", format: "json", args }),
    });
    if (BUSY.has(res.status)) return res;
    // A server from before the pass answers with an error, and so does a sign-in that ran out.
    const said = res.ok ? await res.json() : null;
    const answer: PicturePassAnswer = said?.status === "success" ? said.value : "unset";
    if (answer === "signed-out") return new Response(null, { status: 401 });
    if (answer === null) return new Response(null, { status: 404 });
    if (answer !== "unset") {
      const picture = await ask(answer.url, { cache: "no-store", headers: { [PICTURE_PASS_HEADER]: answer.pass, [PICTURE_READER_HEADER]: answer.reader } });
      if (picture.ok) return picture;
    }
  } catch { /* unreachable: the route below says what is wrong */ }
  return await ask(`${site}${CLOSED_PICTURE_ROUTE}${token}`, { cache: "no-store", headers: "jwt" in signIn ? header : { "X-Api-Token": signIn.apiToken } });
}
