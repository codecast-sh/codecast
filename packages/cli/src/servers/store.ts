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
import { atomicWriteFile } from "../atomicWrite.js";
import { defaultConfigDir } from "../config/configDir.js";
import { ServerConfigError, type ServerRule, validateServerRules } from "./rules.js";

export const SERVERS_FILE = "servers.json";

export type StoredServer = {
  url: string;
  /** Encrypted for this machine (storedFromBearer). Absent until `cast server login`. */
  auth_token?: string;
  user_id?: string;
  team_id?: string;
  web_url?: string;
};

export type ServerStore = {
  servers: Record<string, StoredServer>;
  rules: ServerRule[];
};

export type ReadStore = ServerStore & {
  /** What stops the store taking effect, empty when it can. */
  problems: string[];
};

export function serversPath(configDir: string = defaultConfigDir()): string {
  return path.join(configDir, SERVERS_FILE);
}

const EMPTY = (): ServerStore => ({ servers: {}, rules: [] });

function parse(text: string): ServerStore {
  const out = EMPTY();
  const raw = JSON.parse(text) as { servers?: unknown; rules?: unknown };
  if (raw.servers && typeof raw.servers === "object" && !Array.isArray(raw.servers)) {
    for (const [name, entry] of Object.entries(raw.servers as Record<string, Record<string, unknown>>)) {
      if (!entry || typeof entry.url !== "string") continue;
      const s: StoredServer = { url: entry.url };
      for (const key of ["auth_token", "user_id", "team_id", "web_url"] as const) if (typeof entry[key] === "string") s[key] = entry[key] as string;
      out.servers[name] = s;
    }
  }
  if (Array.isArray(raw.rules)) {
    for (const r of raw.rules as Array<Record<string, unknown>>) {
      if (r && typeof r.path_prefix === "string" && typeof r.server === "string") out.rules.push({ path_prefix: r.path_prefix, server: r.server });
    }
  }
  return out;
}

/** The problems a store has against the default server's URL (config.json's convex_url). */
export function storeProblems(store: ServerStore, defaultUrl?: string): string[] {
  return validateServerRules(new Map(Object.entries(store.servers).map(([n, s]) => [n, s.url])), store.rules, defaultUrl);
}

/**
 * The stored servers and rules. A missing file is an empty store; an
 * unreadable one is an empty store with a problem, so a torn or hand-broken
 * file is never mistaken for "no rules" (which would send every folder to the
 * default server).
 */
export function readServerStore(configDir: string = defaultConfigDir(), defaultUrl?: string): ReadStore {
  let text: string;
  try {
    text = fs.readFileSync(serversPath(configDir), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ...EMPTY(), problems: [] };
    return { ...EMPTY(), problems: [`${SERVERS_FILE} cannot be read: ${(err as Error).message}`] };
  }
  let store: ServerStore;
  try {
    store = parse(text);
  } catch {
    return { ...EMPTY(), problems: [`${SERVERS_FILE} is not valid JSON`] };
  }
  return { ...store, problems: storeProblems(store, defaultUrl) };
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


/** Change one stored server's fields, rewriting the file whole. Returns false when the server is not stored. */
export function updateStoredServer(name: string, fields: Partial<StoredServer>, configDir: string = defaultConfigDir(), defaultUrl?: string): boolean {
  const store = readServerStore(configDir, defaultUrl);
  const entry = store.servers[name];
  if (!entry || store.problems.length > 0) return false;
  store.servers[name] = { ...entry, ...fields };
  writeServerStore(store, configDir, defaultUrl);
  return true;
}
