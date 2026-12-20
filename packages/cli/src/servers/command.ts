// `cast server add|ls|rm|login|mode|which` and `cast server rule add|ls|rm`: the
// extra servers this machine syncs to and the folder rules that pick one
// (store.ts, rules.ts), beside `cast server headers|cert` in the same group.
//
// Every command names the server it acts on. Nothing here prints a token. A
// running daemon reads servers.json when it starts, so a change says so.
// An organization policy that sets the server turns extra servers off, and
// these commands refuse then rather than write what cannot take effect.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { mintDeviceId, storedFromBearer } from "../bearerToken.js";
import { defaultConfigDir } from "../config/configDir.js";
import { applyManagedPolicy, effectivePolicy } from "../config/managedPolicy.js";
import { readConfigFile, sharedConfigFile } from "../config/sharedConfig.js";
import { ServerLedger, LEDGER_FILE, serverOfEnvironment } from "./ledger.js";
import { noSiteMessage, explicitSiteOf, siteOfServer } from "./site.js";
import { LoginError, loginWithBrowser, loginWithSetupToken, type LoginIo } from "./login.js";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { canonicalFolder, DEFAULT_SERVER, matchServerRule, ServerConfigError, serverNameError } from "./rules.js";
import { isShareCategory, sharedCategories, SHARE_CATEGORIES, SHARE_NONE, storedShare } from "./share.js";
import { shownProfiles, WITHHELD_REASON, type ProfileAgent, type ShownProfiles } from "./shareOut.js";
import { readServerStore, storedToken, SYNC_ONLY, withServersLock, writeServerStore, type ServerStore } from "./store.js";

export interface ServersCliDeps {
  configDir: () => string;
  /** The default server: config.json's convex_url with the managed policy laid over it, and whether the policy sets it. */
  defaultServer: () => { url?: string; locked: boolean };
  cwd: () => string;
  log: (line: string) => void;
  login: () => LoginIo;
  readStdin: () => string;
  /** The environment this process runs in (tests set it); the process's own by default. */
  env?: () => Record<string, string | undefined>;
  /** The raw profile inventories this machine holds, read from disk with no side effect (readProfiles.ts; tests seed them). */
  profiles?: () => Promise<{ claude?: unknown; codex?: unknown; opencode?: unknown }>;
}

const APPLY = "A running daemon picks this up within a few seconds: new sessions follow it, and sessions already synced keep their server.";

function defaultLogin(): LoginIo {
  return {
    fetch: (url, init) => fetch(url, init),
    deviceId: () => mintDeviceId(),
    browser: async (opts) => (await import("./browserLogin.js")).browserSignIn(opts),
  };
}

export const defaultServersDeps: ServersCliDeps = {
  configDir: defaultConfigDir,
  defaultServer: () => {
    const config = applyManagedPolicy(readConfigFile(sharedConfigFile(defaultConfigDir())) ?? {});
    return { url: config.convex_url, locked: !!effectivePolicy(config).values.convex_url };
  },
  cwd: () => process.env.CODECAST_CWD || process.cwd(),
  log: (line) => console.log(line),
  login: defaultLogin,
  readStdin: () => fs.readFileSync(0, "utf-8"),
  profiles: async () => (await import("./readProfiles.js")).readProfileInventories(),
};

function load(deps: ServersCliDeps): { store: ServerStore; dir: string; defaultUrl?: string } {
  const dir = deps.configDir();
  const { url: defaultUrl, locked } = deps.defaultServer();
  if (locked) throw new ServerConfigError("your organization's policy sets the server, so extra servers are off and cannot be changed here");
  const read = readServerStore(dir, defaultUrl);
  // A store that cannot take effect is not edited around: the problems are shown, and fixed by removing what they name.
  if (read.problems.length > 0) throw new ServerConfigError(`${path.join(dir, "servers.json")} has problems, so nothing can be added to it until they are fixed:\n  ${read.problems.join("\n  ")}`);
  return { store: { servers: read.servers, rules: read.rules }, dir, defaultUrl };
}

