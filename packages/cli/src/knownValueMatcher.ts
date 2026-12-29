// The matcher behind the known-value redaction (knownValueRedaction.ts): which
// values count, the forms text carries them in, and finding them in a text.

import { SECRET_REDACTION_MAX, SECRET_REDACTION_MIN, isMissingValue } from "@codecast/shared/contracts/secretRules";
import { ENCODED_FORM_MIN, jsonForms, percentForms } from "@codecast/shared/contracts/valueDigest";
import type { DigestMatcher } from "./digestMatcher.js";

/** `vault`: a Vault value, held to SECRET_REDACTION_MIN only (qualifiesAsKnownValue). */
export type KnownValue = { value: string; name?: string; vault?: true };

const MIN_LENGTH = 8;
const MIN_DIGITS_ONLY = 12;
const MIN_LETTERS_ONLY = 16;
// A credential is one token. Anything longer is a document, not a secret
// worth exact-matching (a kubeconfig cert blob is the usual case); the Vault
// sends a longer value in pieces (redactionValuesOf).
const MAX_LENGTH = SECRET_REDACTION_MAX;

/** True if `value` is long and varied enough to be redacted wherever it appears. A Vault value only needs SECRET_REDACTION_MIN (below it even a Vault value would blank ordinary text; the matcher's prefix hash also needs 4 chars). */
export function qualifiesAsKnownValue(value: string, vault = false): boolean {
  if (isMissingValue(value)) return false;
  if (vault) return value.length >= SECRET_REDACTION_MIN && value.length <= MAX_LENGTH;
  if (value.length < MIN_LENGTH || value.length > MAX_LENGTH) return false;
  if (/^\d+$/.test(value)) return value.length >= MIN_DIGITS_ONLY;
  if (/^[A-Za-z_.-]+$/.test(value)) return value.length >= MIN_LETTERS_ONLY;
  // Paths, booleans-with-padding and the like are configuration, not secrets.
  if (/^(?:\/|~\/|\.\.?\/)/.test(value)) return false;
  // So is a bare site address (BETTER_AUTH_URL): a URL can only hide a secret in its userinfo, path or query.
  if (/^https?:\/\/[^/@?#\s]+\/?$/i.test(value)) return false;
  return true;
}

// Matcher. Values are bucketed by a 31-bit hash of their first four UTF-16
// units, so a scan costs one Map probe per text position. Thousands of values
// can share a beginning (the lines of one stored file), so a bucket is sorted
// and searched by halves, never walked (standingAt).

export const markerFor = (name?: string) => {
  const label = name?.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
  return label ? `[redacted:known:${label}]` : "[redacted:known]";
};

/** `within`: the longest other entry of its bucket that this one starts with. */
type Entry = { value: string; marker: string; name?: string; within?: Entry };
/** `size` counts distinct values; `minLength` is the shortest text form any of them takes. */
export type KnownValueMatcher = { size: number; minLength: number; buckets: Map<number, Entry[]>; markers: ReadonlySet<string> };

/** A value as text can carry it: as written, then escaped once and twice for a JSON string; a Vault value encoded too (encodedForms). */
function textForms(value: string, vault?: boolean): string[] {
  const forms = jsonForms(value);
  return vault ? [...forms, ...encodedForms(value)] : forms;
}

/**
 * The value base64 and base64url encoded at each of the three byte offsets it
 * can start at inside a longer encoded blob (`user:pass` in a Basic header),
 * cut to the characters its own bits fully decide, so the bytes around it do
 * not matter. Then percent-encoded, in upper and lower hex, as a URL carries it.
 */
function encodedForms(value: string): string[] {
  const bytes = Buffer.from(value, "utf-8");
  const out: string[] = [];
  for (let offset = 0; offset < 3; offset++) {
    const b64 = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const core = b64.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * (offset + bytes.length)) / 6));
    out.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  out.push(...percentForms(value));
  return [...new Set(out)].filter((form) => form !== value && form.length >= ENCODED_FORM_MIN);
}

