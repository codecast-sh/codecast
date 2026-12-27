// Redaction by known value, the second half of transcript redaction.
//
// secretRedaction.ts catches secrets by SHAPE. A secret with none (a random
// password, an internal token) passes it, so the daemon collects the secret
// values on this machine (its environment, codecast's config, the standard
// credential files, the .env files of live sessions' cwds) plus every Vault
// value its user can read (secrets/redactionSource.ts), and replaces every
// exact occurrence before a transcript syncs.
//
// Rules:
//  - Values live only in memory. Logs name sources and counts, never a value.
//  - Only CREDENTIAL_FILES, codecast's config dir, and `.env` / `.env.*` in a
//    tracked cwd (and its git root) are read.
//  - Length floors keep words from being "secrets": 8 chars, 12 if all digits,
//    16 if letters only (`development`, `postgres_user`). A Vault value needs
//    only SECRET_REDACTION_MIN: a person put it there. The word a program
//    writes for a missing value (isMissingValue) never counts.
//  - Each value matches as written and JSON-escaped once and twice (tool input
//    syncs stringified). A Vault value also matches base64 and base64url at
//    each byte alignment (Basic auth) and percent-encoded (URL userinfo), as
//    verbose clients under `cast vault run` print it. Encoded forms need
//    MIN_LENGTH.
//  - Matches are exact, longest first, non-overlapping, and become
//    `[redacted:known]` or `[redacted:known:NAME]`. A value inside a marker is
//    dropped, so a second pass is a no-op.
//
// The store is empty until the daemon calls startKnownValueRedaction, so
// redactKnownValues is a pass-through in every other process.

import * as fs from "node:fs";
import * as path from "node:path";
import { mapLimit } from "@codecast/shared/async";
import { SECRET_REDACTION_MAX, SECRET_REDACTION_MIN, isCredentialName, isMissingValue, parseDotenv } from "@codecast/shared/contracts/secretRules";

export const extraSecrets: { of: (() => string[]) | null } = { of: null };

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

/** The password (and user:password pair) inside a URL's userinfo, if any. */
function urlCredentials(value: string, name: string | undefined, out: KnownValue[], vault = false): void {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/\s:@]+):([^/\s@]+)@/i.exec(value);
  if (!m) return;
  let password = m[2];
  try { password = decodeURIComponent(password); } catch {}
  const from = vault ? ({ name, vault: true } as const) : { name };
  out.push({ value: m[2], ...from }, { value: password, ...from });
}

function add(out: KnownValue[], value: string | undefined | null, name?: string, vault = false): void {
  if (typeof value !== "string") return;
  const v = value.trim();
  if (!v) return;
  out.push(vault ? { value: v, name, vault: true } : { value: v, name });
  urlCredentials(v, name, out, vault);
}

// ---------------------------------------------------------------------------
// Collectors. Each takes file text (or an env map) and returns candidates;
// the floors are applied once, when the matcher is built.

/** Environment variables whose names mark them as credentials, plus URL passwords in any variable. */
export function collectFromEnv(env: Record<string, string | undefined>): KnownValue[] {
  const out: KnownValue[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (isCredentialName(name)) add(out, value, name);
    else urlCredentials(value.trim(), name, out);
  }
  return out;
}

/** A value that looks generated rather than written: long, mixed letters and digits, no spaces. */
function looksRandom(value: string): boolean {
  return value.length >= 16 && !/\s/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

/**
 * A .env file. Secret-named variables, URL passwords, and values that look
 * generated. Plain configuration (`NEXT_PUBLIC_URL=https://…`, `NODE_ENV=…`)
 * stays visible: redacting a public URL everywhere it appears in a transcript
 * would cost readability and protect nothing.
 */
export function collectFromDotenv(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  for (const [name, value] of parseDotenv(text)) {
    if (isCredentialName(name) || looksRandom(value)) add(out, value, name);
    else urlCredentials(value, name, out);
  }
  return out;
}

/** ~/.netrc: the token after each `password` (and `account`) keyword. */
export function collectFromNetrc(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  const tokens = text.split(/\s+/);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === "password" || tokens[i] === "account") add(out, tokens[i + 1], "netrc");
  }
  return out;
}