/**
 * Read, change and write servers.json under its lock, so a change made by the daemon or another `cast server` meanwhile is read, not overwritten.
 * Every command that writes the file goes through here, and `verb` names it for the refusal: a change to servers.json is
 * for a person at this machine, never for an agent a server started (refuseInsideServerSession).
 */
function edit<T>(deps: ServersCliDeps, verb: string, change: (loaded: { store: ServerStore; dir: string; defaultUrl?: string }) => T): T {
  refuseInsideServerSession(verb, deps);
  return withServersLock(deps.configDir(), () => change(load(deps)));
}

const pinned = (dir: string, name: string): number => new ServerLedger(path.join(dir, LEDGER_FILE)).countOn(name);

export function runAdd(name: string, url: string, opts: { webUrl?: string; siteUrl?: string }, deps: ServersCliDeps): void {
  refuseInsideServerSession("add", deps);
  const bad = serverNameError(name);
  if (bad) throw new ServerConfigError(bad);
  const cleanUrl = url.replace(/\/+$/, "");
  const siteUrl = opts.siteUrl?.replace(/\/+$/, "");
  if (siteUrl !== undefined && explicitSiteOf(siteUrl) === undefined) throw new ServerConfigError(`--site-url ${siteUrl} is not an https address (http is for this machine only)`);
  if (!siteOfServer({ url: cleanUrl, ...(siteUrl ? { site_url: siteUrl } : {}) })) throw new ServerConfigError(noSiteMessage(name, cleanUrl));
  edit(deps, "add", ({ store, dir, defaultUrl }) => {
    if (store.servers[name]) throw new ServerConfigError(`server ${name} is already stored (${store.servers[name].url}). Remove it first: cast server rm ${name}`);
    store.servers[name] = { url: cleanUrl, ...(siteUrl ? { site_url: explicitSiteOf(siteUrl)! } : {}), ...(opts.webUrl ? { web_url: opts.webUrl.replace(/\/+$/, "") } : {}) };
    writeServerStore(store, dir, defaultUrl);
    deps.log(`Added server ${name} (${store.servers[name].url}). It has no sign-in yet: cast server login ${name}`);
    deps.log(`Then send a folder to it: cast server rule add <folder> ${name}`);
  });
}

export function runLs(opts: { json?: boolean }, deps: ServersCliDeps, shown?: ShownProfiles): void {
  const dir = deps.configDir();
  const { url: defaultUrl } = deps.defaultServer();
  const read = readServerStore(dir, defaultUrl);
  const ledger = new ServerLedger(path.join(dir, LEDGER_FILE));
  const rows = [
    { name: DEFAULT_SERVER, url: defaultUrl ?? null, signed_in: !!readConfigFile(sharedConfigFile(dir))?.auth_token, sessions: ledger.countOn(DEFAULT_SERVER) },
    ...Object.entries(read.servers).map(([name, s]) => ({ name, url: s.url, signed_in: storedToken(s) !== undefined, sessions: ledger.countOn(name), mode: s.mode ?? "full", share: [...storedShare(s.share)], ...(shown && sharedCategories(s.share).has("profiles") ? { profile_ids: shown } : {}) })),
  ];
  if (opts.json) return deps.log(JSON.stringify({ servers: rows, rules: read.rules, problems: read.problems }, null, 2));
  for (const r of rows) deps.log(`${r.name}  ${r.url ?? "(no address set)"}  ${r.signed_in ? "signed in" : "not signed in"}${"mode" in r ? `  ${r.mode === "full" || r.mode === SYNC_ONLY ? r.mode : "unknown mode, its commands are held"}` : ""}${"share" in r ? `  shares ${r.share.length ? r.share.join(",") : "nothing"}${r.share.some((c) => !isShareCategory(c)) ? ` (${r.share.filter((c) => !isShareCategory(c)).join(",")} unknown here, never sent)` : ""}` : ""}${r.sessions ? `  ${r.sessions} pinned` : ""}`);
  for (const r of rows) if ("profile_ids" in r && r.profile_ids) for (const line of profileLines(r.profile_ids)) deps.log(`  ${r.name} sends ${line}`);
  deps.log(read.rules.length === 0 ? "No folder rules: every folder syncs to the default server." : "Folder rules (longest match wins, anything else goes to default):");
  for (const rule of read.rules) deps.log(`  ${rule.path_prefix} -> ${rule.server}`);
  for (const p of read.problems) deps.log(`PROBLEM: ${p}`);
  for (const [name, s] of Object.entries(read.servers)) if (!siteOfServer(s)) deps.log(`PROBLEM: ${noSiteMessage(name, s.url)}`);
  for (const [name, s] of Object.entries(read.servers)) if (s.auth_token && s.token_origin === undefined) deps.log(`Server ${name} has a stored token with no origin recorded, so it is not sent anywhere: cast server login ${name}`);
  if (read.problems.length > 0) deps.log("Until this is fixed, no extra server takes effect and folders under a rule are held back.");
}

