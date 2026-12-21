// The extra servers this machine syncs to, and the folder rules that pick one:
// ~/.codecast/servers.json, written 0600, beside config.json.
//
//   { "version": 1,
//     "servers": { "work": { "url": "https://convex.example.com", "auth_token": "enc:...", "user_id": "..." } },
//     "rules":   [ { "path_prefix": "/home/me/work", "server": "work" } ] }
//
// Every server has its own entry, and its token is stored encrypted for this
// machine exactly as config.json's is (bearerToken.ts). The default server is
// not in this file: it stays config.json's convex_url and auth_token, so a
// machine with no servers.json behaves as it always has and needs no
// migration. A token read from an entry is for that entry's origin only.
//
// A file that fails validation (two rules for one folder, a rule naming a
// server that is not stored, two servers on one origin) is read as "invalid":
// the problems come back, and no extra server takes effect. The daemon then
// holds back any session under a rule's folder rather than send it to a
// server the person did not choose (routedSync.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { atomicWriteFile } from "../atomicWrite.js";
import { bearerFromStored } from "../bearerToken.js";
import { defaultConfigDir } from "../config/configDir.js";
import { withFileLockSync } from "../lockFile.js";
import { ServerConfigError, type ServerRule, prefixError, validateServerRules } from "./rules.js";
import { explicitSiteOf } from "./site.js";

export const SERVERS_FILE = "servers.json";

/** The mode of a server whose sessions sync and whose commands do not run, but `version` (cast server mode). The other known mode is "full". */
export const SYNC_ONLY = "sync-only";

export type StoredServer = {
  url: string;
  /** Encrypted for this machine (storedFromBearer). Absent until `cast server login`. */
  auth_token?: string;
  /** The origin the token was issued by (`cast server login` records it): a url edited since is another origin, and the token is not sent there. */
  token_origin?: string;
  user_id?: string;
  team_id?: string;
  web_url?: string;
  /** The server's HTTP-actions address, for one whose url is not `<name>.convex.cloud` (site.ts): the only place its token may be sent besides the derived one. */
  site_url?: string;
  /** The site address the token was issued through, recorded with `site_url`: a site_url edited since is another address, and the token is not sent there. */
  token_site?: string;
  /**
   * What this server may have the machine do. `sync-only` keeps its folders' sessions syncing and runs none of its commands but `version`;
   * `full` (and no field at all) runs the commands a lane admits. Any other value holds the server's commands rather than running them.
   * Only `cast server mode` writes it, at this machine: nothing the daemon does with a server's answers does (updateStoredServer).
   */
  mode?: string;
  /**
   * The categories of this machine the server is shared (share.ts): a list of `profiles`, `models`, `capabilities`, `settings`, `resources`.
   * Absent is `["resources"]`, the compatibility default, and an empty list shares nothing. A name this build does not know is kept, never sent.
   * Only `cast server share` writes it, at this machine, as with `mode`.
   */
  share?: string[];
};

export type ServerStore = {
  servers: Record<string, StoredServer>;
  rules: ServerRule[];
};

export type ReadStore = ServerStore & {
  /** What stops the store taking effect, empty when it can. */
  problems: string[];
  /**
   * The rules cannot be known: the file exists but could not be read, parsed or
   * understood, or a rule's folder cannot be compared. Nothing can be said to
   * be outside every rule, so everything not already pinned is held back, not
   * just the folders a rule would have covered.
   */
  unreadable?: boolean;
};

/**
 * A stored server's token as the wire carries it, or undefined when it is not
 * signed in, the token cannot be read on this machine, or it was not issued by
 * the origin the server's url names now: a url edited by hand never receives the
 * sign-in it was stored for, and a token with no recorded origin (one written
 * by hand, or by a build before `cast server login` recorded it) is sent nowhere
 * until `cast server login <name>` signs in again.
 */
export function storedToken(entry: StoredServer): string | undefined {
  if (!entry.auth_token) return undefined;
  if (entry.token_origin === undefined || entry.token_origin !== originOf(entry.url)) return undefined;
  if (entry.site_url !== undefined && (entry.token_site === undefined || entry.token_site !== explicitSiteOf(entry.site_url))) return undefined;
  try { return bearerFromStored(entry.auth_token); } catch { return undefined; }
}

export function serversPath(configDir: string = defaultConfigDir()): string {
  return path.join(configDir, SERVERS_FILE);
}

const EMPTY = (): ServerStore => ({ servers: {}, rules: [] });

