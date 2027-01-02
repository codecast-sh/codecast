// Finds Vault values in a text by their digests (shared/contracts/valueDigest.ts):
// the daemon hides a value it never holds. A search hashes every beginning of
// the text once, so the hash of any stretch is one subtraction, and asks at
// each place whether a value's first units stand there, then whether the whole
// value does, then its SHA-256.
//
// A value inside base64 (`user:pass` in a Basic header) is found by decoding
// each base64 run of the text at its four alignments and searching the bytes.

import { DIGEST_RECORD_BYTES, type DigestKey, type Units, anchorWidth, digestKey, prefixHashes, stretchHash, tagOf, unitsOf } from "@codecast/shared/contracts/valueDigest";
import { ENCODED_FORM_MIN } from "@codecast/shared/contracts/valueForms";
import { SECRET_REDACTION_MIN } from "@codecast/shared/contracts/secretRules";
import { markerFor, runInPieces } from "./knownValueMatcher.js";

export type DigestFeed = { salt: string; digests: Array<{ name: string; value: string }> };
export type DigestMatch = { at: number; length: number; name: string };
/** The Vault's digests as a text is searched with them: one reply's (DigestMatcher), or a list's that came in pages (digestPages). */
export type DigestList = Pick<DigestMatcher, "size" | "names" | "markers" | "find">;

/** One key's records: a number while there is one, which there nearly always is. */
type OneOrMore = number | number[];
const addTo = (map: Map<number, OneOrMore>, key: number, value: number) => {
  const had = map.get(key);
  if (had === undefined) map.set(key, value);
  else if (typeof had === "number") { if (had !== value) map.set(key, [had, value]); }
  else if (!had.includes(value)) had.push(value);
};

// One bit per anchor: most places in a text stop here, with no Map probe.
const BLOOM_BITS = 24;
const TAG_AT = 11;

const base64Value = /* @__PURE__ */ (() => {
  const out = new Int8Array(128).fill(-1);
  [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].forEach((c, i) => { out[c.charCodeAt(0)] = i; });
  out["-".charCodeAt(0)] = 62;
  out["_".charCodeAt(0)] = 63;
  return out;
})();

/** Scratch space, grown as texts need it and kept between searches: a daemon searches thousands of short texts a minute. */
let prefixes = new Int32Array(1 << 16);
const prefixRoom = (length: number) => (prefixes.length > length ? prefixes : (prefixes = new Int32Array(length * 2 + 1)));
// A daemon that once searched a huge text lets that much go again.
const KEEP_ROOM = 1 << 21;

export class DigestMatcher {
  readonly key: DigestKey;
  /** Distinct records, and the secrets they came from. */
  size = 0;
  readonly names: string[] = [];
  readonly markers: ReadonlySet<string>;
  private readonly records: Uint8Array;
  private readonly nameOf: Uint32Array;
  private readonly bloom = new Uint8Array(1 << (BLOOM_BITS - 3));
  /** The anchor widths in use, and per width the lengths that follow each anchor. */
  private readonly widths: number[] = [];
  private readonly lengthsAt = new Map<number, Map<number, OneOrMore>>();
  /** A record by the hash of its whole form. */
  private readonly wholes = new Map<number, OneOrMore>();
  private readonly dropped = new Set<number>();

  private constructor(feed: DigestFeed, names = feed.digests.map((d) => d.name)) {
    this.key = digestKey(feed.salt);
    const parts = feed.digests.map((d) => Buffer.from(d.value, "base64"));
    const total = parts.reduce((n, p) => n + p.length, 0);
    this.records = new Uint8Array(total);
    this.nameOf = new Uint32Array(Math.ceil(total / DIGEST_RECORD_BYTES));
    this.markers = new Set(["[redacted:known]", ...names.map(markerFor)]);
    this.steps = this.load(feed, parts);
  }

  private steps: Generator<void, void>;

  /** Reads a feed; throws on one that is cut or has no salt, since a short list must never stand for the whole. */
  static of(feed: DigestFeed, names?: string[]): DigestMatcher {
    const m = new DigestMatcher(feed, names);
    while (!m.steps.next().done);
    return m;
  }

  /** `of` a piece at a time: 200,000 values take about half a second, and the daemon's loop has other work. `names`: every name of the list this feed is a page of. */
  static async inPieces(feed: DigestFeed, names?: string[]): Promise<DigestMatcher> {
    const m = new DigestMatcher(feed, names);
    await runInPieces(m.steps);
    return m;
  }