export function runRm(name: string, opts: { force?: boolean }, deps: ServersCliDeps): void {
  edit(deps, "rm", ({ store, dir, defaultUrl }) => {
    if (!store.servers[name]) throw new ServerConfigError(`no server named ${name}. See them with: cast server ls`);
    const rules = store.rules.filter((r) => r.server === name);
    const count = pinned(dir, name);
    if ((rules.length > 0 || count > 0) && !opts.force) {
      throw new ServerConfigError(`server ${name} still has ${rules.length} folder rule(s) and ${count} session(s) synced to it. Sessions never move between servers, so removing it leaves them without a server to sync to. Remove it anyway with --force (its rules go too)`);
    }
    delete store.servers[name];
    store.rules = store.rules.filter((r) => r.server !== name);
    writeServerStore(store, dir, defaultUrl);
    deps.log(`Removed server ${name} and its sign-in from this machine.${rules.length > 0 ? ` Dropped ${rules.length} rule(s).` : ""}${count > 0 ? ` ${count} session(s) stay pinned to it and are not sent to any other server.` : ""}`);
    deps.log(APPLY);
  });
}

export async function runLogin(name: string, token: string | undefined, deps: ServersCliDeps): Promise<void> {
  // Before the sign-in, not only before the write: a login that reads stdin or opens a browser is no help to an agent either.
  refuseInsideServerSession("login", deps);
  const { store } = load(deps);
  const server = store.servers[name];
  if (!server) throw new ServerConfigError(`no server named ${name}. Add it first: cast server add ${name} <url>`);
  const io = deps.login();
  const setup = token === "-" ? deps.readStdin().trim() : token;
  const creds = setup ? await loginWithSetupToken({ name, ...server }, setup, io) : await loginWithBrowser({ name, ...server }, io);
  // The sign-in took a while: merge into the file as it is now, under the lock, not into what was read before it.
  edit(deps, "login", ({ store: now, dir: where, defaultUrl: url }) => {
    const current = now.servers[name];
    if (!current) throw new ServerConfigError(`server ${name} was removed while signing in to it`);
    now.servers[name] = { ...current, auth_token: storedFromBearer(creds.auth_token), ...(originOf(server.url) ? { token_origin: originOf(server.url)! } : {}), ...(server.site_url !== undefined && explicitSiteOf(server.site_url) ? { token_site: explicitSiteOf(server.site_url)! } : {}), ...(creds.user_id ? { user_id: creds.user_id } : {}), ...(creds.team_id ? { team_id: creds.team_id } : {}) };
    writeServerStore(now, where, url);
    deps.log(`Signed in to server ${name} (${server.url}).${creds.user_id ? ` User ${creds.user_id}.` : ""}`);
    deps.log(APPLY);
  });
}

