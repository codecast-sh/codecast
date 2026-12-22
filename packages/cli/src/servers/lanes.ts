// The machine's presence on each extra server.
//
// The default server keeps the daemon's own heartbeat and command loops. Each
// extra server gets this one: a beat that registers the machine there with
// that server's token, and a subscription for the commands that server sends
// it (start a session, send keys, stop one). What a lane sends is the
// machine's identity and health and nothing about another server's work, and
// what it takes in is commands about sessions that belong to it:
//
//  - A command that acts on the machine as a whole (restart, update, export a
//    folder, a config write, move a session to a device, ...) is refused with
//    that reason, since a server that is not the machine's default does not
//    run the machine.
//  - A command that names a session, conversation, parent session, folder or
//    tmux pane another server owns is refused (attribute.ts), so a server only
//    ever acts on its own sessions and a folder's sessions only reach the
//    folder's server.
//
// The default server's commands go through the same two checks (boot.ts
// admitCommands), so a session started from the default's web app in a folder
// a rule gives to another server is refused there too, instead of being made
// on the default and synced to the other one.
//
// What a server is shared of this machine's account and machine level data (store.ts `share`, shareOut.ts) rides
// this heartbeat, each category only while the stored list names it, read again at every beat. A start, resume or fork
// that names a profile is admitted only for a server shared `profiles` and a profile among those it was shared, and a
// command that names a saved account of this machine (shareOut.ts ACCOUNT_ARGS) is admitted for no extra server.
//
// What the lane's heartbeat answers about the account (team policy, sync
// settings, permission modes, default models) is for the default server's
// account and is not applied here.

import { postCommandResult } from "../commandResult.js";
import type { Config } from "../config/types.js";
import type { RoutedSync } from "./routedSync.js";
import { attributionRefusal, namedBy, ownIds, STARTS, type PaneFacts } from "./attribute.js";
import { recordedFor } from "./place.js";
import { DEFAULT_SERVER, drivesMachine } from "./rules.js";
import { noSiteMessage } from "./site.js";
import { commandProfileRefusal, inventoryUnreadable, NO_SOURCES, PROFILE_WAIT_MS, ProfileInventoryPendingError, shareFields, type SentState, type ShareSources } from "./shareOut.js";
import { SYNC_ONLY, updateStoredServer } from "./store.js";

export const LANE_BEAT_MS = 30_000;
const LANE_RESUBSCRIBE_MS = 30_000;
const REJECTED_BEAT_MS = 5 * 60_000;

/** Commands an extra server may send: each acts on one session this machine runs for that server. */
export const LANE_COMMANDS = new Set([
  "version", "start_session", "resume_session", "fork_session", "kill_session", "send_keys", "set_permission_mode",
  "escape", "rewind", "rewind_files", "hibernate_session", "retire_on_live", "switch_claude_backend", "quiesce_session", "release_session",
  "drop_start",
]);

const laneConfigs = new WeakMap<object, string>();

/** Whether a config is one a lane built for an extra server's command (not the daemon's own). */
export function isLaneConfig(config: object): boolean {
  return laneConfigs.has(config);
}

/** The server a lane's command config belongs to. */
export function laneServerOf(config: object): string | undefined {
  return laneConfigs.get(config);
}

// Command leases a lane's executor took. The default's are tracked by the
// daemon itself and handed back on a graceful stop, so the next daemon is not
// kept waiting out the server's grace window; a lane's are handed back the same
// way, to the server that granted them, with that server's token. A lease the
// server grants lapses by itself after CLAIM_LEASE_MS, so an entry older than
// that is not worth a request.
export const CLAIM_LEASE_MS = 120_000;
const MAX_HELD_LANE_CLAIMS = 500;
/** How many refused command ids a lane process remembers, so a refusal is reported once while its command stays pending. */
export const MAX_REFUSED_COMMANDS = 500;
const heldLaneClaims = new Map<string, { server: string; at: number }>();

/** Record that a lane's command config holds the lease on `commandId`. */
export function holdLaneClaim(config: object, commandId: string, now: number = Date.now()): void {
  const server = laneConfigs.get(config);
  if (!server) return;
  for (const [id, held] of heldLaneClaims) if (now - held.at >= CLAIM_LEASE_MS) heldLaneClaims.delete(id);
  if (heldLaneClaims.size >= MAX_HELD_LANE_CLAIMS) heldLaneClaims.delete(heldLaneClaims.keys().next().value as string);
  heldLaneClaims.set(commandId, { server, at: now });
}