/**
 * `key <sep> value` lines whose key is credential-named. `sep` is the format's
 * separator: `=` for ini-style files (aws, npmrc), `:` for yaml (gh, kube),
 * either for pypirc. An npmrc key carries a registry scope
 * (`//registry.npmjs.org/:_authToken`); only the part after the last colon names it.
 */
export function collectFromKeyValueLines(text: string, sep: "=" | ":" | "=:", extraKeys: RegExp | null = null): KnownValue[] {
  const out: KnownValue[] = [];
  const re = sep === "="
    ? /^\s*([^\s=#;][^=]*?)\s*=\s*(.+?)\s*$/
    : sep === ":"
      ? /^\s*-?\s*([\w.-]+)\s*:\s*(.+?)\s*$/
      : /^\s*([\w.-]+)\s*[=:]\s*(.+?)\s*$/;
  for (const raw of text.split(/\r?\n/)) {
    const m = re.exec(raw);
    if (!m) continue;
    const keyName = m[1].replace(/^.*:/, "");
    if (!isCredentialName(keyName) && !(extraKeys && extraKeys.test(keyName))) continue;
    add(out, m[2].replace(/^["']|["']$/g, ""), keyName.replace(/^_+/, ""));
  }
  return out;
}

/** ~/.codecast/provider-keys.json: `{ providerId: apiKey }`, every value a key. */
export function collectFromProviderKeys(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return out; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [id, v] of Object.entries(parsed)) if (typeof v === "string") add(out, v, `${id}-key`);
  return out;
}

/** ~/.codecast/access-headers.json: `{ servers: { origin: [{ name, value }] } }`, every value an access proxy credential. */
export function collectFromAccessHeaders(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return out; }
  // Read as written, not validated: a value that fails the send-time rules is still a secret to keep out of a sync.
  for (const rows of Object.values(parsed?.servers ?? {})) {
    if (Array.isArray(rows)) for (const row of rows) if (typeof row?.value === "string") add(out, row.value, String(row?.name ?? "access-header"));
  }
  return out;
}

/** ~/.codecast/client-certs.json: `{ servers: { origin: { cert, key } or { p12 }, passphrase? } }`, every passphrase opens a private key. The rest is file paths. */
export function collectFromClientCerts(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return out; }
  for (const row of Object.values(parsed?.servers ?? {}) as any[]) if (typeof row?.passphrase === "string") add(out, row.passphrase, "client-cert-passphrase");
  return out;
}

/** ~/.docker/config.json: auths.*.auth (base64 user:pass) and identity/registry tokens. */
export function collectFromDockerConfig(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return out; }
  for (const entry of Object.values(parsed?.auths ?? {}) as any[]) {
    if (!entry || typeof entry !== "object") continue;
    add(out, entry.auth, "docker auth");
    add(out, entry.identitytoken, "docker identitytoken");
    add(out, entry.registrytoken, "docker registrytoken");
    add(out, entry.password, "docker password");
    if (typeof entry.auth === "string") {
      const decoded = Buffer.from(entry.auth, "base64").toString("utf-8");
      const colon = decoded.indexOf(":");
      if (colon > 0) add(out, decoded.slice(colon + 1), "docker password");
    }
  }
  return out;
}

/** Credential-named string fields anywhere in a JSON document (codecast's config). */
export function collectFromJson(text: string): KnownValue[] {
  const out: KnownValue[] = [];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return out; }
  const walk = (node: unknown, key: string | null, depth: number) => {
    if (depth > 6 || node == null) return;
    if (typeof node === "string") { if (key && isCredentialName(key)) add(out, node, key); return; }
    if (typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, Array.isArray(node) ? key : k, depth + 1);
  };
  walk(parsed, null, 0);
  return out;
}

type Collector = (text: string) => KnownValue[];

/** Every credential file read, relative to HOME. Nothing outside this list (plus codecast's dir and session .env files) is read. */
export const CREDENTIAL_FILES: Array<{ rel: string; collect: Collector }> = [
  { rel: ".netrc", collect: collectFromNetrc },
  { rel: ".aws/credentials", collect: (t) => collectFromKeyValueLines(t, "=", /^aws_(?:access_key_id|secret_access_key|session_token)$/i) },
  { rel: ".config/gh/hosts.yml", collect: (t) => collectFromKeyValueLines(t, ":") },
  { rel: ".npmrc", collect: (t) => collectFromKeyValueLines(t, "=", /^_auth$/) },
  { rel: ".pypirc", collect: (t) => collectFromKeyValueLines(t, "=:") },
  { rel: ".docker/config.json", collect: collectFromDockerConfig },
  { rel: ".kube/config", collect: (t) => collectFromKeyValueLines(t, ":", /^client-key-data$/) },
];

