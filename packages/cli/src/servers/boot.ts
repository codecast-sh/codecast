// The daemon's one way to get its SyncService.
//
// With no servers.json (every machine today) this is `new SyncService(...)`
// with the arguments the daemon always passed, and nothing else is loaded or
// written: a single-server machine behaves exactly as it did. With servers
// stored, or with any session still pinned to a server other than the default
// (the file was deleted, or its last server removed), the daemon gets the
// router (routedSync.ts) in its place: a session whose server is gone is
// refused, never sent to the default.
//
// Loaded by dynamic import only: the daemon's static graph is at its ceiling.

import { SyncService } from "../syncService.js";
import { bearerFromStored, secretFromStored } from "../bearerToken.js";
import { defaultConfigDir } from "../config/configDir.js";
import { effectivePolicy } from "../config/managedPolicy.js";
import type { Config } from "../config/types.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { postCommandResult } from "../commandResult.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { RoutedSync, type LaneEntry, type RuleState } from "./routedSync.js";
import { readServerStore, serversPath, storedAuthTokens, storedToken, type StoredServer } from "./store.js";
import { DEFAULT_SERVER, ServerConfigError, folderIsRuled, resolveServerForFolder } from "./rules.js";
import { commandRefusal, holdLaneClaim, isLaneConfig, pinCommand, releaseLaneClaims, startServerLanes, type LaneCommand } from "./lanes.js";
import { paneTargets, type PaneFacts } from "./attribute.js";
import { recordedFor, resolvedFolderRefusal } from "./place.js";
import { makeScope, type Scope } from "./scope.js";
import { extraSecrets, rebuildKnownValues } from "../knownValueRedaction.js";
import { conversationTargets } from "./active.js";
import { credsFor, router } from "./router.js";
import { siteOfServer } from "./site.js";
import { accountRefusal, profileRefusalWaiting, type ProfileAgent, type ProfileWait, type ShareSources } from "./shareOut.js";

export { isLaneConfig };
import { hasTmux, tmuxRunAsync } from "../tmux.js";
import { deviceId, deviceLabel, stableHostnameAsync } from "../remote/device.js";

export { credsFor };

/** The router this daemon runs on, or null on a single-server machine. */
export function routedSync(): RoutedSync | null {
  return router.current;
}

/** A stored server's token as the wire carries it, or undefined when not signed in or unreadable on this machine. */
export function laneToken(entry: StoredServer): string | undefined {
  return storedToken(entry);
}

/** Every form of a stored token a transcript could hold: the bearer, the stored form and the secret inside it. */
function tokenForms(stored: string): string[] {
  const out = [stored];
  for (const read of [() => bearerFromStored(stored), () => secretFromStored(stored)]) {
    try { out.push(read()); } catch { /* not readable on this machine: the stored form still counts */ }
  }
  return out;
}

function laneSecrets(entry: StoredServer): string[] {
  return entry.auth_token ? tokenForms(entry.auth_token) : [];
}

export function laneEntries(servers: Record<string, StoredServer>): Map<string, LaneEntry> {
  return new Map(Object.entries(servers).map(([name, s]) => [name, { name, url: s.url, userId: s.user_id, teamId: s.team_id, webUrl: s.web_url, site: siteOfServer(s), mode: s.mode, share: s.share, token: () => laneToken(s), secrets: () => laneSecrets(s) }]));
}

export const POLICY_LOCK_PROBLEM = "your organization's policy sets the server, so extra servers are off";

