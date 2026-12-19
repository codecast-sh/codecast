// The daemon's one way to get its SyncService.
//
// With no servers.json (every machine today) this is `new SyncService(...)`
// with the arguments the daemon always passed, and nothing else is loaded or
// written: a single-server machine behaves exactly as it did. With servers
// stored, the daemon gets the router (routedSync.ts) in its place.
//
// Loaded by dynamic import only: the daemon's static graph is at its ceiling.

import { SyncService } from "../syncService.js";
import { bearerFromStored } from "../bearerToken.js";
import { defaultConfigDir } from "../config/configDir.js";
import { effectivePolicy } from "../config/managedPolicy.js";
import type { Config } from "../config/types.js";
import * as path from "node:path";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { RoutedSync, type LaneEntry } from "./routedSync.js";
import { readServerStore, type StoredServer } from "./store.js";
import { DEFAULT_SERVER, ServerConfigError, folderIsRuled, resolveServerForFolder } from "./rules.js";
import { holdLaneClaim, isLaneConfig, releaseLaneClaims, startServerLanes, type LaneCommand } from "./lanes.js";
import { makeScope, type Scope } from "./scope.js";
import { conversationTargets } from "./active.js";

export { isLaneConfig };
import { hasTmux } from "../tmux.js";
import { deviceId, deviceLabel, stableHostnameAsync } from "../remote/device.js";

let current: RoutedSync | null = null;

/** The router this daemon runs on, or null on a single-server machine. */
export function routedSync(): RoutedSync | null {
  return current;
}

/** A stored server's token as the wire carries it, or undefined when not signed in or unreadable on this machine. */
export function laneToken(entry: StoredServer): string | undefined {
  if (!entry.auth_token) return undefined;
  try {
    return bearerFromStored(entry.auth_token);
  } catch {
    return undefined;
  }
}

export function laneEntries(servers: Record<string, StoredServer>): Map<string, LaneEntry> {
  return new Map(Object.entries(servers).map(([name, s]) => [name, { name, url: s.url, userId: s.user_id, teamId: s.team_id, token: () => laneToken(s) }]));
}

export const POLICY_LOCK_PROBLEM = "your organization's policy sets the server, so extra servers are off";

export function createDaemonSync(opts: {
  convexUrl: string;
  config: Pick<Config, "auth_token" | "user_id" | "team_id">;
  /** The session -> conversation map the daemon already keeps; its sessions were synced before any rule existed, so they are pinned to the default. */
  conversationCache: () => Record<string, string>;
  log: (line: string) => void;
  configDir?: string;
}): SyncService {
  current = null;
  conversationTargets.of = null;
  const def = new SyncService({ convexUrl: opts.convexUrl, authToken: opts.config.auth_token, userId: opts.config.user_id });
  const store = readServerStore(opts.configDir ?? defaultConfigDir(), opts.convexUrl);
  const locked = !!effectivePolicy(opts.config as Config).values.convex_url;
  const problems = [...store.problems, ...(locked && Object.keys(store.servers).length > 0 ? [POLICY_LOCK_PROBLEM] : [])];
  if (Object.keys(store.servers).length === 0 && problems.length === 0) return def;
  for (const p of problems) opts.log(`[SERVERS] ${p}`);
  const ledger = new ServerLedger(opts.configDir ? path.join(opts.configDir, LEDGER_FILE) : undefined);
  const lanes = problems.length > 0 ? new Map<string, LaneEntry>() : laneEntries(store.servers);
  const cache = opts.conversationCache();
  ledger.pinAll(Object.entries(cache), DEFAULT_SERVER);
  const routed = new RoutedSync({
    def,
    defaultIdentity: { userId: opts.config.user_id, teamId: opts.config.team_id, token: opts.config.auth_token },
    lanes,
    rules: store.rules,
    ledger,
    problems,
    make: (lane) => new SyncService({ convexUrl: lane.url, authToken: lane.token(), userId: lane.userId }),
    log: opts.log,
  });
  current = routed;
  conversationTargets.of = targetFor;
  opts.log(`[SERVERS] default plus ${lanes.size} extra server(s): ${[...lanes.keys()].join(", ") || "none"}; ${store.rules.length} folder rule(s)`);
  return routed.asSyncService();
}

/** The site URL and token to reach a conversation's own server: `fallback` (the default's) unless the conversation was synced to an extra server. */
export async function credsFor<T extends { siteUrl: string | null; apiToken: string | null }>(conversationId: string, fallback: T): Promise<T> {
  const name = current?.ledger.serverOf(conversationId);
  if (!current || !name || name === DEFAULT_SERVER) return fallback;
  const lane = current.laneEntry(name);
  const token = lane?.token();
  if (!lane || !token) throw new ServerConfigError(`this machine is not signed in to server ${name}, which holds this session: run cast server login ${name}`);
  return { ...fallback, siteUrl: lane.url.replace(".cloud", ".site"), apiToken: token };
}

/** The address and token of the server a conversation syncs to, for a call made through a client of its own (one built from config.json would be the default's). Undefined for a default session. */
function targetFor(conversationId: string): { convexUrl: string; token: string } | undefined {
  const name = current?.ledger.serverOf(conversationId);
  if (!current || !name || name === DEFAULT_SERVER) return undefined;
  const lane = current.laneEntry(name);
  const token = lane?.token();
  if (!lane || !token) throw new ServerConfigError(`this machine is not signed in to server ${name}, which holds this session: run cast server login ${name}`);
  return { convexUrl: lane.url, token };
}

/** Whether an id (a conversation, a session) syncs to `server`: what a per-server report counts or lists. */
export function owns(server: string): ((id: string) => boolean) | undefined {
  return current ? (id) => (current!.ledger.serverOf(id) ?? DEFAULT_SERVER) === server : undefined;
}