// ---------------------------------------------------------------------------
// Matcher. Values are bucketed by a 31-bit hash of their first four UTF-16
// units, so a scan costs one Map probe per text position and a startsWith only
// on real prefix hits. Buckets hold longest values first, so the first hit at a
// position is the longest match there.

const markerFor = (name?: string) => {
  const label = name?.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
  return label ? `[redacted:known:${label}]` : "[redacted:known]";
};

type Entry = { value: string; marker: string; name?: string };
/** `size` counts distinct values; `minLength` is the shortest text form any of them takes. */
export type KnownValueMatcher = { size: number; minLength: number; buckets: Map<number, Entry[]> };

/** A value as text can carry it: as written, then escaped once and twice for a JSON string; a Vault value encoded too (encodedForms). */
function textForms(value: string, vault?: boolean): string[] {
  const forms = [value];
  for (let i = 0; i < 2; i++) {
    const escaped = JSON.stringify(forms[forms.length - 1]).slice(1, -1);
    if (escaped === forms[forms.length - 1]) break;
    forms.push(escaped);
  }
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
  const uri = encodeURIComponent(value);
  out.push(uri, uri.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
  return [...new Set(out)].filter((form) => form !== value && form.length >= MIN_LENGTH);
}

// Kept in small-integer range so Map probes stay on V8's fast path.
const prefixKey = (s: string, i: number) =>
  (Math.imul(Math.imul(Math.imul(s.charCodeAt(i), 31) + s.charCodeAt(i + 1), 31) + s.charCodeAt(i + 2), 31) + s.charCodeAt(i + 3)) & 0x3fffffff;

/** Which of `forms` stand anywhere in `text`, in one walk of it: searching it for each form in turn takes the square of
 *  their number, and with tens of thousands of values held the daemon's loop for seconds at every rebuild. */
function standingIn(text: string, forms: string[]): Set<string> {
  const byKey = new Map<number, string[]>();
  for (const form of new Set(forms)) {
    const key = prefixKey(form, 0);
    const list = byKey.get(key);
    if (list) list.push(form);
    else byKey.set(key, [form]);
  }
  const found = new Set<string>();
  for (let i = 0; i < text.length; i++) for (const form of byKey.get(prefixKey(text, i)) ?? []) if (text.startsWith(form, i)) found.add(form);
  return found;
}

export function buildMatcher(values: KnownValue[]): KnownValueMatcher {
  const byValue = new Map<string, string | undefined>();
  const fromVault = new Set<string>();
  for (const { value, name, vault } of values) {
    if (!qualifiesAsKnownValue(value, vault)) continue;
    if (vault) fromVault.add(value);
    // First name wins, but a named source beats an anonymous one.
    if (!byValue.has(value) || (byValue.get(value) === undefined && name)) byValue.set(value, name);
  }
  const markers = ["[redacted:known]", ...new Set([...byValue.values()].map(markerFor))].join("\n");
  const formsOf = new Map([...byValue.keys()].map((value) => [value, textForms(value, fromVault.has(value))]));
  // A form that stands in a marker is not looked for, or redacting a text twice would redact its markers.
  const inMarkers = standingIn(markers, [...formsOf.values()].flat());
  for (const value of byValue.keys()) if (inMarkers.has(value)) byValue.delete(value);
  const buckets = new Map<number, Entry[]>();
  let minLength = Infinity;
  for (const [value, name] of byValue) {
    for (const form of formsOf.get(value)!) {
      if (inMarkers.has(form)) continue;
      const key = prefixKey(form, 0);
      const list = buckets.get(key) ?? [];
      list.push({ value: form, marker: markerFor(name), name });
      buckets.set(key, list);
      minLength = Math.min(minLength, form.length);
    }
  }
  for (const list of buckets.values()) list.sort((a, b) => b.value.length - a.value.length);
  return { size: byValue.size, minLength, buckets };
}

/** Each match in `text`, left to right, longest first and never overlapping. */
function scan(text: string, matcher: KnownValueMatcher, onMatch: (at: number, entry: Entry) => void): void {
  if (!matcher.size || text.length < matcher.minLength) return;
  const { buckets } = matcher;
  const end = text.length - matcher.minLength + 1;
  for (let i = 0; i < end; i++) {
    const list = buckets.get(prefixKey(text, i));
    if (!list) continue;
    for (const entry of list) {
      if (text.startsWith(entry.value, i)) {
        onMatch(i, entry);
        i += entry.value.length - 1;
        break;
      }
    }
  }
}

export function redactWithMatcher(text: string, matcher: KnownValueMatcher): string {
  let out = "";
  let last = 0;
  scan(text, matcher, (at, entry) => {
    out += text.slice(last, at) + entry.marker;
    last = at + entry.value.length;
  });
  return last === 0 ? text : out + text.slice(last);
}

// ---------------------------------------------------------------------------
// The daemon's store.

let active: KnownValueMatcher | null = null;

/** Replace exact occurrences of this machine's known secret values. A pass-through until the daemon starts the store. */
export function redactKnownValues(text: string): string {
  return active ? redactWithMatcher(text, active) : text;
}

/** The names of the known values in `text` ("" for an unnamed one), never the values. Empty until the daemon starts the store. */
export function knownValueNames(text: string): string[] {
  const names = new Set<string>();
  if (active) scan(text, active, (_, entry) => names.add(entry.name ?? ""));
  return [...names];
}

/** Test seam: install values directly (null clears). */
export function setKnownValuesForTest(values: KnownValue[] | null): void {
  active = values ? buildMatcher(values) : null;
}

export type KnownValueSources = {
  home: string;
  configDir: string;
  env: () => Record<string, string | undefined>;
  /** Working directories of live sessions, read on each refresh. */
  cwds?: () => Iterable<string>;
  /** Decrypted codecast credentials (config.json's auth_token is encrypted at rest). */
  codecastSecrets?: () => Array<string | undefined>;
  /** Named values held in memory and refreshed off the network: the Vault (secrets/redactionSource.ts). */
  vault?: {
    values: () => KnownValue[];
    refresh: () => Promise<boolean>;
    /** Whether a poll has said what the values are; absent counts as yes. */
    settled?: () => boolean;
    /** Why the last poll said nothing, in plain words; null once one has. */
    lastError?: () => string | null;
  };
  log?: (line: string) => void;
  /** A line worth finding later, off this machine too; `log` when absent. */
  warn?: (line: string) => void;
  /** The wait's timings, shorter in tests. */
  settle?: { retryMs?: number; warnMs?: number; warnAgainMs?: number };
};

function readSmall(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

/** The git root above `dir`, or null. Stops at the filesystem root. */
function gitRoot(dir: string): string | null {
  let cur = dir;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(cur, ".git"))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}

const ENV_FILE_RE = /^\.env(?:\.(?!example$|sample$|template$|dist$|defaults$)[A-Za-z0-9_.-]+)?$/;

const envFilesFrom = (dir: string, names: string[]) => names.filter((f) => ENV_FILE_RE.test(f)).map((f) => path.join(dir, f));

/** `.env` and `.env.*` (not `.env.example` and other templates) directly inside `dir`. */
export function envFilesIn(dir: string): string[] {
  try {
    return envFilesFrom(dir, fs.readdirSync(dir));
  } catch {
    return [];
  }
}

const sameValues = (a: KnownValue[], b: KnownValue[]) =>
  a.length === b.length && a.every((x, i) => x.value === b[i]!.value && x.name === b[i]!.name && x.vault === b[i]!.vault);

const dirIsGone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

// The periodic relist reads one directory at a time. libuv's thread pool has 4
// threads, and a stuck directory holds one until its read fails, so reading
// many at once lets a few stuck folders stall every other async fs call.
const RELIST_CONCURRENCY = 1;

// A directory read this slow means the filesystem is stuck, not busy. On macOS a
// wedged tccd makes every open() of a privacy-protected folder (~/Documents)
// block for about 5s and then fail with EINTR, while stat keeps working. After
// one, new directories are listed only by the async relist for a while.
const SLOW_DIR_READ_MS = 500;
const SLOW_DIR_BACKOFF_MS = 5 * 60_000;

// A daemon starts with no Vault values and gets them with its first poll, a few
// seconds in on most starts. Transcript text waits for that poll, however long
// it takes: polls go on, a little further apart each time, and the log says so.
const SETTLE_RETRY_MS = 3_000;
const SETTLE_RETRY_MAX_MS = 30_000;
const SETTLE_WARN_MS = 60_000;
const SETTLE_WARN_AGAIN_MS = 10 * 60_000;

/** A start still waiting for its first Vault poll: since when, and why the last try did not land. */
export type VaultWait = { since: number; error: string | null };

export class KnownValueStore {
  private cwds = new Set<string>();
  private watched = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private rebuildQueued = false;
  // Set by stop(): a Vault refresh or file poll already in flight then lands
  // on nothing instead of reinstalling a matcher and its file watches.
  private stopped = false;
  // Parsed values per file, reused while the file's mtime and size hold, so a
  // boot that tracks many cwds one by one rereads only what changed.
  private parsed = new Map<string, { mtimeMs: number; size: number; values: KnownValue[] }>();
  // The .env files of each tracked directory (a cwd and its git root), as last
  // listed. A daemon tracks every cwd any transcript ever recorded, thousands
  // for a heavy user, so a rebuild reads this map and never lists a directory:
  // a new directory is listed once when tracked, and refreshDirs relists the
  // set asynchronously on the poll. A read that fails keeps the last listing,
  // so a stuck folder's secrets stay redacted; only a folder that is gone
  // drops them. `dirs` holds every tracked directory, listed or not yet.
  private dirs = new Set<string>();
  private envFiles = new Map<string, string[]>();
  private relisting: Promise<void> | null = null;
  private relistAgain: Promise<void> | null = null;
  private syncReadsBlockedUntil = 0;
  // The values `matcher` was built from (rebuild).
  private built: { values: KnownValue[]; matcher: KnownValueMatcher } | null = null;
  // The last build threw and left the matcher before it: the next poll builds again, changed or not.
  private buildFailed = false;

  // Set by start(): resolves once the first Vault poll's values are in force.
  private settling: Promise<void> = Promise.resolve();
  private waitingSince: number | null = null;

  constructor(private readonly src: KnownValueSources) {}

  /** Resolves once the first Vault poll after a start has its values in force. */
  whenVaultSettled(): Promise<void> {
    return this.settling;
  }

  /** The wait for that poll, or null when it is over. */
  vaultWait(): VaultWait | null {
    if (this.waitingSince === null) return null;
    return { since: this.waitingSince, error: this.buildFailed ? "the list arrived but could not be loaded" : this.src.vault?.lastError?.() ?? null };
  }

  // A store stopped mid-wait never settles: what waited stays unsent, and the next start waits again.
  private async settleVault(): Promise<void> {
    const since = (this.waitingSince = Date.now());
    const { warnMs = SETTLE_WARN_MS, warnAgainMs = SETTLE_WARN_AGAIN_MS, retryMs = SETTLE_RETRY_MS } = this.src.settle ?? {};
    const waited = () => `${Math.round((Date.now() - since) / 1000)}s`;
    const warn = this.src.warn ?? this.src.log;
    let warned = false;
    const say = () => {
      if (this.stopped) return;
      warned = true;
      warn?.(`[KNOWN-VALUES] syncing has waited ${waited()} for the Vault list; last error: ${this.vaultWait()?.error ?? "no answer yet"}`);
      timer = setTimeout(say, warnAgainMs);
    };
    let timer = setTimeout(say, warnMs);
    for (let delay = retryMs; ; delay = Math.min(delay * 2, SETTLE_RETRY_MAX_MS)) {
      await this.refreshVault();
      if (this.stopped) { clearTimeout(timer); return new Promise(() => {}); }
      if (!this.buildFailed && (this.src.vault?.settled?.() ?? true)) break;
      await new Promise((r) => setTimeout(r, delay));
    }
    clearTimeout(timer);
    this.waitingSince = null;
    if (warned) warn?.(`[KNOWN-VALUES] Vault list loaded after ${waited()}; syncing goes on`);
  }

  /** Files this store reads: credential files, codecast config, and session .env files. No directory is listed here. */
  files(): Array<{ file: string; collect: Collector }> {
    const files = CREDENTIAL_FILES.map(({ rel, collect }) => ({ file: path.join(this.src.home, rel), collect }));
    files.push({ file: path.join(this.src.configDir, "config.json"), collect: collectFromJson });
    files.push({ file: path.join(this.src.configDir, "provider-keys.json"), collect: collectFromProviderKeys });
    files.push({ file: path.join(this.src.configDir, "access-headers.json"), collect: collectFromAccessHeaders });
    files.push({ file: path.join(this.src.configDir, "client-certs.json"), collect: collectFromClientCerts });
    for (const list of this.envFiles.values()) for (const file of list) files.push({ file, collect: collectFromDotenv });
    return files;
  }

  /**
   * Track a cwd and its git root, listing directories not seen before on the
   * loop so a session's first message is covered. While reads are stuck a new
   * directory is left for the async relist. Says whether a .env file was found
   * and whether a directory was left unlisted.
   */
  private addCwd(cwd: string): { found: boolean; deferred: boolean } {
    const out = { found: false, deferred: false };
    if (this.cwds.has(cwd)) return out;
    this.cwds.add(cwd);
    const root = gitRoot(cwd);
    for (const dir of root && root !== cwd ? [cwd, root] : [cwd]) {
      this.dirs.add(dir);
      if (this.envFiles.has(dir)) continue;
      const started = Date.now();
      if (started < this.syncReadsBlockedUntil) {
        out.deferred = true;
        continue;
      }
      try {
        const list = envFilesFrom(dir, fs.readdirSync(dir));
        this.envFiles.set(dir, list);
        if (list.length) out.found = true;
      } catch (e) {
        if (dirIsGone(e)) this.envFiles.set(dir, []);
        else out.deferred = true;
      }
      const took = Date.now() - started;
      if (took >= SLOW_DIR_READ_MS) {
        this.syncReadsBlockedUntil = Date.now() + SLOW_DIR_BACKOFF_MS;
        this.src.log?.(`[KNOWN-VALUES] listing ${dir} took ${took}ms; listing new directories only in the background for ${SLOW_DIR_BACKOFF_MS / 60_000} min`);
      }
    }
    return out;
  }

  /**
   * Relist every tracked directory without blocking the loop, and rebuild if any
   * .env file came or went. A call during a pass gets one more pass after it, so
   * what it awaits read the disk after the call.
   */
  refreshDirs(): Promise<void> {
    if (this.relisting) return (this.relistAgain ??= this.relisting.then(() => { this.relistAgain = null; return this.refreshDirs(); }));
    const dirs = [...this.dirs];
    const run = async () => {
      let changed = false;
      await mapLimit(dirs, RELIST_CONCURRENCY, async (dir) => {
        if (this.stopped) return;
        let list: string[];
        try {
          list = envFilesFrom(dir, await fs.promises.readdir(dir));
        } catch (e) {
          if (!dirIsGone(e)) return;
          list = [];
        }
        const prev = this.envFiles.get(dir);
        if (!prev || prev.length !== list.length || prev.some((f, i) => f !== list[i])) {
          this.envFiles.set(dir, list);
          if (list.length || prev?.length) changed = true;
        }
      });
      if (changed && !this.stopped) this.rebuild();
    };
    this.relisting = run().finally(() => { this.relisting = null; });
    return this.relisting;
  }

  collect(): KnownValue[] {
    // Vault values first: the first name wins, so a value also held in an env
    // var or a .env file still reads as the secret's Vault name.
    const values: KnownValue[] = [];
    for (const { value, name } of this.src.vault?.values() ?? []) add(values, value, name, true);
    values.push(...collectFromEnv(this.src.env()));
    for (const secret of this.src.codecastSecrets?.() ?? []) add(values, secret, "codecast");
    for (const secret of extraSecrets.of?.() ?? []) add(values, secret, "codecast");
    const seen = new Set<string>();
    for (const { file, collect } of this.files()) {
      seen.add(file);
      let st: fs.Stats;
      try { st = fs.statSync(file); } catch { this.parsed.delete(file); continue; }
      let hit = this.parsed.get(file);
      if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
        const text = readSmall(file);
        hit = { mtimeMs: st.mtimeMs, size: st.size, values: text == null ? [] : collect(text) };
        this.parsed.set(file, hit);
      }
      values.push(...hit.values);
    }
    for (const file of this.parsed.keys()) if (!seen.has(file)) this.parsed.delete(file);
    return values;
  }

  /**
   * Collect the values again and install a matcher for them. Building one takes
   * most of a second for 23,000 Vault values, on the loop, so the installed one
   * stays while the values are the same: the minute tick usually changes
   * nothing, and every caller that waited on one Vault poll asks for a rebuild
   * (20 `cast vault` commands in one second froze a daemon for 14 s).
   */
  rebuild(): KnownValueMatcher {
    let matcher: KnownValueMatcher;
    try {
      const values = this.collect();
      if (this.built && this.built.matcher === active && sameValues(this.built.values, values)) {
        this.buildFailed = false;
        this.watchFiles();
        return this.built.matcher;
      }
      matcher = buildMatcher(values);
      this.built = { values, matcher };
      this.buildFailed = false;
    } catch (e) {
      this.buildFailed = true;
      this.src.log?.(`[KNOWN-VALUES] rebuild failed: ${(e as Error)?.message ?? e}`);
      return active ?? buildMatcher([]);
    }
    const before = active?.size ?? -1;
    active = matcher;
    if (matcher.size !== before) this.src.log?.(`[KNOWN-VALUES] ${matcher.size} values from env, credential files, the Vault and ${this.cwds.size} session dirs`);
    this.watchFiles();
    return matcher;
  }

  /** A session's working directory. Loads its .env files now, so its first message is covered. */
  trackCwd(cwd: string | undefined | null): void {
    if (!cwd) return;
    const { found, deferred } = this.addCwd(cwd);
    if (found) this.rebuild();
    if (deferred) void this.refreshDirs();
  }

  start(intervalMs = 60_000): void {
    this.stopped = false;
    this.rebuild();
    this.settling = this.settleVault();
    this.timer = setInterval(() => {
      for (const cwd of this.src.cwds?.() ?? []) if (cwd) this.addCwd(cwd);
      // Only a cwd new since the last tick is listed on the loop; the async
      // relist catches .env files created or removed in the rest.
      this.rebuild();
      void this.refreshDirs();
      this.refreshVault();
    }, intervalMs);
    (this.timer as any).unref?.();
  }

  /** Poll the Vault source and rebuild once its values arrive or change. */
  refreshVault(): Promise<void> {
    if (!this.src.vault) return Promise.resolve();
    return this.src.vault.refresh().then(
      (changed) => { if ((changed || this.buildFailed) && !this.stopped) this.rebuild(); },
      (e) => this.src.log?.(`[KNOWN-VALUES] vault refresh failed: ${(e as Error)?.message ?? e}`),
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const file of this.watched) fs.unwatchFile(file);
    this.watched.clear();
    this.built = null;
    active = null;
  }

  // fs.watchFile polls stat, so it works for files that do not exist yet and
  // survives editors that replace a file on save.
  private watchFiles(): void {
    for (const { file } of this.files()) {
      if (this.watched.has(file)) continue;
      this.watched.add(file);
      fs.watchFile(file, { interval: 5_000, persistent: false }, (cur, prev) => {
        if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
        if (this.rebuildQueued) return;
        this.rebuildQueued = true;
        setTimeout(() => { this.rebuildQueued = false; if (!this.stopped) this.rebuild(); }, 250).unref?.();
      });
    }
  }
}

let store: KnownValueStore | null = null;

/** Start the daemon's store (idempotent). */
export function startKnownValueRedaction(src: KnownValueSources): KnownValueStore {
  if (!store) {
    store = new KnownValueStore(src);
    store.start();
  }
  return store;
}

export const stopKnownValueRedaction = () => { store?.stop(); store = null; };
export const rebuildKnownValues = () => store?.rebuild();

/** Tell the running store about a session's working directory. No-op outside the daemon. */
export function trackKnownValueCwd(cwd: string | undefined | null): void {
  store?.trackCwd(cwd);
}

/** Resolves once this start's Vault values are in force (settleVault). At once in a process with no store. */
export function whenVaultSettled(): Promise<void> {
  return store?.whenVaultSettled() ?? Promise.resolve();
}

/** This start's wait for them, or null when there is none. */
export const vaultWait = (): VaultWait | null => store?.vaultWait() ?? null;

/** whenVaultSettled, asked now. */
export const vaultSettled = (): boolean => vaultWait() === null;

/** Poll the Vault now and rebuild when its values moved; resolves once that landed. No-op outside the daemon. */
export function refreshKnownVault(): Promise<void> {
  return store?.refreshVault() ?? Promise.resolve();
}
