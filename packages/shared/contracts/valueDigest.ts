// Vault values as a daemon may hold them: salted digests that find a value in a
// text without containing it (docs/architecture/vault.md, the redaction feed).
// The server digests each value (redactionDigests), the daemon matches with
// DigestMatcher (cli/src/digestMatcher.ts). Both sides must hash alike, so all
// of the hashing is here.
//
// One record per form of a value:
//   length  u24  in UTF-16 units
//   anchor  u32  a polynomial hash of the form's first anchorWidth(length) units
//   whole   u32  the same hash of the whole form
//   tag     8 bytes of SHA-256(salt, form)
// The polynomial hash costs O(1) per place in a text, so a search looks for
// anchors, then wholes, and runs SHA-256 only where both stand.
//
// What a record tells its holder: the length, and whether a guess is right. A
// random token cannot be guessed; a short password can be tried offline, which
// no scheme that matches without asking the server can prevent. The anchor of a
// form under 16 units covers the whole form, so a short value can never be
// guessed one part at a time; from 16 on it covers 16 or 32 units.

import { SECRET_REDACTION_MAX, SECRET_REDACTION_MIN, isMissingValue } from "./secretRules";

export const DIGEST_RECORD_BYTES = 19;
const TAG_BYTES = 8;
/** An encoded form shorter than this is not looked for. */
export const ENCODED_FORM_MIN = 8;

export const anchorWidth = (length: number) => (length < 16 ? length : length < 32 ? 16 : 32);

/** Text as the hashes read it: UTF-16 units. */
export type Units = ArrayLike<number>;

