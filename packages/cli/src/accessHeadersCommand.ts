// `cast server headers set|ls|rm`: the headers a self-hosted server's access
// proxy wants (Cloudflare Access service tokens, Pangolin access tokens),
// kept in their own 0600 file next to the sign-in (accessHeadersStore.ts) and
// sent by accessHeadersNet.ts. A value is read from a hidden prompt or from
// stdin, never from an argument, and no line of output, error included, holds
// one: only names and origins are ever printed. Loaded lazily as the `server`
// group (commandGroupsData.ts), which also holds `server cert`, the client
// certificate (clientCertCommand.ts).

import * as fs from "node:fs";
import type { Command } from "commander";
import { type AccessHeader, headerNameError, originOf, validateAccessHeaders } from "@codecast/shared/contracts/accessHeaders";
import { atomicWriteFile } from "./atomicWrite.js";
import { commandGroup } from "./commandGroupLookup.js";
import { defaultConfigDir } from "./config/configDir.js";
import { applyManagedPolicy } from "./config/managedPolicy.js";
import { readConfigFile, sharedConfigFile } from "./config/sharedConfig.js";
import { mountCertCommands } from "./clientCertCommand.js";
import { mountServerCommands } from "./servers/command.js";
import { promptHiddenSecret } from "./hiddenSecret.js";
import { accessHeadersPath, isSendableOrigin, readAccessHeaders, serializeAccessHeaders } from "./accessHeadersStore.js";

/** A refusal whose message is safe to print: it never holds a value. */
export class AccessHeadersError extends Error {}

export interface HeadersCliDeps {
  /** The state directory the file lives in. */
  configDir: () => string;
  /** The configured server's URL (config.json's convex_url with the managed policy laid over it, as the daemon reads it), if any. */
  configuredServer: () => string | undefined;
  /** A value from the hidden prompt, or the first line of piped stdin. It is trimmed unless `keepSpaces`, which a passphrase asks for. */
  readValue: (prompt: string, opts?: { keepSpaces?: boolean }) => Promise<string>;
  /** All of stdin, for a value given with --...-stdin (the default reads fd 0 once). */
  readStdin?: () => string;
  log: (line: string) => void;
  /** Whether this process runs on Bun (the default). The npm package runs on Node, which does not present a client certificate. */
  bun?: boolean;
}

export const defaultHeadersCliDeps: HeadersCliDeps = {
  configDir: defaultConfigDir,
  // The server the daemon talks to: config.json's, with the managed policy laid over it as everywhere else.
  configuredServer: () => applyManagedPolicy(readConfigFile(sharedConfigFile(defaultConfigDir())) ?? {}).convex_url,
  readValue: (prompt, opts) => promptHiddenSecret(prompt, undefined, opts),
  log: (line) => console.log(line),
};

/** The origin a command acts on: `--server`, else the configured server. */
export function serverOrigin(server: string | undefined, deps: HeadersCliDeps): string {
  const given = server ?? deps.configuredServer();
  if (!given) throw new AccessHeadersError("no server is configured: pass --server <url>, or set one with cast config convex_url <url>");
  const origin = originOf(given);
  if (!origin) throw new AccessHeadersError("that is not an http(s) server address, like https://convex.example.com");
  return origin;
}

/** A token must not cross the network in cleartext: https, or a server on this machine (the store drops any other origin when it reads the file too). */
function requireHttps(origin: string): void {
  if (isSendableOrigin(origin)) return;
  throw new AccessHeadersError(`${origin} is not https, so a header would cross the network in clear text. Use the server's https address, like https://convex.example.com`);
}

/** Origins in the file as stored that a rewrite drops: a hand-edited `http://` address off this machine, which is never read. Names only, never a value. */
function droppedOrigins(configDir: string): string[] {
  try {
    const servers = (JSON.parse(fs.readFileSync(accessHeadersPath(configDir), "utf-8")) as { servers?: unknown })?.servers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
    return Object.keys(servers).map((url) => originOf(url)).filter((origin): origin is string => !!origin && !isSendableOrigin(origin));
  } catch {
    return [];
  }
}