// Kept in small-integer range so Map probes stay on V8's fast path.
const prefixKey = (s: string, i: number) =>
  (Math.imul(Math.imul(Math.imul(s.charCodeAt(i), 31) + s.charCodeAt(i + 1), 31) + s.charCodeAt(i + 2), 31) + s.charCodeAt(i + 3)) & 0x3fffffff;

const SORT_RUN = 1024;
const byCodeUnit = (a: Entry, b: Entry) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);

/** A stable sort in small steps: runs of SORT_RUN, then merged two by two. */
function* sorted(list: Entry[]): Generator<void, Entry[]> {
  if (list.length <= SORT_RUN) return list.sort(byCodeUnit);
  let runs: Entry[][] = [];
  for (let i = 0; i < list.length; i += SORT_RUN) {
    runs.push(list.slice(i, i + SORT_RUN).sort(byCodeUnit));
    yield;
  }
  while (runs.length > 1) {
    const merged: Entry[][] = [];
    for (let r = 0; r < runs.length; r += 2) {
      const a = runs[r]!;
      const b = runs[r + 1] ?? [];
      const out: Entry[] = [];
      for (let i = 0, j = 0; i < a.length || j < b.length; ) {
        out.push(j >= b.length || (i < a.length && byCodeUnit(a[i]!, b[j]!) <= 0) ? a[i++]! : b[j++]!);
        if (out.length % SORT_RUN === 0) yield;
      }
      merged.push(out);
    }
    runs = merged;
  }
  return runs[0]!;
}

/** Sorts a bucket by code unit, keeps the first entry of each value and links each to the longest one it starts with. */
function* sortBucket(bucket: Entry[]): Generator<void, Entry[]> {
  if (bucket.length === 1) return bucket;
  const list = yield* sorted(bucket);
  const out: Entry[] = [];
  let last: Entry | undefined;
  for (const entry of list) {
    if (entry.value === last?.value) continue;
    while (last && !entry.value.startsWith(last.value)) last = last.within;
    entry.within = last;
    out.push((last = entry));
    if (out.length % SORT_RUN === 0) yield;
  }
  return out;
}

/**
 * The longest entry of a sorted bucket that stands in `text` at `at`; its
 * `within` chain holds every shorter one. Any entry standing there sorts at or
 * before the text and begins the last entry that does, so one search finds
 * that entry and its chain holds the matches. Whatever lies between the two
 * bounds shares with the text what both bounds share with it, so no
 * comparison starts over.
 */
function standingAt(bucket: Entry[], text: string, at: number): Entry | undefined {
  let lo = -1;
  let hi = bucket.length;
  let loShared = 0;
  let hiShared = 0;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const value = bucket[mid]!.value;
    const most = Math.min(value.length, text.length - at);
    let shared = Math.min(loShared, hiShared);
    while (shared < most && value.charCodeAt(shared) === text.charCodeAt(at + shared)) shared++;
    if (shared === value.length || (shared < most && value.charCodeAt(shared) < text.charCodeAt(at + shared))) {
      lo = mid;
      loShared = shared;
    } else {
      hi = mid;
      hiShared = shared;
    }
  }
  let entry: Entry | undefined = bucket[lo];
  while (entry && entry.value.length > loShared) entry = entry.within;
  return entry;
}

/** Which of `forms` stand anywhere in `text`, in one walk of it: searching it for each form in turn takes the square of their number. */
function* standingIn(text: string, forms: Iterable<string[]>): Generator<void, Set<string>> {
  const buckets = new Map<number, Entry[]>();
  for (let i = 0; i < text.length; i++) buckets.set(prefixKey(text, i), []);
  for (const list of forms) {
    for (const value of list) buckets.get(prefixKey(value, 0))?.push({ value, marker: "" });
    yield;
  }
  for (const [key, list] of buckets) {
    if (list.length) buckets.set(key, yield* sortBucket(list));
    yield;
  }
  const found = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    for (let entry = standingAt(buckets.get(prefixKey(text, i))!, text, i); entry; entry = entry.within) found.add(entry.value);
    yield;
  }
  return found;
}