/** A cheap fingerprint of servers.json, to see it change without reading it. */
function fileStamp(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

/**
 * A daemon with no router has no rules to reload, and servers.json appearing
 * under it (the first `cast server add`) would leave folders a new rule gives
 * to another server syncing to the default until someone restarts it. So it
 * looks for the file changing and restarts itself onto the router, once.
 */
function watchForServers(dir: string, bootStamp: string, log: (line: string) => void, restart: () => void, everyMs = 1_000): void {
  const timer = setInterval(() => {
    if (fileStamp(serversPath(dir)) === bootStamp) return;
    clearInterval(timer);
    log("[SERVERS] servers.json changed under a daemon that syncs to one server: restarting so folder rules take effect");
    restart();
  }, everyMs);
  timer.unref?.();
}

let conversationCacheOf: (() => Record<string, string>) | null = null;

/** The sessions the daemon's conversation cache holds for a conversation. */
function sessionsOfConversation(conversationId: string): string[] {
  const cache = conversationCacheOf?.() ?? {};
  return Object.keys(cache).filter((sessionId) => cache[sessionId] === conversationId);
}

export function createDaemonSync(opts: {
  convexUrl: string;
  config: Pick<Config, "auth_token" | "user_id" | "team_id">;
  /** The session -> conversation map the daemon already keeps; its sessions were synced before any rule existed, so they are pinned to the default. */
  conversationCache: () => Record<string, string>;
  log: (line: string) => void;
  configDir?: string;
  /** How often servers.json is looked at for a change, at most (tests set 0). */
  reloadCheckMs?: number;
  /**
   * What the daemon does when servers.json changes under a daemon that booted
   * with the plain service (no router): exit, so its supervisor starts one that
   * routes. Without it nothing is watched, which is what a test wants.
   */
  restart?: () => void;
  /** How often that file is looked at while no router runs (tests shorten it). */
  watchMs?: number;
}): SyncService {
  router.current = null;
  conversationCacheOf = opts.conversationCache;
  conversationTargets.of = null;
  extraSecrets.of = null;
  const def = new SyncService({ convexUrl: opts.convexUrl, authToken: opts.config.auth_token, userId: opts.config.user_id });
  const dir = opts.configDir ?? defaultConfigDir();
  const locked = !!effectivePolicy(opts.config as Config).values.convex_url;
  // The state the stored servers are in now: read again by the router when the file changes.
  const load = (): RuleState => {
    const store = readServerStore(dir, opts.convexUrl);
    const problems = [...store.problems, ...(locked && Object.keys(store.servers).length > 0 ? [POLICY_LOCK_PROBLEM] : [])];
    // A file that cannot take effect starts no lane, but its tokens are still on disk: they stay redacted.
    const tokens = storedAuthTokens(dir);
    return { rules: store.rules, lanes: problems.length > 0 ? new Map<string, LaneEntry>() : laneEntries(store.servers), problems, heldAll: store.unreadable === true, secrets: () => tokens.flatMap(tokenForms) };
  };
  const stamp = fileStamp(serversPath(dir));
  const first = load();
  const ledger = new ServerLedger(opts.configDir ? path.join(opts.configDir, LEDGER_FILE) : undefined);
  if (first.lanes.size === 0 && first.problems.length === 0 && !ledger.hasExtraPins() && !ledger.unreadable) {
    if (opts.restart) watchForServers(dir, stamp, opts.log, opts.restart, opts.watchMs);
    return def;
  }
  for (const p of [...first.problems, ...(ledger.unreadable ? [ledger.unreadable] : [])]) opts.log(`[SERVERS] ${p}`);
  // Not onto a ledger whose pins are unknown: a line appended there would pin a session to the default that an unread line gave to another server.
  if (!ledger.unreadable) ledger.pinAll(Object.entries(opts.conversationCache()), DEFAULT_SERVER);
  const routed = new RoutedSync({
    def,
    defaultIdentity: { userId: opts.config.user_id, teamId: opts.config.team_id, token: opts.config.auth_token },
    lanes: first.lanes,
    rules: first.rules,
    ledger,
    problems: first.problems,
    heldAll: first.heldAll,
    secrets: first.secrets,
    source: { stamp: () => fileStamp(serversPath(dir)), load },
    stamp,
    reloadCheckMs: opts.reloadCheckMs,
    make: (lane) => new SyncService({ convexUrl: lane.url, authToken: lane.token(), userId: lane.userId }),
    log: opts.log,
  });
  router.current = routed;
  conversationTargets.of = targetFor;
  extraSecrets.of = () => routed.secrets();
  // A sign-in added while the daemon runs is hidden from the next line it reads, not the next minute's rebuild.
  routed.onReload(rebuildKnownValues);
  opts.log(`[SERVERS] default plus ${first.lanes.size} extra server(s): ${[...first.lanes.keys()].join(", ") || "none"}; ${first.rules.length} folder rule(s)`);
  return routed.asSyncService();
}

/**
 * Pin every session the daemon's conversation cache names that no ledger line does, each time the daemon saves
 * the cache: a session an agent switch or a fork just made belongs to its conversation's server (the default's
 * when the conversation is not pinned), so the calls that name only the session (counts, browser tabs, resource
 * reports) go there at once and not to the default until the next restart. Nothing on a single-server machine,
 * and nothing while the ledger cannot be read. Every save of the cache also lets the proven links drop the entries
 * whose session the cache now maps to another conversation (provenLinks.ts), on any machine.
 */
export function pinCachedSessions(cache: Record<string, string>): void {
  void import("../provenLinks.js").then((m) => m.dropMovedLinks(cache)).catch(() => {});
  const routed = router.current;
  if (routed && !routed.ledger.unreadable) routed.ledger.pinMissing(cache, DEFAULT_SERVER);
}

/** The address and token of the server a conversation syncs to, for a call made through a client of its own (one built from config.json would be the default's). Undefined for a default session. */
function targetFor(conversationId: string): { convexUrl: string; token: string } | undefined {
  const name = router.current?.ledger.serverOf(conversationId);
  if (!router.current || !name || name === DEFAULT_SERVER) return undefined;
  const lane = router.current.laneEntry(name);
  const token = lane?.token();
  if (!lane || !token) throw new ServerConfigError(`this machine is not signed in to server ${name}, which holds this session: run cast server login ${name}`);
  return { convexUrl: lane.url, token };
}

/** Whether an id (a conversation, a session) syncs to `server`: what a per-server report counts or lists. */
export function owns(server: string): ((id: string) => boolean) | undefined {
  return router.current ? (id) => (router.current!.ledger.serverOf(id) ?? DEFAULT_SERVER) === server : undefined;
}

/** What the default server may be told about this machine's folders and sessions, from the router's live rules and ledger. Open (everything) on a single-server machine. */
export function hereScope(): Scope {
  if (!router.current) return makeScope({ server: DEFAULT_SERVER, rules: [], held: false, serverOfId: () => undefined, open: true });
  const routed = router.current;
  return makeScope({ server: DEFAULT_SERVER, rules: routed.rules(), held: routed.held(), heldAll: routed.heldAll(), serverOfId: (id) => routed.ledger.serverOf(id) });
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
  if (!router.current) return body;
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

/**
 * Whether a line of the daemon's own log, with the metadata it carries, may go
 * to the default server: not when it names a session or a folder that belongs
 * to another. The metadata is read twice, as the session id it names and as
 * the text it serializes to (a stack, a path, a nested id).
 */
export function logBelongsToDefault(message: string, metadata?: unknown): boolean {
  if (!router.current) return true;
  const named = metadata && typeof metadata === "object" ? (metadata as { session_id?: unknown }).session_id : undefined;
  if (typeof named === "string") {
    const owner = router.current.ledger.serverOf(named);
    if (owner && owner !== DEFAULT_SERVER) return false;
  }
  let text = message;
  if (metadata !== undefined) {
    try { text += `\n${JSON.stringify(metadata)}`; } catch { return false; }
  }
  if (router.current.ledger.namesIdOutside(text, DEFAULT_SERVER)) return false;
  const rules = router.current.rules();
  for (const m of text.matchAll(/(?:^|[\s"'=(:,])((?:\/|~\/)[^\s"'),;]+)/g)) {
    if (folderIsRuled(rules, m[1]) && resolveServerForFolder(rules, m[1]) !== DEFAULT_SERVER) return false;
  }
  return true;
}

/** Whether the default server may be told about a workflow run: its session is not another server's, and neither is its folder. */
export function defaultOwnsRun(sessionId: string | undefined, folder: string | undefined): boolean {
  if (!router.current) return true;
  const owner = sessionId ? router.current.ledger.serverOf(sessionId) : undefined;
  if (owner && owner !== DEFAULT_SERVER) return false;
  return !folder || hereScope().folder(folder);
}

/** The logs the default server may receive: those that name nothing of another server's work, in their message or their metadata. All of them on a single-server machine. */
export function uploadableLogs<T extends { message: string; metadata?: unknown }>(logs: T[]): T[] {
  return router.current ? logs.filter((l) => logBelongsToDefault(l.message, l.metadata)) : logs;
}

const SERVER_REFUSAL = "server rules: ";

/**
 * Why a session of `conversationId` may not run in `cwd`, a folder the daemon resolved only after it admitted the
 * command that asked (a foreign path moved under home, a convention, a clone, a regenerated transcript's checkout),
 * or null. The conversation's server (the default's when nobody pinned it) must own the folder unless it is the
 * folder the session already lives in. Nothing on a single-server machine.
 */
export async function placeRefusal(conversationId: string | undefined, cwd: string, command: string, log: (line: string) => void): Promise<string | null> {
  const routed = router.current;
  if (!routed) return null;
  const why = await resolvedFolderRefusal({ ledger: routed.ledger, rules: routed.rules(), held: routed.held(), heldAll: routed.heldAll(), problem: routed.problem(), home: process.env.HOME || "" }, conversationId, cwd, command, sessionsOfConversation);
  if (why) log(`[SERVERS] ${command} in ${cwd} refused: ${why}`);
  return why;
}

/** A start's refusal: the sync scope's (`scope`, null when it allows the folder), else the server rules' for the folder the start resolved to. */
export async function launchRefusal(conversationId: string | undefined, cwd: string, log: (line: string) => void, scope: string | null): Promise<string | null> {
  if (scope) return scope;
  const why = await placeRefusal(conversationId, cwd, "start_session", log);
  return why ? SERVER_REFUSAL + why : null;
}

/** The error a refused start shows: the server rules' own text, else `otherwise` (the sync scope's). */
export function startError(refusal: string, otherwise: string): string {
  return refusal.startsWith(SERVER_REFUSAL) ? refusal.slice(SERVER_REFUSAL.length) : otherwise;
}

const refusedCommands = new Set<string>();

const PANE_FORMAT = ["#{@codecast_session_id}", "#{@codecast_conversation_id}", "#{@codecast_project_path}", "#{pane_current_path}"].join("\t");

/** A tmux user option's value, or undefined when unset (an old tmux hands the placeholder back). */
const stamped = (raw: string | undefined): string | undefined => (raw && raw.trim() && !raw.includes("#{") ? raw.trim() : undefined);

/**
 * What tmux says a pane target runs. The target is read the way the daemon's pane
 * code reads it (a bare name is its first pane) and as written, since either can
 * name a pane: every form that resolves is returned, none when tmux cannot say.
 */
export async function paneFacts(target: string): Promise<PaneFacts[]> {
  const out: PaneFacts[] = [];
  for (const form of new Set([target, target.includes(":") ? target : `${target}:0.0`])) {
    try {
      const r = await tmuxRunAsync(["display-message", "-p", "-t", form, PANE_FORMAT], { timeout: 3_000 });
      if (r.status !== 0 || !r.stdout.trim()) continue;
      const [sessionId, conversationId, project, current] = r.stdout.replace(/\n$/, "").split("\t");
      out.push({ sessionId: stamped(sessionId), conversationId: stamped(conversationId), folder: stamped(project) ?? stamped(current) });
    } catch { /* tmux is not here to ask: the pane stays unattributed */ }
  }
  return out;
}

/**
 * The commands of a delivery batch that this machine may run for the server
 * that sent them. A command that names a session, conversation, parent
 * session, folder or tmux pane another server owns is answered with the
 * reason and left out (attribute.ts), and what a command names of its own is
 * pinned to the server that sent it, so the daemon's own calls about it
 * follow. The default server's commands go through the same check as a
 * lane's. Everything passes on a single-server machine, and a lane's batch
 * (already checked in lanes.ts) passes as it came.
 */
export async function admitCommands<T extends LaneCommand>(cmds: T[], config: Config, log: (line: string) => void, lookup: (target: string) => Promise<PaneFacts[]> = paneFacts): Promise<T[]> {
  if (!router.current || isLaneConfig(config)) return cmds;
  const routed = router.current;
  const ok: T[] = [];
  for (const cmd of cmds) {
    const panes = new Map<string, PaneFacts[]>();
    for (const target of paneTargets(cmd, routed.ledger)) panes.set(target, await lookup(target));
    const why = commandRefusal({ routed, rules: () => routed.rules(), home: () => process.env.HOME || "" }, DEFAULT_SERVER, cmd, panes, await recordedFor(routed.ledger, cmd, process.env.HOME || "", sessionsOfConversation));
    if (!why) {
      pinCommand(routed, DEFAULT_SERVER, cmd);
      ok.push(cmd);
      continue;
    }
    if (refusedCommands.has(cmd.id)) continue;
    refusedCommands.add(cmd.id);
    log(`[SERVERS] default: ${cmd.command} refused: ${why}`);
    const site = config.convex_url?.replace(".cloud", ".site");
    if (site && config.auth_token) await postCommandResult(site, config.auth_token, cmd.id, undefined, why).catch(() => {});
  }
  return ok;
}

/**
 * The environment a `cast` child the daemon runs for the default server's `run_cast` gets: it talks to the
 * default server whatever folder it runs in (the CLI's own choice by folder rule would otherwise send it to
 * the server whose rule covers that folder), and admission has already refused a `--server` of its own.
 * Untouched on a single-server machine.
 */
export function routedEnv(env: Record<string, string>): Record<string, string> {
  return router.current ? { ...env, CODECAST_SERVER: DEFAULT_SERVER } : env;
}

/** The config a command's handlers read settings from: a lane's own (it names that server), else the daemon's live one, as it always was. */
export function commandConfig<T extends object>(config: T, active: T | null): T {
  return isLaneConfig(config) ? config : active ?? config;
}

let claimBootId = "";

/** Remember a command lease just taken: the default's through the daemon's own hold (`holdDefault`), a lane's in the lane's own record, so each is handed back to its own server. */
export function holdClaim(config: object, commandId: string, holdDefault: (id: string) => void): void {
  if (isLaneConfig(config)) holdLaneClaim(config, commandId);
  else holdDefault(commandId);
}

/** Hand every lane's live command lease back on a graceful stop. 0 on a single-server machine. */
export async function releaseHeldLaneClaims(budgetMs?: number): Promise<number> {
  return router.current ? releaseLaneClaims(router.current, { deviceId: deviceId(), bootId: claimBootId }, budgetMs) : 0;
}

/** The wait a lane's beat gives a collector that has not collected yet: presence never waits longer than this on the first profile scan. */
const FIRST_COLLECTION_MS = 3_000;

/**
 * The collectors' own state as the lane's share allowlists read it (shareOut.ts): the inventories the default
 * server's heartbeat carries, refreshed in the background by the same functions, read whether or not the default has
 * been acked them. Each module is loaded when a category is first shared, never before. `home` is the directory the
 * capability scan reads (the person's own, when absent).
 */
export function collectorSources(config: () => Config | null, home?: string): ShareSources {
  return {
    models: async () => {
      const m = await import("../modelInventory.js");
      m.ensureModelInventoryFresh();
      return m.currentModelInventory();
    },
    profiles: async () => {
      const [claude, codex, opencode] = await Promise.all([import("../claudeProfileInventory.js"), import("../codexProfileInventory.js"), import("../opencodeProfileInventory.js")]);
      const timeout = new Promise<void>((resolve) => { const t = setTimeout(resolve, FIRST_COLLECTION_MS); t.unref?.(); });
      await Promise.race([Promise.all([claude.ensureClaudeProfileInventoryFresh(), codex.ensureCodexProfileInventoryFresh(), opencode.ensureOpencodeProfileInventoryFresh()]), timeout]);
      return { claude: claude.currentClaudeProfileInventory(), codex: codex.markAutoNamed(codex.currentCodexProfileInventory()), opencode: opencode.currentOpencodeProfileInventory() };
    },
    capabilities: async () => {
      const c = await import("../capabilities/heartbeat.js");
      // One cache serves the default heartbeat and every lane, and a `home` that differs from the one it last scanned resets
      // it. In the daemon `home` is absent (the person's own, as the default heartbeat scans), so the cache is never reset
      // here; only a test passes another home, and it then owns the cache.
      c.ensureCapabilityInventoryFresh(home);
      return c.currentCapabilityPayload();
    },
    settings: async () => {
      const cfg = config();
      if (!cfg) return undefined;
      const { reportedMachineValues, normalizeSubagentCaps } = await import("@codecast/shared/contracts");
      return { ...reportedMachineValues(cfg as unknown as Record<string, unknown>), subagents_per_machine: normalizeSubagentCaps(cfg.subagents).per_machine };
    },
  };
}

/** The extra server a conversation syncs to and its stored entry, or null for a default conversation and on a single-server machine. A server the ledger names that is no longer stored comes back with `entry` undefined. */
function extraServerOf(conversationId: string): { server: string; entry: LaneEntry | undefined } | null {
  const routed = router.current;
  if (!routed) return null;
  const server = routed.ledger.serverOf(conversationId) ?? DEFAULT_SERVER;
  return server === DEFAULT_SERVER ? null : { server, entry: routed.laneEntry(server) };
}

/**
 * Why the conversation's server may not launch the `id` profile of `agent` here, or null: the profile was not shared with
 * it (`profiles` off, or not among the shared ones), or the server is no longer stored (nothing of this machine is shared
 * with a server this machine does not hold). A launch reads its profile from the server's row as well as from a
 * command's arguments, so this is asked where the profile is resolved (profileShared.ts assertProfileShared). Null for
 * the default server's conversations and on a single-server machine. While the profiles are not collected yet it asks
 * again (a launch cannot be retried by whoever asked), and past PROFILE_WAIT_MS answers with a refusal that names the unreadable inventory.
 */
export async function profileGate(conversationId: string, agent: ProfileAgent, id: string, sources: ShareSources = collectorSources(() => null), wait?: ProfileWait): Promise<string | null> {
  const of = extraServerOf(conversationId);
  if (!of) return null;
  if (!of.entry) return `server ${of.server} is not stored on this machine, so no profile of this machine is shared with it`;
  return profileRefusalWaiting(of.server, of.entry.share, sources, agent, id, wait);
}

/** Why the conversation's server may not launch on a saved Claude account (the pin on its row), or null: never for an extra server, whatever the account (profileGate's twin, profileShared.ts assertAccountShared). */
export function accountGate(conversationId: string): string | null {
  const of = extraServerOf(conversationId);
  return of ? accountRefusal(of.server) : null;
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
  const routed = router.current;
  if (!routed) return null;
  claimBootId = opts.bootId;
  return startServerLanes({
    routed,
    log: opts.log,
    execute: opts.execute as (cmds: LaneCommand[], config: Config, source: string) => Promise<void>,
    defaultConfig: opts.defaultConfig,
    rules: () => routed.rules(),
    home: () => process.env.HOME || "",
    defaultUrl: () => opts.defaultConfig()?.convex_url,
    share: collectorSources(opts.defaultConfig),
    machine: async (server) => ({
      version: opts.version, platform: process.platform, pid: process.pid, has_tmux: hasTmux(), device_id: deviceId(), device_label: deviceLabel(),
      boot_id: opts.bootId, device_hostname: await stableHostnameAsync(), ...(await opts.health(owns(server))),
    }),
  });
}
