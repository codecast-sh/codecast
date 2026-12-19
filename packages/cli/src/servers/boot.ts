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
import { DEFAULT_SERVER } from "./rules.js";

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
  opts.log(`[SERVERS] default plus ${lanes.size} extra server(s): ${[...lanes.keys()].join(", ") || "none"}; ${store.rules.length} folder rule(s)`);
  return routed.asSyncService();
}