/** Builds a matcher in small steps, so that a long list can let other work in between them. */
function* matcherSteps(values: KnownValue[]): Generator<void, KnownValueMatcher> {
  const byValue = new Map<string, string | undefined>();
  const fromVault = new Set<string>();
  for (const { value, name, vault } of values) {
    yield;
    if (!qualifiesAsKnownValue(value, vault)) continue;
    if (vault) fromVault.add(value);
    // First name wins, but a named source beats an anonymous one.
    if (!byValue.has(value) || (byValue.get(value) === undefined && name)) byValue.set(value, name);
  }
  const markerSet = new Set(["[redacted:known]", ...[...new Set(byValue.values())].map(markerFor)]);
  const markers = [...markerSet].join("\n");
  const formsOf = new Map<string, string[]>();
  for (const value of byValue.keys()) {
    formsOf.set(value, textForms(value, fromVault.has(value)));
    yield;
  }
  // A form that stands in a marker is not looked for, or redacting a text twice would redact its markers.
  const inMarkers = yield* standingIn(markers, formsOf.values());
  for (const value of inMarkers) byValue.delete(value);
  const buckets = new Map<number, Entry[]>();
  let minLength = Infinity;
  for (const [value, name] of byValue) {
    const marker = markerFor(name);
    for (const form of formsOf.get(value)!) {
      if (inMarkers.has(form)) continue;
      const key = prefixKey(form, 0);
      const list = buckets.get(key);
      const entry = { value: form, marker, name };
      if (list) list.push(entry);
      else buckets.set(key, [entry]);
      minLength = Math.min(minLength, form.length);
    }
    yield;
  }
  for (const [key, list] of buckets) {
    if (list.length === 1) continue;
    buckets.set(key, yield* sortBucket(list));
    yield;
  }
  return { size: byValue.size, minLength, buckets, markers: markerSet };
}

export function buildMatcher(values: KnownValue[]): KnownValueMatcher {
  const steps = matcherSteps(values);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** How long a build holds the loop before other work gets its turn. */
const PIECE_MS = 20;

/** buildMatcher a piece at a time. Null once `dropped` says nobody wants the result any more. */
export const buildInPieces = (values: KnownValue[], dropped: () => boolean): Promise<KnownValueMatcher | null> => runInPieces(matcherSteps(values), dropped);

/** Runs the steps with a turn of the loop every PIECE_MS; null once `dropped`. */
export async function runInPieces<T>(steps: Generator<void, T>, dropped: () => boolean = () => false): Promise<T | null> {
  for (let until = performance.now() + PIECE_MS; ; ) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() < until) continue;
    await new Promise<void>((r) => setImmediate(r));
    if (dropped()) return null;
    until = performance.now() + PIECE_MS;
  }
}

// A marker a pass before this one left. Its name may hold a value one list
// knows and the other wrote, so nothing is looked for inside it.
const MARKER_RE = /\[redacted:known(?::([A-Za-z0-9_.-]{1,64}))?\]/y;

/** The known values in force: this machine's, the ones a build in pieces does not hold yet, and the Vault's digests. */
export type KnownLists = { matcher: KnownValueMatcher; also?: KnownValueMatcher | null; digests?: DigestMatcher | null };