/** What the default server may be told about this machine's folders and sessions, from the router's live rules and ledger. Open (everything) on a single-server machine. */
export function hereScope(): Scope {
  if (!current) return makeScope({ server: DEFAULT_SERVER, rules: [], held: false, serverOfId: () => undefined, open: true });
  const routed = current;
  return makeScope({ server: DEFAULT_SERVER, rules: routed.rules(), held: routed.held(), serverOfId: (id) => routed.ledger.serverOf(id) });
}

/** What the default server's own reports may count: undefined (everything) on a single-server machine. */
export function defaultOwns(): ((id: string) => boolean) | undefined {
  return owns(DEFAULT_SERVER);
}

/** The ids the default server may be asked about: a session the ledger gives to another server is never named to it. */
export function defaultIds(ids: string[]): string[] {
  return hereScope().sessions(ids, (id) => id);
}

/**
 * The default server's heartbeat body as it may go out: the folders,
 * repositories, line checkouts and harness file changes it lists are the ones
 * its own sessions work in. Untouched on a single-server machine.
 */
export function defaultBeat<T extends Record<string, unknown>>(body: T): T {
  if (!current) return body;
  const scope = hereScope();
  const out: Record<string, unknown> = { ...body };
  if (Array.isArray(out.local_project_roots)) out.local_project_roots = out.local_project_roots.filter((f) => typeof f === "string" && scope.folder(f));
  if (Array.isArray(out.git_plane)) out.git_plane = out.git_plane.filter((r) => typeof r?.root === "string" && scope.folder(r.root));
  if (Array.isArray(out.line_slots)) out.line_slots = out.line_slots.filter((s) => typeof s?.root === "string" && scope.folder(s.root));
  // A file the harness changed under a ruled folder (a project's capability) names that folder.
  if (Array.isArray(out.harness_changes)) out.harness_changes = out.harness_changes.filter((c) => typeof c?.file !== "string" || scope.folder(c.file.startsWith("~/") ? path.join(process.env.HOME || "", c.file.slice(2)) : c.file));
  return out as T;
}

/** The items whose `root` folder the default server owns: what the default server may be told about. All of them on a single-server machine. */
export function defaultFolders<T extends { root: string }>(items: T[]): T[] {
  return hereScope().folders(items, (i) => i.root);
}

/** Whether a line of the daemon's own log may go to the default server: not when it names a session or a folder that belongs to another. */
export function logBelongsToDefault(message: string): boolean {
  if (!current) return true;
  for (const m of message.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) {
    const owner = current.ledger.serverOf(m[0]);
    if (owner && owner !== DEFAULT_SERVER) return false;
  }
  for (const m of message.matchAll(/(?:^|[\s"'=(:,])((?:\/|~\/)[^\s"'),;]+)/g)) {
    if (folderIsRuled(current.rules(), m[1]) && resolveServerForFolder(current.rules(), m[1]) !== DEFAULT_SERVER) return false;
  }
  return true;
}

/** Whether the default server may be told about a workflow run: its session is not another server's, and neither is its folder. */
export function defaultOwnsRun(sessionId: string | undefined, folder: string | undefined): boolean {
  if (!current) return true;
  const owner = sessionId ? current.ledger.serverOf(sessionId) : undefined;
  if (owner && owner !== DEFAULT_SERVER) return false;
  return !folder || resolveServerForFolder(current.rules(), folder) === DEFAULT_SERVER;
}

/** The logs the default server may receive: those that name nothing of another server's work. All of them on a single-server machine. */
export function uploadableLogs<T extends { message: string }>(logs: T[]): T[] {
  return current ? logs.filter((l) => logBelongsToDefault(l.message)) : logs;
}

let claimBootId = "";

/** Remember a command lease just taken: the default's through the daemon's own hold (`holdDefault`), a lane's in the lane's own record, so each is handed back to its own server. */
export function holdClaim(config: object, commandId: string, holdDefault: (id: string) => void): void {
  if (isLaneConfig(config)) holdLaneClaim(config, commandId);
  else holdDefault(commandId);
}

/** Hand every lane's live command lease back on a graceful stop. 0 on a single-server machine. */
export async function releaseHeldLaneClaims(budgetMs?: number): Promise<number> {
  return current ? releaseLaneClaims(current, { deviceId: deviceId(), bootId: claimBootId }, budgetMs) : 0;
}

/** Start each extra server's heartbeat and command loops. Nothing starts on a single-server machine. */
export function startLanes(opts: {
  log: (line: string) => void;
  execute: Parameters<typeof startServerLanes>[0]["execute"];
  defaultConfig: () => Config | null;
  version: string;
  bootId: string;
  /** The daemon's sync backlog numbers, counted for the ids `owns` accepts. */
  health: (owns?: (id: string) => boolean) => Promise<Record<string, unknown>>;
}): (() => void) | null {
  const routed = current;
  if (!routed || routed.laneNames().length === 0) return null;
  claimBootId = opts.bootId;
  return startServerLanes({
    routed,
    log: opts.log,
    execute: opts.execute as (cmds: LaneCommand[], config: Config, source: string) => Promise<void>,
    defaultConfig: opts.defaultConfig,
    rules: () => routed.rules(),
    home: () => process.env.HOME || "",
    defaultUrl: () => opts.defaultConfig()?.convex_url,
    machine: async (server) => ({
      version: opts.version, platform: process.platform, pid: process.pid, has_tmux: hasTmux(), device_id: deviceId(), device_label: deviceLabel(),
      boot_id: opts.bootId, device_hostname: await stableHostnameAsync(), ...(await opts.health(owns(server))),
    }),
  });
}