/** `cast server mode <name> sync-only|full`: what the server may have this machine do. Only here, at the machine, is a mode written. */
export function runMode(name: string, mode: string, deps: ServersCliDeps): void {
  refuseInsideServerSession("mode", deps);
  if (name === DEFAULT_SERVER) throw new ServerConfigError("the default server has no mode: it is this machine's own server and always runs its commands. Only an extra server can be sync-only");
  if (mode !== SYNC_ONLY && mode !== "full") throw new ServerConfigError(`mode must be sync-only or full, not ${mode}`);
  edit(deps, "mode", ({ store, dir, defaultUrl }) => {
    const entry = store.servers[name];
    if (!entry) throw new ServerConfigError(`no server named ${name}. See them with: cast server ls`);
    store.servers[name] = { ...entry, mode };
    writeServerStore(store, dir, defaultUrl);
    deps.log(mode === SYNC_ONLY
      ? `Server ${name} is sync-only. It still syncs its folders' sessions, and its commands (start, resume, fork, send keys, stop and the rest) are refused with that reason, except version. Nothing already synced changes.`
      : `Server ${name} is full. Its commands run again, each checked against its own sessions and folders.`);
    deps.log("A running daemon applies this within about a second, with no restart.");
  });
}

/** What each agent's profile ids are, one line per agent: `codex: alice, bob`, and the ids left out with the reason. */
function profileLines(shown: ShownProfiles): string[] {
  return (Object.keys(shown) as ProfileAgent[]).map((agent) => {
    const { ids, withheldIds } = shown[agent];
    return `${agent} profiles: ${ids.length ? ids.join(", ") : "none"}${withheldIds.length ? ` (withheld: ${withheldIds.join(", ")}, ${WITHHELD_REASON})` : ""}`;
  });
}

/** The ids each agent's server is sent when `profiles` is shared with any extra server, as this machine holds them now, else undefined. A machine that cannot read them shows none. */
export async function sharedProfileIds(deps: ServersCliDeps, only?: string): Promise<ShownProfiles | undefined> {
  const store = readServerStore(deps.configDir(), deps.defaultServer().url);
  const wanted = Object.entries(store.servers).filter(([name, s]) => (only === undefined || name === only) && sharedCategories(s.share).has("profiles"));
  if (wanted.length === 0) return undefined;
  try {
    return shownProfiles(await (deps.profiles ?? (async () => ({})))());
  } catch {
    return shownProfiles({});
  }
}

/** How a person renames a saved Codex account by hand: the profile is a directory under the config dir and a key in its index (codexAccounts.ts profileDir and indexPath). `old` is a withheld id, the example for the rest. */
export function renameSteps(configDir: string, old: string): string[] {
  const root = path.join(configDir, "codex-accounts");
  return [
    `To rename the withheld Codex account "${old}" (repeat for each withheld id):`,
    `  1. Move the profile directory: mv ${path.join(root, old)} ${path.join(root, "<new-name>")}`,
    `  2. In ${path.join(configDir, "codex-accounts.json")}, under "profiles", change the key "${old}" to "<new-name>".`,
    "  A new name is up to 41 letters, digits, dots, underscores or dashes, starting with a letter or digit, and is not the email's local part, its domain's first label or that label with a -N suffix.",
  ];
}

/** After `cast server share`: the exact profile ids the server is sent, before they leave, and what an id is. */
export async function showSentProfiles(name: string, deps: ServersCliDeps): Promise<void> {
  const shown = await sharedProfileIds(deps, name);
  if (!shown) return;
  deps.log(`Profile ids sent to ${name} (a profile's id is its name on this machine, with its models' ids):`);
  for (const line of profileLines(shown)) deps.log(`  ${line}`);
  deps.log(`A Claude provider profile is named for its config directory, so an id can spell a name. A saved Codex account that codex login named for its email is withheld (never sent, and the server cannot launch it) until you rename it. (Saved Claude logins are never sent.) cast has no command that renames a saved account, so rename it by hand (steps below), and the ids above are what leave this machine. To send none, drop profiles from the list: cast server share ${name} <the other categories>.`);
  const [first] = shown.codex.withheldIds;
  if (first) for (const line of renameSteps(deps.configDir(), first)) deps.log(line);
}