/** Each match in `text` of any list, left to right, longest first and never overlapping; the Vault's name wins a tie. One that `onMatch` answers false to is passed over, and what starts inside it is still looked at. */
export function scan(text: string, { matcher, also, digests }: KnownLists, onMatch: (at: number, length: number, marker: string, name?: string) => unknown): void {
  const hits = digests?.find(text) ?? [];
  const end = Math.max(text.length - Math.min(matcher.minLength, also?.minLength ?? Infinity), hits.at(-1)?.at ?? -1) + 1;
  let next = 0;
  for (let i = 0; i < end; i++) {
    const key = prefixKey(text, i);
    const bucket = matcher.buckets.get(key);
    let entry = bucket && standingAt(bucket, text, i);
    const second = also?.buckets.get(key);
    const other = second && standingAt(second, text, i);
    if (other && !(entry && entry.value.length >= other.value.length)) entry = other;
    while (next < hits.length && hits[next]!.at < i) next++;
    const hit = hits[next]?.at === i ? hits[next]! : undefined;
    if (hit && !(entry && entry.value.length > hit.length)) {
      if (onMatch(i, hit.length, markerFor(hit.name), hit.name) !== false) i += hit.length - 1;
    } else if (entry) {
      if (onMatch(i, entry.value.length, entry.marker, entry.name) !== false) i += entry.value.length - 1;
    } else if (digests && text[i] === "[") {
      MARKER_RE.lastIndex = i;
      const marker = MARKER_RE.exec(text);
      if (marker && (marker[1] === undefined || digests.markers.has(marker[0]) || matcher.markers.has(marker[0]) || also?.markers.has(marker[0]))) i += marker[0].length - 1;
    }
  }
}

/** A markdown table's divider row, trimmed: cells of dashes, a colon at either end, with a pipe after each (the last one's is optional). */
const TABLE_DIVIDER_RE = /^\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?)?$/;
/** A pipe between cells; one behind a backslash is text. */
const PIPE_RE = /(?<!\\)\|/;
/** A quote that starts or ends a JSON string, with the escaped backslashes before it. */
const JSON_QUOTE_RE = /(?<!\\)(?:\\\\)*"/;
/** How many cells a table row has. */
const cellsIn = (row: string) => row.replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(PIPE_RE).length;

/**
 * Whether a match is part of a table's layout: it lies in a divider row that
 * stands under a header with as many cells, which is what makes markdown draw
 * a table. A stored document with a table makes its divider a known value, and
 * redacting it would break every table of that shape. The stored file cannot
 * tell such a row from a password of dashes and pipes; the text around the
 * match can, so anywhere else it stays redacted. A tool's input comes as one
 * line of JSON, its line breaks written `\n`: there a quote with no backslash
 * is where a string starts or ends, and a table's first and last row with it.
 */
function tableLayoutIn(text: string): (at: number, value: string) => boolean {
  const json = !text.includes("\n");
  const lineBreak = json ? "\\n" : "\n";
  const lineStart = (at: number) => {
    const before = at < 0 ? -1 : text.lastIndexOf(lineBreak, at);
    return before < 0 ? 0 : before + lineBreak.length;
  };
  let from = 0;
  let to = -1;
  let dividerEnd = -1;
  return (at, value) => {
    if (!/^[\s|:-]+$/.test(value)) return false;
    if (at < from || at >= to) {
      from = lineStart(at - lineBreak.length);
      to = text.indexOf(lineBreak, at);
      if (to < 0) to = text.length;
      const line = text.slice(from, to);
      const shown = json ? line.split(JSON_QUOTE_RE, 1)[0]! : line;
      const row = shown.replace(/^[\s>]+/, "").trimEnd();
      const above = from - lineBreak.length;
      const lineAbove = from ? text.slice(lineStart(above - lineBreak.length), above) : "";
      const header = (json ? lineAbove.split(JSON_QUOTE_RE).pop()! : lineAbove).replace(/^(?:[\s>]|[-*+]\s|\d+[.)]\s)+/, "").trimEnd();
      // Only a pipe shows that the line above is a header: prose reads as one cell, as wide as `|---|`.
      dividerEnd = PIPE_RE.test(header) && TABLE_DIVIDER_RE.test(row) && cellsIn(row) === cellsIn(header) ? from + shown.length : -1;
    }
    return at + value.length <= dividerEnd;
  };
}

export function redactWithMatcher(text: string, matcher: KnownValueMatcher, also: KnownValueMatcher | null = null, digests: DigestMatcher | null = null): string {
  let out = "";
  let last = 0;
  const isTableLayout = tableLayoutIn(text);
  scan(text, { matcher, also, digests }, (at, length, marker) => {
    if (isTableLayout(at, text.slice(at, at + length))) return false;
    out += text.slice(last, at) + marker;
    last = at + length;
  });
  return last === 0 ? text : out + text.slice(last);
}
