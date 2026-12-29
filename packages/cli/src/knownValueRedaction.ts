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
//  - The Vault's arrive as digests (digestMatcher.ts): this process finds them
//    in a text and cannot say what they are. Only a server too old to send
//    digests sends the values themselves.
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
import { isCredentialName, parseDotenv } from "@codecast/shared/contracts/secretRules";
import type { DigestMatcher } from "./digestMatcher.js";
import {
  BoundedReads, type Collector, EnvFolderList, FolderNotReadableError, type KnownValue, type KnownValueMatcher, ParsedFiles, SpacedTry,
  buildInPieces, buildMatcher, inTime, isGone, mayPass, redactWithMatcher, scan,
} from "./knownValueMatcher.js";

export { type KnownValue, type KnownValueMatcher, buildMatcher, qualifiesAsKnownValue, redactWithMatcher } from "./knownValueMatcher.js";

export const extraSecrets: { of: (() => string[]) | null } = { of: null };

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
// The daemon's store.

let active: KnownValueMatcher | null = null;
/** The values `active` does not hold yet, in force while a matcher that holds them is built. */
let early: KnownValueMatcher | null = null;
/** The Vault's values, as digests. */
let digests: DigestMatcher | null = null;

/** Replace exact occurrences of this machine's known secret values. A pass-through until the daemon starts the store. */
export function redactKnownValues(text: string): string {
  return active ? redactWithMatcher(text, active, early, digests) : text;
}

/** The names of the known values in `text` ("" for an unnamed one), never the values. Empty until the daemon starts the store. */
export function knownValueNames(text: string): string[] {
  const names = new Set<string>();
  if (active) scan(text, { matcher: active, also: early, digests }, (_at, _length, _marker, name) => names.add(name ?? ""));
  return [...names];
}

/** Test seam: install values directly (null clears). */
export function setKnownValuesForTest(values: KnownValue[] | null): void {
  active = values ? buildMatcher(values) : null;
  early = digests = null;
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
    /** The same list as digests, from a server that sends them; `values` is empty then. */
    digests?: () => DigestMatcher | null;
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
  /** The timings of a folder's own reads, shorter in tests. */
  reads?: { answerMs?: number; retryMs?: number; retryMaxMs?: number };
};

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

// The periodic relist reads one directory at a time. libuv's thread pool has 4
// threads, and a stuck directory holds one until its read fails, so reading
// many at once lets a few stuck folders stall every other async fs call.
const RELIST_CONCURRENCY = 1;