/**
 * Hand back every lane lease still live, each to its own server with its own
 * token, bounded hard like the default's release. A command already reported
 * carries an executed_at there, and the server refuses to release one of
 * those, so a lease whose command finished is a harmless no-op. Returns how
 * many were released.
 */
export async function releaseLaneClaims(routed: Pick<RoutedSync, "laneEntry">, who: { deviceId: string; bootId: string }, budgetMs = 1_500, now: number = Date.now()): Promise<number> {
  const live = [...heldLaneClaims].filter(([, held]) => now - held.at < CLAIM_LEASE_MS);
  heldLaneClaims.clear();
  const released = await Promise.all(live.map(async ([commandId, held]) => {
    const entry = routed.laneEntry(held.server);
    const token = entry?.token();
    if (!entry?.site || !token) return false;
    try {
      const response = await fetch(`${entry.site}/cli/command-claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(budgetMs),
        body: JSON.stringify({ api_token: token, command_id: commandId, boot_id: who.bootId, device_id: who.deviceId, release: true }),
      });
      return response.ok && ((await response.json()) as { released?: boolean } | null)?.released === true;
    } catch {
      return false;
    }
  }));
  return released.filter(Boolean).length;
}

export type LaneCommand = { id: string; command: string; args?: string };

export type LaneDeps = {
  routed: RoutedSync;
  /** The machine's identity and health as every beat carries it: version, platform, pid, device id and label, boot id. */
  machine: (server: string) => Promise<Record<string, unknown>>;
  /** config.json as the daemon reads it, for the settings a command handler reads. */
  defaultConfig: () => Config | null;
  /** The daemon's own batch executor, handed a config that names this lane's server. */
  execute: (cmds: LaneCommand[], config: Config, source: string) => Promise<void>;
  rules: () => ReadonlyArray<{ path_prefix: string; server: string }>;
  home: () => string;
  defaultUrl: () => string | undefined;
  log: (line: string) => void;
  /** What the collectors hold of this machine, for the categories a server is shared (shareOut.ts). Absent: nothing to share. */
  share?: ShareSources;
  /** The clock a command's wait for an uncollected profile inventory runs on (tests replace it). */
  now?: () => number;
};

/** Why `server` may not run `cmd`, or null when it may. `panes` is what tmux said about the panes it names (attribute.ts paneTargets). */
export function commandRefusal(deps: Pick<LaneDeps, "routed" | "rules" | "home">, server: string, cmd: LaneCommand, panes?: ReadonlyMap<string, readonly PaneFacts[]>, recorded?: readonly string[]): string | null {
  if (server !== DEFAULT_SERVER && !LANE_COMMANDS.has(cmd.command)) return `${cmd.command} acts on the whole machine, which only the default server runs: it is not available from server ${server}`;
  const entry = server === DEFAULT_SERVER ? undefined : deps.routed.laneEntry(server);
  if (server !== DEFAULT_SERVER && !entry) return `${cmd.command} is not run: server ${server} is not stored on this machine or cannot take effect (cast server ls)`;
  const mode = entry?.mode;
  if (!drivesMachine(mode) && cmd.command !== "version") {
    return mode === SYNC_ONLY
      ? `${cmd.command} is not run: server ${server} is sync-only on this machine, so it syncs its sessions and does not drive them`
      : `${cmd.command} is held: server ${server} has a mode this machine does not know, so none of its commands run`;
  }
  return attributionRefusal({ ledger: deps.routed.ledger, rules: deps.rules(), held: deps.routed.held(), heldAll: deps.routed.heldAll(), problem: deps.routed.problem(), home: deps.home(), panes, recorded }, server, cmd);
}

/** Bind what an admitted command names to the server that sent it: its conversation, and for a start its session and the folder it was placed in. */
export function pinCommand(routed: Pick<RoutedSync, "ledger">, server: string, cmd: LaneCommand): void {
  const { conversation, session } = ownIds(cmd);
  if (conversation || (session && STARTS.has(cmd.command))) routed.ledger.pin(STARTS.has(cmd.command) ? session : undefined, conversation, server, STARTS.has(cmd.command) ? namedBy(cmd).places[0] || undefined : undefined);
}

/** The stop function of the running lanes, and `beatNow`: one lane's heartbeat at once, the very function its timer calls (tests drive a second beat with it). */
export type LanesHandle = (() => void) & { beatNow: (server: string) => Promise<void> };

export function startServerLanes(deps: LaneDeps): LanesHandle {
  const timers = new Set<ReturnType<typeof setInterval | typeof setTimeout>>();
  const unsubs = new Map<string, () => void>();
  /** The lanes in motion, each with what stops it, and the address and sign-in it was started with. */
  const running = new Map<string, () => void>();
  const started = new Map<string, string>();
  const refused = new Set<string>();
  /** Remember that a command was refused. The oldest memory goes first once there are MAX_REFUSED_COMMANDS, so a long-lived daemon does not grow it for ever: a command still pending then is answered again, which costs one more report. */
  const noteRefused = (id: string): void => {
    if (refused.size >= MAX_REFUSED_COMMANDS) refused.delete(refused.keys().next().value as string);
    refused.add(id);
  };
  /** The commands held for an inventory that is not collected yet, and when each was first held. */
  const waiting = new Map<string, number>();
  const sent = new Map<string, SentState>();
  const warned = new Set<string>();
  let stopped = false;

  const laneConfig = (name: string, token: string): Config => {
    const entry = deps.routed.laneEntry(name)!;
    const { web_url: _defaults, ...rest } = deps.defaultConfig() ?? ({} as Config);
    // The default's own web address is not this server's: a lane has its own, or none.
    const config: Config = { ...rest, convex_url: entry.url, site_url: entry.site, auth_token: token, user_id: entry.userId, team_id: entry.teamId, ...(entry.webUrl ? { web_url: entry.webUrl } : {}) };
    laneConfigs.set(config, name);
    return config;
  };

  const run = async (name: string, cmds: LaneCommand[], source: string): Promise<void> => {
    const entry = deps.routed.laneEntry(name);
    const token = entry?.token();
    if (!entry?.site || !token || !Array.isArray(cmds) || cmds.length === 0) return;
    const ok: LaneCommand[] = [];
    for (const cmd of cmds) {
      const why = commandRefusal(deps, name, cmd, undefined, await recordedFor(deps.routed.ledger, cmd, deps.home()));
      if (why) {
        waiting.delete(cmd.id);
        if (refused.has(cmd.id)) continue;
        noteRefused(cmd.id);
        deps.log(`[SERVERS] ${name}: ${cmd.command} refused: ${why}`);
        await postCommandResult(entry.site, token, cmd.id, undefined, why).catch(() => {});
        continue;
      }
      let unshared: string | null;
      try {
        unshared = await commandProfileRefusal(name, entry.share, deps.share ?? NO_SOURCES, cmd);
      } catch (err) {
        if (!(err instanceof ProfileInventoryPendingError)) throw err;
        // Not an answer yet: the command stays pending at its server and comes again with the next beat, once the profiles are collected.
        const since = waiting.get(cmd.id) ?? (deps.now ?? Date.now)();
        if (!waiting.has(cmd.id)) { waiting.set(cmd.id, since); deps.log(`[SERVERS] ${name}: ${cmd.command} waits: ${err.message}`); }
        // An inventory that stays uncollected is an answer after all: the profiles cannot be read, and a command is not held for ever.
        if ((deps.now ?? Date.now)() - since < PROFILE_WAIT_MS) continue;
        unshared = `${cmd.command} is not run: ${inventoryUnreadable(name, err.agent)}`;
      }
      if (unshared) {
        waiting.delete(cmd.id);
        if (refused.has(cmd.id)) continue;
        noteRefused(cmd.id);
        deps.log(`[SERVERS] ${name}: ${cmd.command} refused: ${unshared}`);
        await postCommandResult(entry.site, token, cmd.id, undefined, unshared).catch(() => {});
        continue;
      }
      waiting.delete(cmd.id);
      pinCommand(deps.routed, name, cmd);
      ok.push(cmd);
    }
    if (ok.length > 0) await deps.execute(ok, laneConfig(name, token), `${source}:${name}`);
  };

  const beat = async (name: string): Promise<void> => {
    const entry = deps.routed.laneEntry(name);
    const token = entry?.token();
    if (!entry) return;
    if (!token) {
      if (!warned.has(name)) { warned.add(name); deps.log(`[SERVERS] ${name}: not signed in, so this machine is not registered there. Run: cast server login ${name}`); }
      return;
    }
    if (!entry.site) {
      if (!warned.has(name)) { warned.add(name); deps.log(`[SERVERS] ${noSiteMessage(name, entry.url)}`); }
      return;
    }
    try {
      // The share list is the stored entry's as it is now, so a category removed stops with this beat and one added starts with it.
      const state = sent.get(name) ?? new Map();
      sent.set(name, state);
      const shared = await shareFields(entry.share, deps.share ?? NO_SOURCES, state);
      const body = JSON.stringify({ api_token: token, ...(await deps.machine(name)), ...shared.fields });
      const response = await fetch(`${entry.site}/cli/heartbeat`, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000), body });
      if (response.status === 401) { deps.routed.noteRejected(name); return; }
      if (!response.ok) { deps.log(`[SERVERS] ${name}: heartbeat failed: ${response.status}`); return; }
      deps.routed.noteAccepted(name);
      shared.commit();
      const data = (await response.json()) as { commands?: LaneCommand[]; team_id?: string | null };
      if (typeof data.team_id === "string" && data.team_id !== entry.teamId) {
        if (updateStoredServer(name, { team_id: data.team_id }, undefined, deps.defaultUrl())) (entry as { teamId?: string }).teamId = data.team_id;
      }
      if (data.commands?.length) await run(name, data.commands, "HEARTBEAT");
    } catch (err) {
      deps.log(`[SERVERS] ${name}: heartbeat error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const subscribe = (name: string): void => {
    if (stopped || !running.has(name) || unsubs.has(name)) return;
    const entry = deps.routed.laneEntry(name);
    const token = entry?.token();
    if (!entry || !token) return;
    const again = (): void => {
      unsubs.get(name)?.();
      unsubs.delete(name);
      const t = setTimeout(() => { timers.delete(t); if (!deps.routed.isRejected(name)) subscribe(name); }, LANE_RESUBSCRIBE_MS);
      t.unref?.();
      timers.add(t);
    };
    try {
      const client = deps.routed.service(name).getSubscriptionClient();
      deps.machine(name).then((m) => {
        if (stopped) return;
        unsubs.set(name, client.onUpdate("users:getMyPendingCommands" as any, { api_token: token, device_id: m.device_id, boot_id: m.boot_id }, (cmds: LaneCommand[]) => { void run(name, cmds ?? [], "SUBSCRIPTION"); }, again));
      }).catch(again);
    } catch {
      again();
    }
  };

  const startLane = (name: string): void => {
    let last = 0;
    const tick = (): void => {
      const wait = deps.routed.isRejected(name) ? REJECTED_BEAT_MS : LANE_BEAT_MS;
      if (Date.now() - last < wait - 1_000) return;
      last = Date.now();
      void beat(name);
    };
    const t = setInterval(tick, LANE_BEAT_MS);
    t.unref?.();
    timers.add(t);
    running.set(name, () => {
      clearInterval(t);
      timers.delete(t);
      try { unsubs.get(name)?.(); } catch { /* already gone */ }
      unsubs.delete(name);
    });
    tick();
    subscribe(name);
  };

  const fingerprint = (name: string): string => {
    const entry = deps.routed.laneEntry(name);
    return entry ? `${entry.url}\0${entry.site ?? ""}\0${entry.token() ?? ""}\0${entry.userId ?? ""}` : "";
  };

  /** Make the lanes in motion the ones the stored servers name now: start an added server's, stop a removed one's, restart one whose address or sign-in changed. */
  const sync = (): void => {
    if (stopped) return;
    const wanted = new Set(deps.routed.laneNames());
    for (const [name, stop] of [...running]) {
      if (wanted.has(name) && started.get(name) === fingerprint(name)) continue;
      stop();
      running.delete(name);
      started.delete(name);
      sent.delete(name);
      warned.delete(name);
      if (!wanted.has(name)) deps.log(`[SERVERS] ${name}: no longer stored, its lane stopped`);
    }
    for (const name of wanted) {
      if (running.has(name)) continue;
      started.set(name, fingerprint(name));
      startLane(name);
    }
  };

  sync();
  const unwatch = deps.routed.onReload(sync);
  const stop = (): void => {
    stopped = true;
    unwatch();
    for (const t of timers) clearTimeout(t as ReturnType<typeof setTimeout>);
    for (const u of unsubs.values()) { try { u(); } catch { /* already gone */ } }
  };
  return Object.assign(stop, { beatNow: beat });
}