const TOP_KEYS = new Set(["version", "servers", "rules"]);
const SERVER_KEYS = new Set(["url", "auth_token", "token_origin", "user_id", "team_id", "web_url", "site_url", "token_site", "mode", "share"]);
const RULE_KEYS = new Set(["path_prefix", "server"]);

/** A key the format does not have is a typo ("Rules") that would otherwise read as no rules at all and send every folder to the default. */
function onlyKeys(entry: object, allowed: ReadonlySet<string>, where: string): void {
  for (const key of Object.keys(entry)) if (!allowed.has(key)) throw new Error(`${where} has an unknown key "${key}"`);
}

/** Parse the file's text. An entry or a rule that is not what it should be, or a key the format does not have, throws: dropping it would silently shrink the rule set. */
function parse(text: string): ServerStore {
  const out = EMPTY();
  const raw = JSON.parse(text) as { servers?: unknown; rules?: unknown } | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the top level is not an object");
  onlyKeys(raw, TOP_KEYS, "the top level");
  if (raw.servers !== undefined) {
    if (!raw.servers || typeof raw.servers !== "object" || Array.isArray(raw.servers)) throw new Error('"servers" is not an object');
    for (const [name, entry] of Object.entries(raw.servers as Record<string, Record<string, unknown>>)) {
      if (!entry || typeof entry !== "object" || typeof entry.url !== "string") throw new Error(`server ${name} has no url`);
      onlyKeys(entry, SERVER_KEYS, `server ${name}`);
      const s: StoredServer = { url: entry.url };
      for (const key of ["auth_token", "token_origin", "user_id", "team_id", "web_url", "site_url", "token_site", "mode"] as const) {
        if (entry[key] === undefined) continue;
        if (typeof entry[key] !== "string") throw new Error(`server ${name}: ${key} is not text`);
        s[key] = entry[key] as string;
      }
      if (entry.share !== undefined) {
        if (!Array.isArray(entry.share) || entry.share.some((c) => typeof c !== "string")) throw new Error(`server ${name}: share is not a list of text`);
        s.share = [...entry.share] as string[];
      }
      out.servers[name] = s;
    }
  }
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) throw new Error('"rules" is not a list');
    for (const [i, r] of (raw.rules as Array<Record<string, unknown>>).entries()) {
      if (!r || typeof r !== "object" || typeof r.path_prefix !== "string" || typeof r.server !== "string") throw new Error(`rule ${i + 1} needs a path_prefix and a server`);
      onlyKeys(r, RULE_KEYS, `rule ${i + 1}`);
      out.rules.push({ path_prefix: r.path_prefix, server: r.server });
    }
  }
  return out;
}

/** The problems a store has against the default server's URL (config.json's convex_url). */
export function storeProblems(store: ServerStore, defaultUrl?: string): string[] {
  const sites = Object.entries(store.servers).flatMap(([n, s]) => (s.site_url !== undefined && explicitSiteOf(s.site_url) === undefined ? [`server ${n}: site_url ${s.site_url} is not an https address (http is for this machine only)`] : []));
  return [...validateServerRules(new Map(Object.entries(store.servers).map(([n, s]) => [n, s.url])), store.rules, defaultUrl), ...sites];
}

type Parsed = { store: ServerStore } | { problem: string };
const parsedFiles = new Map<string, { stamp: string; parsed: Parsed; problems?: { url: string | undefined; list: string[] } }>();
const PARSED_CAP = 16;
/** A file written this recently may be rewritten within the same filesystem timestamp tick, with the same size: its stamp cannot vouch for its text yet. */
const RACY_MS = 25;

function parseFile(file: string): Parsed {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (err) {
    return { problem: `${file} cannot be read: ${(err as Error).message}` };
  }
  try {
    return { store: parse(text) };
  } catch (err) {
    return { problem: `${file} ${err instanceof SyntaxError ? "is not valid JSON" : `is not a servers file: ${(err as Error).message}`}` };
  }
}

/**
 * The stored servers and rules. A missing file is an empty store. A file that
 * exists and cannot be read, parsed or understood is an empty store marked
 * `unreadable` with a problem naming it, so a torn or hand-broken file is never
 * mistaken for "no rules" (which would send every folder to the default
 * server): the rules it held are unknown, so everything not already pinned is
 * held back until it is fixed.
 *
 * Callers ask on every stable-context call and local read, so the parsed file
 * is kept and read again only when its stat stamp changes: a machine with no
 * servers.json pays one stat, one with one pays one stat and a copy. The
 * copy is the caller's to edit.
 */