// A directory read this slow means the filesystem is stuck, not busy. On macOS a
// wedged tccd makes every open() of a privacy-protected folder (~/Documents)
// block for about 5s and then fail with EINTR, while stat keeps working. After
// one, each new directory is read on its own off the loop for a while.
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
  /** Each tracked cwd, with the directories it stands for: itself and its git root. */
  private cwds = new Map<string, string[]>();
  private watched = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private rebuildQueued = false;
  // Set by stop(): a Vault refresh or file poll already in flight then lands
  // on nothing instead of reinstalling a matcher and its file watches.
  private stopped = false;
  private parsed: ParsedFiles;
  // The .env files of each tracked directory (a cwd and its git root), as last
  // listed. A daemon tracks every cwd any transcript ever recorded, thousands
  // for a heavy user, so a rebuild reads this map and never lists a directory:
  // a new directory is listed once when tracked, and refreshDirs relists the
  // set asynchronously on the poll. A read that fails keeps the last listing,
  // so a stuck folder's secrets stay redacted; only a folder that is gone
  // drops them. `dirs` holds every tracked directory, listed or not yet.
  private dirs = new Set<string>();
  private envFiles = new Map<string, string[]>();
  // What the start before this one knew (EnvFolderList), of folders no
  // session has named since. Each file counts once it was read.
  private remembered = new Map<string, string[]>();
  private known: string[] = []; // all of its folders, also once a session named them
  private recalled: Promise<void> = Promise.resolve();
  private list: EnvFolderList;
  // The reads of one folder or file, off the loop.
  private reads: BoundedReads;
  private timings: { answerMs: number; retryMs: number; retryMaxMs: number };
  private tries = new Map<string, SpacedTry>();
  private relisting: Promise<void> | null = null;
  private relistAgain: Promise<void> | null = null;
  private syncReadsBlockedUntil = 0;
  // The values `matcher` was built from.
  private built: { values: KnownValue[]; matcher: KnownValueMatcher } | null = null;
  // rebuildSoon: the values asked for while a build in pieces runs, and that build.
  private wanted: KnownValue[] | null = null;
  private building: Promise<void> | null = null;
  // Raised by whatever makes a build in pieces worthless: a whole build that read the values later, a stop.
  private era = 0;
  // The last build threw and left the matcher before it: the next poll builds again, changed or not.
  private buildFailed = false;

  // Set by start(): resolves once the first Vault poll's values are in force.
  private settling: Promise<void> = Promise.resolve();
  private waitingSince: number | null = null;

  constructor(private readonly src: KnownValueSources) {
    this.timings = { answerMs: 5_000, retryMs: 3_000, retryMaxMs: 60_000, ...src.reads };
    this.reads = new BoundedReads(this.timings.answerMs);
    this.parsed = new ParsedFiles(this.reads);
    this.list = new EnvFolderList(src.configDir, () => [...this.remembered, ...[...this.envFiles].filter(([, files]) => files.length)], src.log);
  }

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
    for (const list of this.remembered.values()) for (const file of list) if (this.parsed.has(file)) files.push({ file, collect: collectFromDotenv });
    return files;
  }

  /**
   * Track a cwd and its git root, listing directories not seen before on the
   * loop so a session's first message is covered. While reads are stuck, or when
   * that listing failed for a reason that may pass, the directory is read on its
   * own off the loop. Says whether a .env file was found.
   */
  private addCwd(cwd: string): boolean {
    let found = false;
    if (this.cwds.has(cwd)) return found;
    const root = gitRoot(cwd);
    const dirs = root && root !== cwd ? [cwd, root] : [cwd];
    this.cwds.set(cwd, dirs);
    for (const dir of dirs) {
      this.dirs.add(dir);
      if (this.envFiles.has(dir)) continue;
      const started = Date.now();
      if (started < this.syncReadsBlockedUntil) {
        this.readOwn(dir).catch(() => {});
        continue;
      }
      try {
        const list = envFilesFrom(dir, fs.readdirSync(dir));
        this.setFiles(dir, list);
        if (list.length) found = true;
      } catch (e) {
        if (mayPass(e)) this.readOwn(dir).catch(() => {});
        else this.setFiles(dir, this.withoutListing(dir, e));
      }
      const took = Date.now() - started;
      if (took >= SLOW_DIR_READ_MS) {
        this.syncReadsBlockedUntil = Date.now() + SLOW_DIR_BACKOFF_MS;
        this.src.log?.(`[KNOWN-VALUES] listing ${dir} took ${took}ms; listing new directories only in the background for ${SLOW_DIR_BACKOFF_MS / 60_000} min`);
      }
    }
    return found;
  }

  private setFiles(dir: string, list: string[]): void {
    const before = this.remembered.get(dir) ?? this.envFiles.get(dir) ?? [];
    if (before.join("\0") !== list.join("\0")) this.list.touch();
    this.remembered.delete(dir);
    this.envFiles.set(dir, list);
  }

  /** The .env files of a directory that will not be listed: none once it is gone, those known before when this user may not. */
  private withoutListing(dir: string, e: unknown): string[] {
    return isGone(e) ? [] : this.envFiles.get(dir) ?? this.remembered.get(dir) ?? [];
  }

  /**
   * Resolves once `cwd` and its git root are listed, and each .env file there
   * was read and is in force, is gone, or is closed to this user. Else it throws
   * a FolderNotReadableError, after 5 seconds at the latest. `waits` is called
   * when it does not resolve at once.
   */
  async folderReady(cwd: string, waits?: () => void): Promise<void> {
    this.trackCwd(cwd);
    const open = (this.cwds.get(cwd) ?? []).filter((dir) => !this.isReady(dir));
    if (open.length) {
      waits?.();
      await Promise.all(open.map((dir) => this.readOwn(dir)));
    }
    this.list.save();
  }

  /**
   * Whether the .env values of these folders are in force, or without `folders`
   * those of every folder the last start knew. What is missing is read meanwhile.
   */
  inForce(folders: string[] | null): boolean {
    for (const cwd of folders ?? []) this.trackCwd(cwd);
    const open = folders
      ? folders.flatMap((cwd) => this.cwds.get(cwd) ?? []).filter((dir) => !this.isReady(dir))
      : this.known.filter((dir) => !(this.envFiles.get(dir) ?? this.remembered.get(dir) ?? []).every((file) => this.parsed.isRead(file)));
    for (const dir of open) this.readOwn(dir).catch(() => {});
    return !this.buildFailed && !open.length;
  }

  private isReady(dir: string): boolean {
    return !this.buildFailed && !!this.envFiles.get(dir)?.every((file) => this.parsed.isRead(file));
  }

  /** Read this directory alone: its listing, if there is none yet, and its files. */
  private readOwn(dir: string): Promise<void> {
    let own = this.tries.get(dir);
    if (!own) this.tries.set(dir, (own = new SpacedTry(async () => {
      let list = this.envFiles.get(dir);
      if (!list) {
        list = await this.reads.run(() => fs.promises.readdir(dir)).then((names) => envFilesFrom(dir, names), (e) => {
          if (e instanceof FolderNotReadableError || mayPass(e)) throw e;
          return this.withoutListing(dir, e);
        });
      }
      const found = await this.readAll(list.filter((file) => !this.parsed.isRead(file)));
      if (this.stopped) throw new FolderNotReadableError();
      if (!this.envFiles.has(dir)) this.setFiles(dir, list); // a relist may have been faster
      this.parsed.set(found);
      await this.rebuildSoon();
      if (this.stopped || !this.isReady(dir)) throw new FolderNotReadableError();
      this.list.saveSoon();
      this.tries.delete(dir);
    }, this.timings)));
    return own.ask();
  }

  private async readAll(files: string[]) {
    const found = new Map<string, Awaited<ReturnType<ParsedFiles["read"]>>>();
    for (const file of files) found.set(file, await this.parsed.read(file, collectFromDotenv));
    return found;
  }

  /** Read the files the last start knew, off the loop. One that is there no more goes from the list. */
  private async recall(): Promise<void> {
    const inForce = () => { if (!this.stopped) void this.rebuildSoon(); };
    let late = false; // one does not answer: what was read counts, and each of the rest as it comes
    const soon = setTimeout(() => { late = true; inForce(); }, this.timings.answerMs * 0.8);
    await mapLimit([...this.remembered], 2, async ([dir, list]) => {
      const found = await this.readAll(list);
      if (this.stopped || !this.remembered.has(dir)) return;
      this.parsed.set(found);
      if (late) inForce();
      if (!list.every((file) => this.parsed.isGone(file))) return;
      this.remembered.delete(dir);
      this.list.touch();
    });
    clearTimeout(soon);
    this.list.saveSoon();
    inForce();
  }

  /** Resolves once the files the last start knew are read, after 5 seconds at the latest. */
  whenRecalled(): Promise<void> {
    return this.recalled;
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
          if (!isGone(e)) return;
          list = [];
        }
        const prev = this.envFiles.get(dir);
        if (!prev || prev.length !== list.length || prev.some((f, i) => f !== list[i])) {
          this.setFiles(dir, list);
          if (list.length || prev?.length) changed = true;
        }
      });
      if (changed && !this.stopped) await this.rebuildSoon();
      this.list.saveSoon();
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
      values.push(...this.parsed.now(file, collect));
    }
    this.parsed.keepOnly(seen);
    return values;
  }

  /** Collect the values again and install a matcher for them, all in one go: at a start, and for the Vault's whole first list after it. rebuildSoon does it on a running daemon. */
  rebuild(): KnownValueMatcher {
    try {
      const values = this.collect();
      digests = this.src.vault?.digests?.() ?? null;
      if (!this.holds(values)) this.install(values, buildMatcher(values));
      // A build in pieces began with older values.
      this.era++;
      this.wanted = early = null;
      this.buildFailed = false;
    } catch (e) {
      this.failed(e);
      return active ?? buildMatcher([]);
    }
    this.watchFiles();
    return this.built!.matcher;
  }

  /**
   * Collect the values again and build a matcher for them in pieces, since one
   * for 112,000 Vault values takes a second or more. The installed matcher
   * serves until the new one is whole, and a value it lacks is hidden from this
   * call on by a small matcher beside it (`early`). While the values stay the
   * same nothing is built: the minute tick usually changes nothing, and every
   * caller that waited on one Vault poll asks. Resolves once the values of this
   * call are in force, or their build failed. The Vault's first list after a
   * start is built in one go: only transcripts wait for it (settleVault), and
   * nothing else may pass with it in hand and not in force.
   */
  rebuildSoon(): Promise<void> {
    if (this.waitingSince !== null) {
      this.rebuild();
      return Promise.resolve();
    }
    try {
      const values = this.collect();
      digests = this.src.vault?.digests?.() ?? null;
      if (this.building ? this.wanted && sameValues(this.wanted, values) : this.holds(values)) {
        this.buildFailed = false;
        this.watchFiles();
        return this.building ?? Promise.resolve();
      }
      this.cover(values);
      this.wanted = values;
    } catch (e) {
      this.failed(e);
      return Promise.resolve();
    }
    this.watchFiles();
    return (this.building ??= this.buildWanted());
  }

  private async buildWanted(): Promise<void> {
    while (this.wanted) {
      const values = this.wanted;
      const era = this.era;
      try {
        const matcher = await buildInPieces(values, () => this.era !== era);
        if (matcher && this.era === era) {
          this.install(values, matcher);
          this.buildFailed = false;
        }
      } catch (e) {
        this.failed(e);
      }
      if (this.wanted === values) this.wanted = null;
      // Asked for since: what is still missing stays covered.
      else if (this.wanted) this.cover(this.wanted);
    }
    this.building = null;
  }

  private holds(values: KnownValue[]): boolean {
    return !!this.built && this.built.matcher === active && sameValues(this.built.values, values);
  }

  /** Hide the values the installed matcher lacks. */
  private cover(values: KnownValue[]): void {
    const held = new Map<string, boolean>();
    for (const { value, vault } of this.built?.values ?? []) held.set(value, !!vault || !!held.get(value));
    const missing = values.filter(({ value, vault }) => (vault ? !held.get(value) : !held.has(value)));
    early = missing.length ? buildMatcher(missing) : null;
  }

  private install(values: KnownValue[], matcher: KnownValueMatcher): void {
    const before = active?.size ?? -1;
    this.built = { values, matcher };
    active = matcher;
    early = null;
    if (matcher.size !== before) this.src.log?.(`[KNOWN-VALUES] ${matcher.size} values from env, credential files, the Vault and ${this.cwds.size} session dirs`);
  }

  private failed(e: unknown): void {
    this.buildFailed = true;
    this.src.log?.(`[KNOWN-VALUES] rebuild failed: ${(e as Error)?.message ?? e}`);
  }

  /** A session's working directory. Loads its .env files now, so its first message is covered. */
  trackCwd(cwd: string | undefined | null): void {
    if (!cwd) return;
    if (this.addCwd(cwd)) void this.rebuildSoon();
    this.list.saveSoon();
  }

  start(intervalMs = 60_000): void {
    this.stopped = false;
    this.remembered = this.list.read();
    this.known = [...this.remembered.keys()];
    this.rebuild();
    this.recalled = inTime(this.recall(), this.timings.answerMs).catch(() => {});
    this.settling = this.settleVault();
    this.timer = setInterval(() => {
      for (const cwd of this.src.cwds?.() ?? []) if (cwd) this.addCwd(cwd);
      // Only a cwd new since the last tick is listed on the loop; the async
      // relist catches .env files created or removed in the rest.
      void this.rebuildSoon();
      void this.refreshDirs();
      this.parsed.retryFailed(this.files(), () => { if (!this.stopped) void this.rebuildSoon(); });
      this.list.save(true);
      this.refreshVault();
    }, intervalMs);
    (this.timer as any).unref?.();
  }

  /** Poll the Vault source and rebuild once its values arrive or change. */
  refreshVault(): Promise<void> {
    if (!this.src.vault) return Promise.resolve();
    return this.src.vault.refresh().then(
      (changed) => ((changed || this.buildFailed) && !this.stopped ? this.rebuildSoon() : undefined),
      (e) => this.src.log?.(`[KNOWN-VALUES] vault refresh failed: ${(e as Error)?.message ?? e}`),
    );
  }

  stop(): void {
    this.list.save();
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const file of this.watched) fs.unwatchFile(file);
    this.watched.clear();
    this.built = null;
    this.era++;
    this.wanted = null;
    active = null;
    early = digests = null;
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
        setTimeout(() => { this.rebuildQueued = false; if (!this.stopped) void this.rebuildSoon(); }, 250).unref?.();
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
export const rebuildKnownValues = () => void store?.rebuildSoon();

