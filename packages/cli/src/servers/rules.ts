// Folder rules for more than one server: which server a folder's sessions sync to.
//
// A rule maps a folder (path_prefix) to a server by name. The longest matching
// prefix wins, resolved by the same helper the server uses for team folder
// mappings (shared/team/directoryRules.ts), and a folder no rule covers goes to
// the default server, which is config.json's convex_url and is always named
// "default". Two rules for one folder, a rule naming a server that is not
// stored, and two servers that share an origin are refused when they are
// written and again when they are read, so a config that would send one
// session to two servers never takes effect.
//
// A leaf: node builtins and the shared rules only, because the daemon loads it
// by dynamic import and the CLI entry's selection hook sits beside it.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { matchDirectoryMapping } from "@codecast/shared/team/directoryRules";

/** The server config.json's convex_url names. Its token is config.json's own auth_token. */
export const DEFAULT_SERVER = "default";

export type ServerRule = { path_prefix: string; server: string };

/** A refusal whose message is safe to print: it never holds a token. */
export class ServerConfigError extends Error {}

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Whether `name` can name an extra server ("default" is the one convex_url names). */
export function serverNameError(name: string): string | null {
  if (name === DEFAULT_SERVER) return `"${DEFAULT_SERVER}" is the server config.json's convex_url names; pick another name`;
  return NAME.test(name) ? null : `server names are 1 to 32 letters, digits, "-" or "_", starting with a letter or digit (got "${name}")`;
}

function home(): string {
  return process.env.HOME || os.homedir();
}

/** A folder as the rules compare it: absolute, `~` expanded, no trailing slash, symlinks resolved when the folder exists. */
export function canonicalFolder(folder: string): string {
  const expanded = folder === "~" ? home() : folder.startsWith("~/") ? path.join(home(), folder.slice(2)) : folder;
  const resolved = path.resolve(expanded);
  let real = resolved;
  try { real = fs.realpathSync.native(resolved); } catch { /* a folder not made yet is compared as written */ }
  return real.length > 1 ? real.replace(/\/+$/, "") : real;
}

/** The refusal for a rule's folder, or null when it can be stored. */
export function prefixError(folder: string): string | null {
  if (!folder.trim()) return "a rule needs a folder";
  if (!path.isAbsolute(folder) && folder !== "~" && !folder.startsWith("~/")) return `${folder} is not an absolute folder (or ~/...)`;
  if (canonicalFolder(folder) === path.parse(canonicalFolder(folder)).root) return 'a rule on "/" would cover every folder: leave those on the default server instead';
  return null;
}

/** What the stored servers need to be checked: their names and URLs. */
export type ServerUrls = ReadonlyMap<string, string>;

/**
 * Every problem that would let one session go to two servers, or a rule to
 * none. Empty means the rules and servers can take effect together.
 * `defaultUrl` is config.json's convex_url, the server named "default".
 */
export function validateServerRules(servers: ServerUrls, rules: readonly ServerRule[], defaultUrl?: string): string[] {
  const problems: string[] = [];
  const origins = new Map<string, string>();
  const defaultOrigin = defaultUrl ? originOf(defaultUrl) : null;
  if (defaultOrigin) origins.set(defaultOrigin, DEFAULT_SERVER);
  for (const [name, url] of servers) {
    const bad = serverNameError(name);
    if (bad) problems.push(bad);
    const origin = originOf(url);
    if (!origin) { problems.push(`server ${name}: ${url} is not an http(s) address`); continue; }
    const same = origins.get(origin);
    if (same) problems.push(`servers ${same} and ${name} are both ${origin}: one origin is one server, with one token`);
    else origins.set(origin, name);
  }
  const seen = new Map<string, string>();
  for (const rule of rules) {
    const bad = prefixError(rule.path_prefix);
    if (bad) { problems.push(`rule ${rule.path_prefix}: ${bad}`); continue; }
    if (rule.server !== DEFAULT_SERVER && !servers.has(rule.server)) problems.push(`rule ${rule.path_prefix} names server ${rule.server}, which is not stored`);
    const key = canonicalFolder(rule.path_prefix);
    const earlier = seen.get(key);
    if (earlier !== undefined) problems.push(`two rules for ${key} (${earlier} and ${rule.server}): a folder has one server`);
    else seen.set(key, rule.server);
  }
  return problems;
}

/**
 * The server a folder's sessions sync to: the longest rule covering it, else
 * the default. Shares matchDirectoryMapping with the server's own folder
 * mappings, so "longest prefix wins" is one piece of code.
 */
export function resolveServerForFolder(rules: readonly ServerRule[], folder: string | undefined): string {
  return matchServerRule(rules, folder)?.server ?? DEFAULT_SERVER;
}

/** The rule covering a folder, or null when none does (the default server's folders). */
export function matchServerRule(rules: readonly ServerRule[], folder: string | undefined): ServerRule | null {
  if (!folder || rules.length === 0) return null;
  const canon = rules.map((r) => ({ ...r, path_prefix: canonicalFolder(r.path_prefix) }));
  const match = matchDirectoryMapping(canon, canonicalFolder(folder));
  return match ? { path_prefix: match.path_prefix, server: match.server } : null;
}

/** Whether any rule, whichever server it names, covers the folder. */
export function folderIsRuled(rules: readonly ServerRule[], folder: string | undefined): boolean {
  return matchServerRule(rules, folder) !== null;
}
