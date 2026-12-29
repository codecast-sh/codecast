// What the known-value redaction (knownValueRedaction.ts) is built from. First
// the matcher: which values count, the forms text carries them in, and finding
// them in a text. Below it, how the files that hold values are read.

import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { atomicWriteFile } from "./atomicWrite.js";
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

// File reads that may never answer: a folder on a dead network drive, or one a
// wedged macOS privacy service guards. Each holds one of the few threads that
// all async file reads share, so a few run at a time.

/** A folder's .env files cannot be read for now. It carries no `code`: whoever reads a transcript takes EACCES for the transcript's own. */
export const FOLDER_NOT_READABLE = "folder not readable yet";
export class FolderNotReadableError extends Error {
  constructor() {
    super(FOLDER_NOT_READABLE);
    this.name = "FolderNotReadableError";
  }
}

export class BoundedReads {
  private out = 0;
  private unanswered = 0;
  private waiting: Array<{ go: () => void; refuse: () => void }> = [];

  constructor(private readonly answerMs: number, private readonly slots = 2) {}

  /** Run `read` in its turn. Throws at once while every slot is held by a read without an answer. */
  async run<T>(read: () => Promise<T>): Promise<T> {
    if (this.unanswered >= this.slots) throw new FolderNotReadableError();
    if (this.out < this.slots) this.out++;
    else await new Promise<void>((go, reject) => this.waiting.push({ go, refuse: () => reject(new FolderNotReadableError()) }));
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      if (++this.unanswered >= this.slots) for (const { refuse } of this.waiting.splice(0)) refuse();
    }, this.answerMs);
    timer.unref?.();
    try {
      return await read();
    } finally {
      clearTimeout(timer);
      if (late) this.unanswered--;
      const next = this.waiting.shift();
      if (next) next.go(); // the slot goes on to it
      else this.out--;
    }
  }
}

/** Tries of one thing: one at a time, shared by all who ask, and after a failure a pause that grows. */
export class SpacedTry {
  private running: Promise<void> | null = null;
  private startedAt = 0;
  private failures = 0;
  private nextAt = -Infinity;

  constructor(private readonly work: () => Promise<void>, private readonly timings: { answerMs: number; retryMs: number; retryMaxMs: number }) {}

  /** The try that runs, or a new one. Rejects once it has taken `answerMs`; it goes on by itself. */
  async ask(): Promise<void> {
    const now = performance.now();
    if (!this.running && now < this.nextAt) throw new FolderNotReadableError();
    if (!this.running) {
      this.startedAt = now;
      this.running = this.work().then(() => { this.failures = 0; }, () => {
        this.nextAt = performance.now() + Math.min(this.timings.retryMs * 2 ** this.failures++, this.timings.retryMaxMs);
        throw new FolderNotReadableError();
      }).finally(() => { this.running = null; });
      this.running.catch(() => {});
    }
    const left = this.startedAt + this.timings.answerMs - now;
    if (left <= 0) throw new FolderNotReadableError();
    await inTime(this.running, left);
  }
}

/** What `work` gives, or a FolderNotReadableError after `ms`. */
export function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new FolderNotReadableError()), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// The values parsed from each file the known-value store reads, reused while
// the file's mtime and size hold, so a boot that tracks many cwds one by one
// rereads only what changed. A read that fails for a reason that may pass keeps
// the values from before, and is tried again off the loop.

export type Collector = (text: string) => KnownValue[];

/** One state of a file. `read`: its last read went through, or it has nothing to give. `failed`: that read did not, and `values` are from before: they stay hidden, and the file may hold others by now. */
type Parsed = { mtimeMs: number; size: number; values: KnownValue[]; read?: boolean; failed?: boolean; gone?: boolean };

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";
export const isGone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes(codeOf(e));
/** Neither gone, nor closed to this user, nor a link in a circle. */
export const mayPass = (e: unknown) => !isGone(e) && !["EACCES", "EPERM", "ELOOP"].includes(codeOf(e));

const isSmallFile = (st: fs.Stats) => st.isFile() && st.size <= 1024 * 1024;
const nothing = (gone: boolean): Parsed => ({ mtimeMs: -1, size: -1, values: [], read: true, gone });

export class ParsedFiles {
  private states = new Map<string, Parsed>();
  private rereading = new Set<string>();

  constructor(private readonly reads: BoundedReads) {}

  has(file: string): boolean {
    return this.states.has(file);
  }