/** Tell the running store about a session's working directory. No-op outside the daemon. */
export function trackKnownValueCwd(cwd: string | undefined | null): void {
  store?.trackCwd(cwd);
}

/** Resolves once this start's Vault values are in force (settleVault). At once in a process with no store. */
export function whenVaultSettled(): Promise<void> {
  return store?.whenVaultSettled() ?? Promise.resolve();
}

/** Resolves once `cwd`'s .env files are in force; throws a FolderNotReadableError when they are not after 5 seconds (KnownValueStore.folderReady). At once in a process with no store. */
export async function folderReady(cwd: string, waits?: () => void): Promise<void> {
  await store?.folderReady(cwd, waits);
}

/** Whether the .env values of `folders` are in force, or of every folder the last start knew (KnownValueStore.inForce). Yes in a process with no store. */
export const valuesInForce = (folders: string[] | null): boolean => store?.inForce(folders) ?? true;

/** Resolves once the .env files the last start knew are read, after 5 seconds at the latest. */
export const whenEnvFoldersRecalled = (): Promise<void> => store?.whenRecalled() ?? Promise.resolve();

/** This start's wait for them, or null when there is none. */
export const vaultWait = (): VaultWait | null => store?.vaultWait() ?? null;

/** whenVaultSettled, asked now. */
export const vaultSettled = (): boolean => vaultWait() === null;

/** Poll the Vault now and rebuild when its values moved; resolves once that landed. No-op outside the daemon. */
export function refreshKnownVault(): Promise<void> {
  return store?.refreshVault() ?? Promise.resolve();
}