  private *load(feed: DigestFeed, parts: Uint8Array[]): Generator<void, void> {
    const nameIndex = new Map<string, number>();
    let used = 0;
    for (const [i, { name }] of feed.digests.entries()) {
      const part = parts[i]!;
      if (part.length % DIGEST_RECORD_BYTES) throw new Error("a Vault digest is cut short");
      let n = nameIndex.get(name);
      if (n === undefined) { nameIndex.set(name, (n = this.names.length)); this.names.push(name); }
      for (let at = 0; at < part.length; at += DIGEST_RECORD_BYTES) if (this.addRecord(part, at, used, n)) used++;
      yield;
    }
    this.size = used;
    this.widths.sort((a, b) => a - b);
    // A value that stands in a marker is not looked for, or redacting a text twice would redact its markers.
    this.search([...this.markers].join("\n"), (_, __, record) => { this.dropped.add(record); });
    this.size -= this.dropped.size;
  }

  private addRecord(from: Uint8Array, at: number, n: number, name: number): boolean {
    const view = new DataView(from.buffer, from.byteOffset + at, DIGEST_RECORD_BYTES);
    const length = (view.getUint8(0) << 16) | view.getUint16(1);
    if (length < SECRET_REDACTION_MIN || length >= this.key.powers.length) return false;
    const anchor = view.getUint32(3);
    const whole = view.getUint32(7);
    this.records.set(from.subarray(at, at + DIGEST_RECORD_BYTES), n * DIGEST_RECORD_BYTES);
    // The first name wins where two secrets hold one value.
    for (const other of this.at(this.wholes, whole)) if (this.sameRecord(other, n)) return false;
    this.nameOf[n] = name;
    addTo(this.wholes, whole, n);
    const width = anchorWidth(length);
    let lengths = this.lengthsAt.get(width);
    if (!lengths) { this.lengthsAt.set(width, (lengths = new Map())); this.widths.push(width); }
    addTo(lengths, anchor, length);
    this.bloom[anchor >>> (32 - BLOOM_BITS + 3)]! |= 1 << ((anchor >>> (32 - BLOOM_BITS)) & 7);
    return true;
  }

  private at(map: Map<number, OneOrMore>, key: number): number[] {
    const got = map.get(key);
    return got === undefined ? [] : typeof got === "number" ? [got] : got;
  }

  private sameRecord(a: number, b: number): boolean {
    const [x, y] = [a * DIGEST_RECORD_BYTES, b * DIGEST_RECORD_BYTES];
    for (let i = 0; i < DIGEST_RECORD_BYTES; i++) if (this.records[x + i] !== this.records[y + i]) return false;
    return true;
  }

  private lengthOf(record: number): number {
    const at = record * DIGEST_RECORD_BYTES;
    return (this.records[at]! << 16) | (this.records[at + 1]! << 8) | this.records[at + 2]!;
  }

  /** Every record that stands in the units, at every place. */
  private searchUnits(units: Units, count: number, onHit: (at: number, length: number, record: number) => void): void {
    const { key, bloom } = this;
    const { powers } = key;
    const prefix = prefixHashes(units, count, key, prefixRoom(count));
    for (const width of this.widths) {
      const lengths = this.lengthsAt.get(width)!;
      const power = powers[width]!;
      const spread = Math.imul(width, 0x9e3779b1);
      for (let i = 0, end = count - width; i <= end; i++) {
        // stretchHash, written out: this line runs for every place and width.
        let h = (prefix[i + width]! - Math.imul(prefix[i]!, power)) ^ spread;
        h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
        h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
        h = (h ^ (h >>> 16)) >>> 0;
        if (!(bloom[h >>> (32 - BLOOM_BITS + 3)]! & (1 << ((h >>> (32 - BLOOM_BITS)) & 7)))) continue;
        const follow = lengths.get(h);
        if (follow === undefined) continue;
        for (const length of typeof follow === "number" ? [follow] : follow) {
          if (i + length > count) continue;
          const found = this.wholes.get(length === width ? h : stretchHash(prefix, i, length, key));
          if (found === undefined) continue;
          let tag: Uint8Array | null = null;
          for (const record of typeof found === "number" ? [found] : found) {
            if (this.dropped.has(record) || this.lengthOf(record) !== length) continue;
            tag ??= tagOf(units, i, length, key);
            const from = record * DIGEST_RECORD_BYTES + TAG_AT;
            if (tag.every((b, k) => b === this.records[from + k])) { onHit(i, length, record); break; }
          }
        }
      }
    }
  }

