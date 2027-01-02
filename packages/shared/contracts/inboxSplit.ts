// The split wire form of the two live inbox queries (listInboxSessions and
// sessionsLiveness). Convex re-sends a query's whole result whenever any part
// of it changes, and both results are the viewer's whole working set: on
// 2026-10-08 one heartbeat re-sent 650 kB of liveness about once a second and
// one changed field re-sent the 3.5 MB list, around 60 MB a minute for an
// account with forty live agents. Split, a result carries every row id in
// order, the rows stamped inside the hot window in full, and one hash over all
// the others. A replica that holds those others rebuilds the whole result and
// checks it against the hash; one that cannot sends the hash of each cold row it
// holds (`have`) and gets the split form again with the rows that differ added.
// A cold row that changes moves the hash, so the split form is exact: it
// decides only how many bytes travel.
//
// Pure and isomorphic: the Convex handlers split with it and the web feeder
// rebuilds with it, so both hash the same bytes the same way.

/** Rows with a stamp inside this window (or a deadline still ahead) ship in full. */
export const INBOX_SPLIT_HOT_MS = 10 * 60 * 1000;

/** JSON with object keys sorted, and undefined fields dropped as Convex drops them on the wire. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i++) {
      if (i) out += ",";
      if (i in value) out += stableStringify(value[i]);
    }
    return out + "]";
  }
  const obj = value as Record<string, unknown>;
  let out = "{";
  let separator = "";
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] === undefined) continue;
    out += separator + JSON.stringify(key) + ":" + stableStringify(obj[key]);
    separator = ",";
  }
  return out + "}";
}

/** cyrb53: a fast 53-bit string hash, base 36. Not cryptographic; collisions only cost a missed refetch. */
export function hash53(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * A whole answer with its digest, or only the digest when it is the one the caller says it holds. `content` is what the
 * digest is taken of: the answer without what moves while nothing in it changed (a clock).
 */
export function unlessHeld<T extends object>(answer: T, held: string | undefined, content: object = answer): (T & { digest: string }) | { same: true; digest: string } {
  const digest = hash53(JSON.stringify(content));
  return held === digest ? { same: true, digest } : { ...answer, digest };
}

export function rowHash(row: unknown): string {
  return hash53(stableStringify(row));
}

// Epoch-millisecond stamps: a top-level number between 2001 and 2286. Counts
// and sizes never reach that range, so no field list has to be kept in step
// with the row shapes; a misread only moves a row between hot and cold.
const STAMP_MIN = 1e12;
const STAMP_MAX = 1e13;

/** A row is hot if any stamp on it is inside the window or still ahead (a deadline). */
export function isHotRow(row: Record<string, unknown>, now: number, hotMs = INBOX_SPLIT_HOT_MS): boolean {
  for (const v of Object.values(row)) {
    if (typeof v === "number" && v > STAMP_MIN && v < STAMP_MAX && v >= now - hotMs) return true;
  }
  return false;
}

/** The hash over the cold rows, in result order. Both sides combine row hashes this way. */
export function coldHashOf(ids: readonly string[], hot: ReadonlySet<string>, hashOf: (id: string) => string | undefined): string | null {
  const parts: string[] = [];
  for (const id of ids) {
    if (hot.has(id)) continue;
    const h = hashOf(id);
    if (h === undefined) return null;
    parts.push(`${id}:${h}`);
  }
  return hash53(parts.join("|"));
}

export type SplitRows<R> = { ids: string[]; hot: Array<[string, R]>; cold_hash: string };

/**
 * Server side: the split form of an ordered set of rows. `alsoHot` names rows
 * the caller judged hot before it stripped their stamps; the client never
 * classifies, so the server may widen the hot set freely. `have` is what the
 * caller holds (heldHashes): a cold row it lacks or holds another version of
 * ships too, so the answer rebuilds from that cache.
 */
export function splitRows<R extends Record<string, unknown>>(entries: Array<[string, R]>, now: number, hotMs = INBOX_SPLIT_HOT_MS, alsoHot?: ReadonlySet<string>, have?: readonly string[]): SplitRows<R> {
  const ids: string[] = [];
  const hot: Array<[string, R]> = [];
  const hotIds = new Set<string>();
  const cold = new Map<string, string>();
  const held = have && new Set(have);
  for (const [id, row] of entries) {
    ids.push(id);
    const isHot = alsoHot?.has(id) || isHotRow(row, now, hotMs);
    const hash = isHot ? "" : rowHash(row);
    if (isHot || (held && !held.has(heldEntry(id, hash)))) {
      hot.push([id, row]);
      hotIds.add(id);
    } else cold.set(id, hash);
  }
  const cold_hash = coldHashOf(ids, hotIds, (id) => cold.get(id))!;
  return { ids, hot, cold_hash };
}

/** The rows a replica held from earlier results, each hashed the first time
 *  something asks (heldHash). */
export type SplitCache<R> = Map<string, { row: R; hash?: string }>;

/** A held row's hash. Hot rows arrive freshly decoded on every push, and only
 *  a row checked as cold needs its hash, so none is computed before then. */
export function heldHash<R>(held: { row: R; hash?: string } | undefined): string | undefined {
  if (!held) return undefined;
  return (held.hash ??= rowHash(held.row));
}

const heldEntry = (id: string, hash: string) => `${id}:${hash}`;

/** Client side: the cold rows of `split` this cache holds, each with its hash, as `have` sends them. */
export function heldHashes<R>(split: { ids: readonly string[] }, hot: ReadonlySet<string>, cache: SplitCache<R>): string[] {
  const out: string[] = [];
  for (const id of split.ids) {
    const hash = hot.has(id) ? undefined : heldHash(cache.get(id));
    if (hash !== undefined) out.push(heldEntry(id, hash));
  }
  return out;
}

export function cacheRows<R>(cache: SplitCache<R>, entries: Iterable<[string, R]>): void {
  for (const [id, row] of entries) {
    const held = cache.get(id);
    if (held && held.row === row) continue;
    cache.set(id, { row });
  }
}

/**
 * Client side: the whole ordered row set the split result stands for, or null
 * when the cache lacks a cold row or holds a different version of one (the
 * caller then fetches the whole result). Hot rows enter the cache, so a row
 * that cools off later is already held.
 */
export function rebuildRows<R>(split: SplitRows<R>, cache: SplitCache<R>): Array<[string, R]> | null {
  cacheRows(cache, split.hot);
  const hot = new Map(split.hot);
  const hotIds = new Set(hot.keys());
  if (coldHashOf(split.ids, hotIds, (id) => heldHash(cache.get(id))) !== split.cold_hash) return null;
  // The result is the whole set now: rows it no longer lists leave the cache.
  const listed = new Set(split.ids);
  for (const id of cache.keys()) if (!listed.has(id)) cache.delete(id);
  return split.ids.map((id) => [id, hot.has(id) ? hot.get(id)! : cache.get(id)!.row]);
}

// Convex refuses a value holding an object with more than 1024 fields. The
// liveness overlay is a map keyed by conversation id, and a busy team's board
// passed that (1025 keys, every teamSessionsLiveness run failing, 2026-12-07).
// So a keyed map travels as its first WIRE_MAP_PART_MAX entries under its own
// field and the rest as `<field>_more`, a list of maps of the same size. A
// client that predates `_more` reads the head alone and loses only the tail.

/** Entries per object on the wire, under Convex's 1024-field limit. */
export const WIRE_MAP_PART_MAX = 1000;

/** Server side: a keyed map as a head of at most `max` entries and the rest in parts of `max`. */
export function packWireMap<R>(map: Record<string, R>, max = WIRE_MAP_PART_MAX): { head: Record<string, R>; more?: Array<Record<string, R>> } {
  const entries = Object.entries(map);
  if (entries.length <= max) return { head: map };
  const parts: Array<Record<string, R>> = [];
  for (let i = 0; i < entries.length; i += max) parts.push(Object.fromEntries(entries.slice(i, i + max)));
  return { head: parts[0], more: parts.slice(1) };
}

/** Client side: the whole map a packed head and its `_more` parts stand for, in order. */
export function unpackWireMap<R>(head: Record<string, R> | null | undefined, more: Array<Record<string, R>> | null | undefined): Record<string, R> | null {
  if (!head || typeof head !== "object") return null;
  if (!Array.isArray(more) || more.length === 0) return head;
  return Object.assign({}, head, ...more);
}

/** A liveness result with its map packed for the wire. */
export function packLivenessResult<T extends { liveness: Record<string, any> }>(result: T): Omit<T, "liveness"> & { liveness: Record<string, any>; liveness_more?: Array<Record<string, any>> } {
  const { head, more } = packWireMap(result.liveness);
  return more ? { ...result, liveness: head, liveness_more: more } : result;
}

/** The whole liveness map of an overlay payload, packed or not. Null when it holds none. */
export function livenessMapOf(payload: any): Record<string, any> | null {
  if (!payload || typeof payload !== "object") return null;
  if (!("liveness" in payload)) return payload;
  return unpackWireMap(payload.liveness, payload.liveness_more);
}