  isRead(file: string): boolean {
    return !!this.states.get(file)?.read;
  }

  isGone(file: string): boolean {
    return !!this.states.get(file)?.gone;
  }

  /** The file's values now, opened on the loop once per state of the file. */
  now(file: string, collect: Collector): KnownValue[] {
    const before = this.states.get(file);
    let st: fs.Stats | undefined;
    let next: Parsed;
    try {
      st = fs.statSync(file);
      if (before && ((before.mtimeMs === st.mtimeMs && before.size === st.size) || (before.failed && before.mtimeMs < 0))) return before.values;
      next = { mtimeMs: st.mtimeMs, size: st.size, values: isSmallFile(st) ? collect(fs.readFileSync(file, "utf-8")) : [], read: true };
    } catch (e) {
      next = this.after(e, before, st);
    }
    this.states.set(file, next);
    return next.values;
  }

  /** The file's state, read off the loop. `set` puts it in place. */
  async read(file: string, collect: Collector): Promise<Parsed> {
    let st: fs.Stats | undefined;
    try {
      return await this.reads.run(async () => {
        st = await fs.promises.stat(file);
        const values = isSmallFile(st) ? collect(await fs.promises.readFile(file, "utf-8")) : [];
        return { mtimeMs: st.mtimeMs, size: st.size, values, read: true };
      });
    } catch (e) {
      return this.after(e, this.states.get(file), st);
    }
  }

  private after(e: unknown, before: Parsed | undefined, st: fs.Stats | undefined): Parsed {
    const at = st && { mtimeMs: st.mtimeMs, size: st.size };
    if (e instanceof FolderNotReadableError || mayPass(e)) return { ...(before ?? { mtimeMs: -1, size: -1, values: [] }), ...at, read: false, failed: true };
    return { ...nothing(isGone(e)), ...at };
  }

  set(found: Map<string, Parsed>): void {
    for (const [file, state] of found) this.states.set(file, state);
  }

  /** Try each file again whose last read failed. `landed` is called for each that went through. */
  retryFailed(files: Array<{ file: string; collect: Collector }>, landed: () => void): void {
    for (const { file, collect } of files) {
      if (!this.states.get(file)?.failed || this.rereading.has(file)) continue;
      this.rereading.add(file);
      void this.read(file, collect).then((state) => {
        this.rereading.delete(file);
        if (!this.states.get(file)?.failed) return;
        this.states.set(file, state);
        if (!state.failed) landed();
      });
    }
  }

  keepOnly(files: Set<string>): void {
    for (const file of this.states.keys()) if (!files.has(file)) this.states.delete(file);
  }
}

// The folders that hold .env files, with those files' paths, over a restart:
// a session's queued messages may go before anything names its folder again.
// It holds paths and never a value.

const isList = (files: unknown): files is string[] => Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === "string");

export class EnvFolderList {
  private moved = false;
  // A write failed: the next one is the minute's.
  private failed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly file: string;

  /** `folders` says what the list is to hold, asked at each write. */
  constructor(configDir: string, private readonly folders: () => Iterable<[string, string[]]>, private readonly log?: (line: string) => void) {
    this.file = path.join(configDir, "env-folders.json");
  }

  read(): Map<string, string[]> {
    try {
      return new Map(Object.entries(JSON.parse(fs.readFileSync(this.file, "utf8"))).filter((row): row is [string, string[]] => isList(row[1])));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") this.log?.(`[KNOWN-VALUES] the list of folders with .env files could not be read (${code ?? "it is damaged"}) and counts as empty`);
      return new Map();
    }
  }

  /** The folders are others than those on disk. */
  touch(): void {
    this.moved = true;
  }

  /** Write the list if it moved. After a failed write only the minute's tick (`again`) tries. */
  save(again = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.moved || (this.failed && !again)) return;
    try {
      atomicWriteFile(this.file, JSON.stringify(Object.fromEntries(this.folders())), { mode: 0o600 });
      this.moved = this.failed = false;
    } catch (e) {
      if (!this.failed) this.log?.(`[KNOWN-VALUES] the list of folders with .env files could not be written (${(e as NodeJS.ErrnoException)?.code ?? "unknown error"})`);
      this.failed = true;
    }
  }

  /** One write for the many folders a start names in a row. */
  saveSoon(): void {
    if (!this.moved || this.failed || this.timer) return;
    this.timer = setTimeout(() => this.save(), 1_000);
    this.timer.unref?.();
  }
}