  private search(text: string, onHit: (at: number, length: number, record: number) => void): void {
    if (!this.size || text.length < SECRET_REDACTION_MIN) return;
    const units = unitsOf(text);
    this.searchUnits(units, units.length, onHit);
    this.searchBase64(units, onHit);
    if (prefixes.length > KEEP_ROOM) prefixes = new Int32Array(1 << 16);
  }

  /** The values inside the text's base64: each run decoded at each alignment, the bytes set apart by a unit no byte has. */
  private searchBase64(units: Uint16Array, onHit: (at: number, length: number, record: number) => void): void {
    const runs: number[] = [];
    let total = 0;
    for (let i = 0, from = -1; i <= units.length; i++) {
      const inRun = i < units.length && units[i]! < 128 && base64Value[units[i]!]! >= 0;
      if (inRun) { if (from < 0) from = i; continue; }
      if (from >= 0 && i - from >= ENCODED_FORM_MIN) { runs.push(from, i); total += ((i - from) * 3) / 4 + 2; }
      from = -1;
    }
    if (!runs.length) return;
    const bytes = new Uint16Array(Math.ceil(total));
    // Where in the text each run's decoding starts, and at which byte.
    const starts = new Int32Array(runs.length / 2);
    for (let shift = 0; shift < 4; shift++) {
      let n = 0;
      for (let r = 0; r < runs.length; r += 2) {
        starts[r / 2] = n;
        const end = runs[r + 1]!;
        let i = runs[r]! + shift;
        for (; i + 3 < end; i += 4) {
          const bits = (base64Value[units[i]!]! << 18) | (base64Value[units[i + 1]!]! << 12) | (base64Value[units[i + 2]!]! << 6) | base64Value[units[i + 3]!]!;
          bytes[n++] = bits >> 16;
          bytes[n++] = (bits >> 8) & 0xff;
          bytes[n++] = bits & 0xff;
        }
        const left = end - i;
        if (left > 1) {
          const bits = (base64Value[units[i]!]! << 18) | (base64Value[units[i + 1]!]! << 12) | (left > 2 ? base64Value[units[i + 2]!]! << 6 : 0);
          bytes[n++] = bits >> 16;
          if (left > 2) bytes[n++] = (bits >> 8) & 0xff;
        }
        bytes[n++] = 0xffff;
      }
      this.searchUnits(bytes, n, (at, length, record) => {
        let lo = 0;
        for (let hi = starts.length; hi - lo > 1; ) {
          const mid = (lo + hi) >> 1;
          if (starts[mid]! <= at) lo = mid;
          else hi = mid;
        }
        const from = at - starts[lo]!;
        // Only the characters the value's own bits fully decide: the ones beside them belong to its neighbours too.
        const first = Math.ceil((8 * from) / 6);
        const last = Math.floor((8 * (from + length)) / 6);
        if (last - first >= ENCODED_FORM_MIN) onHit(runs[lo * 2]! + shift + first, last - first, record);
      });
    }
  }

  /** The longest value at each place it stands, left to right. Matches may overlap: scan (knownValueMatcher.ts) picks among them. */
  find(text: string): DigestMatch[] {
    const at = new Map<number, DigestMatch>();
    this.search(text, (i, length, record) => {
      const had = at.get(i);
      if (!had || had.length < length) at.set(i, { at: i, length, name: this.names[this.nameOf[record]!]! });
    });
    return [...at.values()].sort((a, b) => a.at - b.at);
  }
}

/**
 * A list that came in pages, searched as one: each page has a salt of its own,
 * so each is searched by itself. The longest value at each place, and the
 * earlier page's name where two hold the same one, as in a list sent whole.
 * `atOnce`: built without giving way to the loop's other work, which takes under
 * a second. In pieces it gives way some thirty times, and on a busy machine
 * each of those turns has lasted seconds.
 */
export async function digestPages(feeds: DigestFeed[], atOnce = false): Promise<DigestList> {
  const names = [...new Set(feeds.flatMap((f) => f.digests.map((d) => d.name)))];
  const pages: DigestMatcher[] = [];
  for (const feed of feeds) pages.push(atOnce ? DigestMatcher.of(feed, names) : await DigestMatcher.inPieces(feed, names));
  if (pages.length === 1) return pages[0]!;
  return {
    size: pages.reduce((n, p) => n + p.size, 0),
    names,
    markers: new Set(pages.flatMap((p) => [...p.markers])),
    find(text) {
      const at = new Map<number, DigestMatch>();
      for (const hit of pages.flatMap((p) => p.find(text))) {
        const had = at.get(hit.at);
        if (!had || had.length < hit.length) at.set(hit.at, hit);
      }
      return [...at.values()].sort((a, b) => a.at - b.at);
    },
  };
}