export function unitsOf(text: string): Uint16Array {
  const out = new Uint16Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// SHA-256, synchronous: a feed holds hundreds of thousands of short forms, and
// WebCrypto answers each with a promise.

const K = /* @__PURE__ */ (() => {
  const primes: number[] = [];
  for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
  // The first 32 bits of the fractional part of each prime's cube root.
  return Int32Array.from(primes, (p) => {
    let root = BigInt(Math.floor(Math.cbrt(p) * 2 ** 32)) + 2n;
    while (root ** 3n > BigInt(p) << 96n) root--;
    return Number(BigInt.asIntN(32, root));
  });
})();
const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

export function sha256(message: Uint8Array): Uint8Array {
  const blocks = (message.length + 9 + 63) >> 6;
  const padded = new Uint8Array(blocks * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(message.length / 0x20000000));
  view.setUint32(padded.length - 4, (message.length << 3) >>> 0);
  const h = Int32Array.from(H0);
  const w = new Int32Array(64);
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(at + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!, b = w[i - 2]!;
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, i7 = h[7]!;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (i7 + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      i7 = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0]! += a; h[1]! += b; h[2]! += c; h[3]! += d; h[4]! += e; h[5]! += f; h[6]! += g; h[7]! += i7;
  }
  const out = new Uint8Array(32);
  const result = new DataView(out.buffer);
  h.forEach((n, i) => result.setInt32(i * 4, n));
  return out;
}

// ---------------------------------------------------------------------------
// The keyed hashes.

export type DigestKey = {
  salt: Uint8Array;
  /** The polynomial's base; odd, so no unit's weight is lost. */
  base: number;
  /** base to the power of each length a form can have. */
  powers: Int32Array;
};

/** A key from a reply's salt, in hex. A salt is made for one reply and never used again, so two people's feeds, or two fetches, cannot be compared. */
export function digestKey(saltHex: string): DigestKey {
  if (!/^(?:[0-9a-f]{2}){16,64}$/.test(saltHex)) throw new Error("not a digest salt");
  const salt = Uint8Array.from(saltHex.match(/../g)!, (h) => parseInt(h, 16));
  const seed = new DataView(sha256(salt).buffer).getInt32(0);
  const base = (seed & ~7) | 5;
  const powers = new Int32Array(SECRET_REDACTION_MAX * 12 + 1);
  powers[0] = 1;
  for (let i = 1; i < powers.length; i++) powers[i] = Math.imul(powers[i - 1]!, base);
  return { salt, base, powers };
}

export function newDigestSalt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The polynomial hash of every beginning of `units`, so the hash of any stretch is one subtraction (stretchHash). `out` needs units.length + 1 places. */
export function prefixHashes(units: Units, length: number, key: DigestKey, out: Int32Array): Int32Array {
  const { base } = key;
  let h = 0;
  out[0] = 0;
  for (let i = 0; i < length; i++) out[i + 1] = h = (Math.imul(h, base) + units[i]! + 1) | 0;
  return out;
}

/** Spreads a stretch's polynomial hash over all 32 bits, told apart by the stretch's length. */
export function mixed(h: number, length: number): number {
  h ^= Math.imul(length, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

export const stretchHash = (prefix: Int32Array, at: number, length: number, key: DigestKey) =>
  mixed((prefix[at + length]! - Math.imul(prefix[at]!, key.powers[length]!)) | 0, length);

export function tagOf(units: Units, at: number, length: number, key: DigestKey): Uint8Array {
  const message = new Uint8Array(key.salt.length + length * 2);
  message.set(key.salt);
  for (let i = 0, o = key.salt.length; i < length; i++) {
    const unit = units[at + i]!;
    message[o++] = unit & 0xff;
    message[o++] = unit >> 8;
  }
  return sha256(message).subarray(0, TAG_BYTES);
}

// ---------------------------------------------------------------------------
// The server's side.

/** What of a stored value is looked for: the value trimmed, and the password inside a URL's userinfo as written and decoded. */
export function redactionTargets(value: string): string[] {
  const v = value.trim();
  const out = [v];
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/\s:@]+):([^/\s@]+)@/i.exec(v);
  if (m) {
    out.push(m[2]!);
    try { out.push(decodeURIComponent(m[2]!)); } catch {}
  }
  return [...new Set(out)].filter((t) => !isMissingValue(t) && t.length >= SECRET_REDACTION_MIN && t.length <= SECRET_REDACTION_MAX);
}

/** A text as JSON carries it inside a string: as written, escaped once, escaped twice (a tool call's input syncs stringified). */
export function jsonForms(value: string): string[] {
  const forms = [value];
  for (let i = 0; i < 2; i++) {
    const escaped = JSON.stringify(forms[forms.length - 1]).slice(1, -1);
    if (escaped === forms[forms.length - 1]) break;
    forms.push(escaped);
  }
  return forms;
}

/** A value percent-encoded, in upper and lower hex, as a URL carries it. */
export function percentForms(value: string): string[] {
  const uri = encodeURIComponent(value);
  return [uri, uri.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())].filter((form) => form !== value && form.length >= ENCODED_FORM_MIN);
}

/**
 * The forms a digest is sent for. Base64 is not among them: the matcher decodes
 * the base64 in a text and looks for the value there, as bytes. So a value that
 * is not plain ASCII also goes as its UTF-8 bytes, one unit each.
 */
function digestForms(value: string): string[] {
  const forms = [...jsonForms(value), ...percentForms(value)];
  if (/[^\0-\x7f]/.test(value)) forms.push(String.fromCharCode(...new TextEncoder().encode(value)));
  return [...new Set(forms)];
}

/** One value's records, base64: what the feed sends in the value's place. "" when nothing in it is long enough to look for. */
export function redactionDigests(value: string, key: DigestKey): string {
  const forms = [...new Set(redactionTargets(value).flatMap(digestForms))];
  const out = new Uint8Array(forms.length * DIGEST_RECORD_BYTES);
  const view = new DataView(out.buffer);
  forms.forEach((form, n) => {
    const units = unitsOf(form);
    const prefix = prefixHashes(units, units.length, key, new Int32Array(units.length + 1));
    const at = n * DIGEST_RECORD_BYTES;
    view.setUint8(at, units.length >> 16);
    view.setUint16(at + 1, units.length & 0xffff);
    view.setUint32(at + 3, stretchHash(prefix, 0, anchorWidth(units.length), key));
    view.setUint32(at + 7, stretchHash(prefix, 0, units.length, key));
    out.set(tagOf(units, 0, units.length, key), at + 11);
  });
  let binary = "";
  for (const b of out) binary += String.fromCharCode(b);
  return btoa(binary);
}
