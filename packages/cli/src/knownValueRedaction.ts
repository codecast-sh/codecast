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
import { isCredentialName, parseDotenv } from "@codecast/shared/contracts/secretRules";
import { FULL_LISTING_EVERY_MS, USUAL_ENV_NAMES, listsInBackground, realFolder, usualEnvFiles } from "./knownValueFolders.js";
import { type KnownValue, type KnownValueMatcher, buildInPieces, buildMatcher, redactWithMatcher, scan } from "./knownValueMatcher.js";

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
// The daemon's store.

let active: KnownValueMatcher | null = null;
/** The values `active` does not hold yet, in force while a matcher that holds them is built. */
let early: KnownValueMatcher | null = null;

/** Replace exact occurrences of this machine's known secret values. A pass-through until the daemon starts the store. */
export function redactKnownValues(text: string): string {
  return active ? redactWithMatcher(text, active, early) : text;
}

/** The names of the known values in `text` ("" for an unnamed one), never the values. Empty until the daemon starts the store. */
export function knownValueNames(text: string): string[] {
  const names = new Set<string>();
  if (active) scan(text, active, early, (_, entry) => names.add(entry.name ?? ""));
  return [...names];
}

/** Test seam: install values directly (null clears). */
export function setKnownValuesForTest(values: KnownValue[] | null): void {
  active = values ? buildMatcher(values) : null;
  early = null;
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
  // Folders listed only in the background (knownValueFolders.ts listsInBackground), by every spelling seen. Every
  // refresh looks at their usual names; their full listings run apart from the other folders, one at a time, at most
  // every FULL_LISTING_EVERY_MS per real folder, and what one found (`names`, keyed by real path so seven spellings
  // cost one listing) stays until the next. A folder that is gone stays here with no files.
  private laterDirs = new Set<string>();
  private fullListing = new Map<string, { at: number; names: string[] }>();
  private laterListing: Promise<void> | null = null;
  private laterAgain: Promise<void> | null = null;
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
      if (listsInBackground(dir)) {
        // Its usual names now, so the first message is covered for them; the rest comes with the background pass.
        this.laterDirs.add(dir);
        const seen = usualEnvFiles(dir);
        this.envFiles.set(dir, seen);
        if (seen.length) out.found = true;
        out.deferred = true;
        continue;
      }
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
   * .env file came or went: the folders listed only in the background in a pass
   * of their own (refreshLaterDirs), the rest as before (refreshListedDirs).
   */
  refreshDirs(): Promise<void> {
    const later = this.refreshLaterDirs();
    return Promise.all([this.refreshListedDirs(), later]).then(() => {});
  }

  /** The folders listed only in the background: their usual names on every call, their full listings when due. */
  private refreshLaterDirs(): Promise<void> {
    return Promise.all([this.lookAtUsualNames(), this.listLaterDirs()]).then(() => {});
  }

  /** A folder's files: what its real folder's last full listing found, and its usual names that are there now. True when they changed. */
  private async settleLater(dir: string): Promise<boolean> {
    const listed = (this.fullListing.get(await realFolder(dir))?.names ?? []).map((n) => path.join(dir, n));
    const usual = USUAL_ENV_NAMES.map((n) => path.join(dir, n));
    const there = (await Promise.all(usual.map((f) => fs.promises.stat(f).then((st) => st.isFile(), () => false)))).flatMap((ok, i) => (ok ? [usual[i]!] : []));
    const list = [...new Set([...listed, ...there])].sort();
    const prev = this.envFiles.get(dir);
    if (prev && prev.length === list.length && prev.every((f, i) => f === list[i])) return false;
    this.envFiles.set(dir, list);
    return list.length > 0 || !!prev?.length;
  }

  /** The usual names of every such folder, on every call: never behind a listing that hangs. */
  private async lookAtUsualNames(): Promise<void> {
    let changed = false;
    for (const dir of [...this.laterDirs]) if (!this.stopped && (await this.settleLater(dir))) changed = true;
    if (changed && !this.stopped) await this.rebuildSoon();
  }

  /** Full listings, one real folder at a time. A call during a pass gets one more pass after it, so a folder tracked meanwhile is listed too. */
  private listLaterDirs(): Promise<void> {
    if (this.laterListing) return (this.laterAgain ??= this.laterListing.then(() => { this.laterAgain = null; return this.listLaterDirs(); }));
    const run = async () => {
      const byFolder = new Map<string, string[]>();
      for (const dir of [...this.laterDirs]) {
        const real = await realFolder(dir);
        byFolder.set(real, [...(byFolder.get(real) ?? []), dir]);
      }
      let changed = false;
      for (const [real, spellings] of byFolder) {
        if (this.stopped) return;
        if (Date.now() - (this.fullListing.get(real)?.at ?? 0) < FULL_LISTING_EVERY_MS) continue;
        let names: string[];
        try { names = envFilesFrom("", await fs.promises.readdir(spellings[0]!)); } catch (e) {
          // A read that fails keeps the last listing; a folder that is gone has no files but stays a background folder.
          if (!dirIsGone(e)) continue;
          names = [];
        }
        this.fullListing.set(real, { at: Date.now(), names });
        for (const dir of spellings) if (await this.settleLater(dir)) changed = true;
      }
      if (changed && !this.stopped) await this.rebuildSoon();
    };
    this.laterListing = run().finally(() => { this.laterListing = null; });
    return this.laterListing;
  }

  /** Every other tracked folder, one at a time. A call during a pass gets one more pass after it, so what it awaits read the disk after the call. */
  private refreshListedDirs(): Promise<void> {
    if (this.relisting) return (this.relistAgain ??= this.relisting.then(() => { this.relistAgain = null; return this.refreshListedDirs(); }));
    const dirs = [...this.dirs].filter((d) => !this.laterDirs.has(d));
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
      if (changed && !this.stopped) await this.rebuildSoon();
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

  /** Collect the values again and install a matcher for them, all in one go: at a start, and for the Vault's whole first list after it. rebuildSoon does it on a running daemon. */
  rebuild(): KnownValueMatcher {
    try {
      const values = this.collect();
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
    const { found, deferred } = this.addCwd(cwd);
    if (found) void this.rebuildSoon();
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
      void this.rebuildSoon();
      void this.refreshDirs();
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
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const file of this.watched) fs.unwatchFile(file);
    this.watched.clear();
    this.built = null;
    this.era++;
    this.wanted = null;
    active = null;
    early = null;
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

/** This start's wait for them, or null when there is none. */
export const vaultWait = (): VaultWait | null => store?.vaultWait() ?? null;

/** whenVaultSettled, asked now. */
export const vaultSettled = (): boolean => vaultWait() === null;

/** Poll the Vault now and rebuild when its values moved; resolves once that landed. No-op outside the daemon. */
export function refreshKnownVault(): Promise<void> {
  return store?.refreshVault() ?? Promise.resolve();
}