export function readServerStore(configDir: string = defaultConfigDir(), defaultUrl?: string): ReadStore {
  const file = serversPath(configDir);
  let stamp: string;
  let racy = false;
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    racy = Date.now() - Math.max(st.mtimeMs, st.ctimeMs) < RACY_MS;
  } catch (err) {
    parsedFiles.delete(file);
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ...EMPTY(), problems: [] };
    return { ...EMPTY(), problems: [`${file} cannot be read: ${(err as Error).message}`], unreadable: true };
  }
  let hit = parsedFiles.get(file);
  if (!hit || racy || hit.stamp !== stamp) {
    hit = { stamp, parsed: parseFile(file) };
    // What was read inside the racy window is not kept: the next call, once the window has passed, reads it again and keeps that.
    if (racy) parsedFiles.delete(file);
    else {
      if (parsedFiles.size >= PARSED_CAP && !parsedFiles.has(file)) parsedFiles.delete(parsedFiles.keys().next().value as string);
      parsedFiles.set(file, hit);
    }
  }
  if ("problem" in hit.parsed) return { ...EMPTY(), problems: [hit.parsed.problem], unreadable: true };
  const store = structuredClone(hit.parsed.store);
  if (!hit.problems || hit.problems.url !== defaultUrl) hit.problems = { url: defaultUrl, list: storeProblems(store, defaultUrl) };
  // A rule whose folder cannot be compared (relative, or "/") leaves its reach unknown.
  const unreadable = store.rules.some((r) => prefixError(r.path_prefix) !== null);
  return { ...store, problems: [...hit.problems.list], ...(unreadable ? { unreadable } : {}) };
}

/**
 * Every stored sign-in the file holds, whether or not the file as a whole can
 * take effect: a rule typo or a clash between two servers leaves the tokens on
 * disk, and a transcript must still never carry them. Reads what parses and
 * skips the rest.
 */
export function storedAuthTokens(configDir: string = defaultConfigDir()): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(serversPath(configDir), "utf-8")) as { servers?: Record<string, { auth_token?: unknown }> } | null;
    const servers = raw && typeof raw === "object" && raw.servers && typeof raw.servers === "object" ? Object.values(raw.servers) : [];
    return servers.flatMap((e) => (e && typeof e === "object" && typeof e.auth_token === "string" && e.auth_token ? [e.auth_token] : []));
  } catch {
    return [];
  }
}

/** Write the store after validating it: a store that could send one session to two servers is never written. */
export function writeServerStore(store: ServerStore, configDir: string = defaultConfigDir(), defaultUrl?: string): void {
  const problems = storeProblems(store, defaultUrl);
  if (problems.length > 0) throw new ServerConfigError(problems.join("; "));
  const servers: Record<string, StoredServer> = {};
  for (const name of Object.keys(store.servers).sort()) servers[name] = store.servers[name];
  fs.mkdirSync(configDir, { recursive: true });
  atomicWriteFile(serversPath(configDir), JSON.stringify({ version: 1, servers, rules: store.rules }, null, 2) + "\n", { mode: 0o600 });
}

/**
 * Run a change to servers.json holding its lock. Every writer (the daemon's
 * lanes saving a team id, `cast server add|rm|login|rule`) reads the file, edits
 * it and writes it whole, so two of them at once would lose one's edit: under
 * the lock the second reads what the first wrote.
 */
export function withServersLock<T>(configDir: string, fn: () => T): T {
  return withFileLockSync(path.join(configDir, `${SERVERS_FILE}.lock`), fn);
}

/**
 * Change one stored server's fields, rewriting the file whole, under the lock. Returns false when the server is not stored.
 * Never the mode or the share list: this is what the daemon calls with what a server answered, and a server cannot change its own mode or widen what it is shared.
 */
export function updateStoredServer(name: string, fields: Partial<Omit<StoredServer, "mode" | "share">>, configDir: string = defaultConfigDir(), defaultUrl?: string): boolean {
  return withServersLock(configDir, () => {
    const store = readServerStore(configDir, defaultUrl);
    const entry = store.servers[name];
    if (!entry || store.problems.length > 0) return false;
    const { mode: _mode, share: _share, ...safe } = fields as Partial<StoredServer>;
    store.servers[name] = { ...entry, ...safe };
    writeServerStore(store, configDir, defaultUrl);
    return true;
  });
}