/** Every command that writes servers.json (add, rm, login, mode, share, rule add, rule rm) is for a person at this machine. Refused inside a session of an extra server (or with CODECAST_SERVER naming one, which `cast --server X` sets): an agent a server started could otherwise widen what that server sees, or send other folders' new sessions to it. This is a guard, not a boundary (a full server's agent has a shell as this user): only sync-only stops a server driving this machine. */
function refuseInsideServerSession(verb: string, deps: ServersCliDeps): void {
  const env = deps.env?.() ?? process.env;
  const pinned = serverOfEnvironment(env, path.join(deps.configDir(), LEDGER_FILE));
  const named = env.CODECAST_SERVER && env.CODECAST_SERVER !== DEFAULT_SERVER ? env.CODECAST_SERVER : undefined;
  const server = pinned && pinned !== DEFAULT_SERVER ? pinned : named;
  if (server) throw new ServerConfigError(`cast server ${verb} is for a person at this machine and is refused inside a session of server ${server}`);
}

/** `cast server share <name> [categories...]`: what the server is shared of this machine, set exactly. Only here, at the machine, is it written. */
export function runShare(name: string, categories: string[], deps: ServersCliDeps): void {
  refuseInsideServerSession("share", deps);
  if (name === DEFAULT_SERVER) throw new ServerConfigError("the default server is shared everything: it is this machine's own server. Only an extra server has a share list");
  const names = [...new Set(categories)];
  const unknown = names.filter((c) => c !== SHARE_NONE && !isShareCategory(c));
  if (unknown.length > 0) throw new ServerConfigError(`unknown ${unknown.length > 1 ? "categories" : "category"} ${unknown.join(", ")}: the categories are ${SHARE_CATEGORIES.join(", ")}, or ${SHARE_NONE} to share nothing`);
  if (names.includes(SHARE_NONE) && names.length > 1) throw new ServerConfigError(`${SHARE_NONE} shares nothing, so it takes no other category`);
  if (names.length === 0) {
    const entry = load(deps).store.servers[name];
    if (!entry) throw new ServerConfigError(`no server named ${name}. See them with: cast server ls`);
    const now = storedShare(entry.share);
    return deps.log(`Server ${name} is shared ${now.length ? now.join(", ") : "nothing"}${entry.share === undefined ? " (the default)" : ""}. Set it with: cast server share ${name} <${SHARE_CATEGORIES.join("|")}>... or ${SHARE_NONE}`);
  }
  const share = SHARE_CATEGORIES.filter((c) => names.includes(c));
  edit(deps, "share", ({ store, dir, defaultUrl }) => {
    const entry = store.servers[name];
    if (!entry) throw new ServerConfigError(`no server named ${name}. See them with: cast server ls`);
    store.servers[name] = { ...entry, share };
    writeServerStore(store, dir, defaultUrl);
    deps.log(share.length > 0
      ? `Server ${name} is shared ${share.join(", ")} of this machine, and nothing else of it beyond its own sessions. What it already stored is not cleared.`
      : `Server ${name} is shared nothing of this machine beyond its own sessions. What it already stored is not cleared.`);
    deps.log("A running daemon applies this at its next heartbeat to that server, with no restart.");
  });
}

export function runRuleAdd(folder: string, server: string, deps: ServersCliDeps): void {
  edit(deps, "rule add", ({ store, dir, defaultUrl }) => {
    if (server !== DEFAULT_SERVER && !store.servers[server]) throw new ServerConfigError(`no server named ${server}. Add it first: cast server add ${server} <url>`);
    store.rules.push({ path_prefix: folder, server });
    writeServerStore(store, dir, defaultUrl);
    deps.log(`${canonicalFolder(folder)} -> ${server}. New sessions in that folder sync to ${server === DEFAULT_SERVER ? "the default server" : `server ${server}`}; sessions already synced keep the server they started on.`);
    deps.log(APPLY);
  });
}

export function runRuleRm(folder: string, deps: ServersCliDeps): void {
  edit(deps, "rule rm", ({ store, dir, defaultUrl }) => {
    const key = canonicalFolder(folder);
    const left = store.rules.filter((r) => canonicalFolder(r.path_prefix) !== key);
    if (left.length === store.rules.length) throw new ServerConfigError(`no rule for ${key}. See them with: cast server ls`);
    store.rules = left;
    writeServerStore(store, dir, defaultUrl);
    deps.log(`Removed the rule for ${key}. New sessions there go by the next rule up, or to the default server; sessions already synced keep their server.`);
    deps.log(APPLY);
  });
}