function save(configDir: string, servers: Map<string, readonly AccessHeader[]>, log: (line: string) => void): void {
  for (const origin of droppedOrigins(configDir)) log(`Dropped the headers for ${origin}: an http address off this machine would send them in clear text.`);
  const file = accessHeadersPath(configDir);
  const kept = new Map([...servers].filter(([, rows]) => rows.length > 0));
  if (kept.size === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(file, serializeAccessHeaders(kept), { mode: 0o600 });
}

// Only the first header needs a restart: a daemon that started with the file wraps the network and reads the file again as it changes.
const APPLY = "A running daemon picks up the first header on its next start: cast restart";

export async function runHeadersSet(name: string, opts: { server?: string }, deps: HeadersCliDeps): Promise<void> {
  const nameError = headerNameError(name);
  if (nameError) throw new AccessHeadersError(nameError);
  const origin = serverOrigin(opts.server, deps);
  requireHttps(origin);
  const value = (await deps.readValue(`Value for ${name.trim()} (sent only to ${origin}): `)).trim();
  const dir = deps.configDir();
  const firstUse = !fs.existsSync(accessHeadersPath(dir));
  const servers = readAccessHeaders(dir);
  const rows = (servers.get(origin) ?? []).filter((h) => h.name.toLowerCase() !== name.trim().toLowerCase());
  const check = validateAccessHeaders([...rows, { name, value }]);
  if (!check.ok) throw new AccessHeadersError(check.error);
  servers.set(origin, check.headers);
  save(dir, servers, deps.log);
  deps.log(`Saved ${name.trim()} for ${origin}.`);
  if (firstUse) deps.log(APPLY);
}

export async function runHeadersRm(name: string, opts: { server?: string }, deps: HeadersCliDeps): Promise<void> {
  const origin = serverOrigin(opts.server, deps);
  const dir = deps.configDir();
  const servers = readAccessHeaders(dir);
  const rows = servers.get(origin) ?? [];
  const left = rows.filter((h) => h.name.toLowerCase() !== name.trim().toLowerCase());
  if (left.length === rows.length) return deps.log(`No header named ${name.trim()} is set for ${origin}.`);
  servers.set(origin, left);
  save(dir, servers, deps.log);
  deps.log(`Removed ${name.trim()} for ${origin}.`);
}

/** Every server with headers set and their names, never a value. */
export async function runHeadersLs(opts: { json?: boolean }, deps: HeadersCliDeps): Promise<void> {
  const servers = [...readAccessHeaders(deps.configDir())].sort(([a], [b]) => a.localeCompare(b));
  if (opts.json) return deps.log(JSON.stringify({ servers: servers.map(([origin, rows]) => ({ origin, names: rows.map((h) => h.name) })) }, null, 2));
  if (servers.length === 0) return deps.log("No access headers are set. Add one with: cast server headers set <name>");
  for (const [origin, rows] of servers) {
    deps.log(origin);
    for (const h of rows) deps.log(`  ${h.name}`);
  }
}

export function registerServerCommand(program: Command): void {
  mountServerCommand(program, defaultHeadersCliDeps);
}

/** `registerServerCommand` with the deps a test supplies. */
export function mountServerCommand(program: Command, deps: HeadersCliDeps): void {
  const run = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof AccessHeadersError)) throw err;
      console.error(err.message);
      process.exitCode = 1;
    }
  };
  const server = program.command("server").description(commandGroup("server").description);
  const headers = server.command("headers").description("Headers sent to your server's access proxy (Cloudflare Access, Pangolin)");
  headers.command("ls", { isDefault: true }).description("Each server with headers set and their names (never a value)")
    .option("--json", "machine-readable").allowExcessArguments(false)
    .action((o: { json?: boolean }) => run(() => runHeadersLs(o, deps))());
  headers.command("set <name>").description("Set a header. The value is read from a hidden prompt or stdin, never from an argument")
    .option("--server <url>", "the server the header is for (default: your configured convex_url)").allowExcessArguments(false)
    .action((name: string, o: { server?: string }) => run(() => runHeadersSet(name, o, deps))());
  headers.command("rm <name>").description("Remove a header")
    .option("--server <url>", "the server the header is for (default: your configured convex_url)").allowExcessArguments(false)
    .action((name: string, o: { server?: string }) => run(() => runHeadersRm(name, o, deps))());
  mountCertCommands(server, deps, { serverOrigin, Refusal: AccessHeadersError }, run);
  mountServerCommands(server);
}