export function runWhich(folder: string | undefined, deps: ServersCliDeps): void {
  const dir = deps.configDir();
  const read = readServerStore(dir, deps.defaultServer().url);
  const target = canonicalFolder(folder ?? deps.cwd());
  if (read.problems.length > 0) return deps.log(`${target}: unknown, the server rules cannot be applied (${read.problems[0]})`);
  const rule = matchServerRule(read.rules, target);
  const name = rule?.server ?? DEFAULT_SERVER;
  const url = name === DEFAULT_SERVER ? deps.defaultServer().url : read.servers[name]?.url;
  deps.log(`${target} -> ${name} (${url ?? "no address set"})${rule ? `, by the rule for ${rule.path_prefix}` : ", no rule covers it"}`);
}

/** Add the extra-server commands to the `server` group, beside headers and cert. */
export function mountServerCommands(server: Command, deps: ServersCliDeps = defaultServersDeps): void {
  // A refusal prints its one line, which names the server, and ends the command with a failure.
  const run = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof ServerConfigError || err instanceof LoginError)) throw err;
      console.error(err.message);
      process.exitCode = 1;
    }
  };
  server.command("ls").description("The default server and each extra server, whether this machine is signed in, and the folder rules")
    .option("--json", "machine-readable").allowExcessArguments(false)
    .action((o: { json?: boolean }) => run(async () => runLs(o, deps, await sharedProfileIds(deps)))());
  server.command("add <name> <url>").description("Store an extra server (its Convex address). Sign in with cast server login, then send folders to it with cast server rule add")
    .option("--web-url <url>", "the server's web app, for signing in through the browser")
    .option("--site-url <url>", "the server's HTTP-actions address, for an address that is not <name>.convex.cloud (that one is derived)").allowExcessArguments(false)
    .action((name: string, url: string, o: { webUrl?: string; siteUrl?: string }) => run(async () => runAdd(name, url, o, deps))());
  server.command("rm <name>").description("Remove an extra server and its sign-in from this machine (sessions already synced to it stay there)")
    .option("--force", "remove it though sessions are synced to it or rules name it").allowExcessArguments(false)
    .action((name: string, o: { force?: boolean }) => run(async () => runRm(name, o, deps))());
  server.command("login <name> [token]").description("Sign this machine in to an extra server: through its web app in a browser, or with a setup token (- reads it from stdin)")
    .allowExcessArguments(false)
    .action((name: string, token: string | undefined) => run(() => runLogin(name, token, deps))());
  server.command("mode <name> <mode>").description("Whether an extra server may have this machine run its commands: sync-only keeps its sessions syncing and refuses every command but version, full is the default")
    .allowExcessArguments(false)
    .action((name: string, mode: string) => run(async () => runMode(name, mode, deps))());
  server.command("share <name> [categories...]").description(`What an extra server is shared of this machine besides its own sessions: ${SHARE_CATEGORIES.join(", ")} (${SHARE_NONE} for nothing; resources by default). Sets the list exactly; with no category it shows it`)
    .allowExcessArguments(false)
    .action((name: string, categories: string[]) => run(async () => { runShare(name, categories, deps); await showSentProfiles(name, deps); })());
  server.command("which [folder]").description("The server a folder's sessions sync to (default: the current folder)").allowExcessArguments(false)
    .action((folder: string | undefined) => run(async () => runWhich(folder, deps))());
  const rule = server.command("rule").description("Folder rules: which server a folder's new sessions sync to (longest match wins, the rest go to the default)");
  rule.command("add <folder> <server>").description("Send new sessions under a folder to a server (a folder has one rule)").allowExcessArguments(false)
    .action((folder: string, name: string) => run(async () => runRuleAdd(folder, name, deps))());
  rule.command("ls", { isDefault: true }).description("The folder rules").option("--json", "machine-readable").allowExcessArguments(false)
    .action((o: { json?: boolean }) => run(async () => runLs(o, deps))());
  rule.command("rm <folder>").description("Remove a folder's rule").allowExcessArguments(false)
    .action((folder: string) => run(async () => runRuleRm(folder, deps))());
}
