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
//  - A command for a conversation pinned to another server is refused.
//  - A command that starts a session in a folder some other server's rule owns
//    is refused, so a folder's sessions only ever reach the folder's server.
//
// The default server's commands go through the same two checks (boot.ts
// admitCommands), so a session started from the default's web app in a folder
// a rule gives to another server is refused there too, instead of being made
// on the default and synced to the other one.
//
// What the lane's heartbeat answers about the account (team policy, sync
// settings, permission modes, default models) is for the default server's
// account and is not applied here.

import { postCommandResult } from "../commandResult.js";
import type { Config } from "../config/types.js";
import type { RoutedSync } from "./routedSync.js";
import { DEFAULT_SERVER, folderIsRuled, resolveServerForFolder } from "./rules.js";
import { updateStoredServer } from "./store.js";

export const LANE_BEAT_MS = 30_000;
const LANE_RESUBSCRIBE_MS = 30_000;
const REJECTED_BEAT_MS = 5 * 60_000;

/** Commands an extra server may send: each acts on one session this machine runs for that server. */
export const LANE_COMMANDS = new Set([
  "status", "version", "start_session", "resume_session", "fork_session", "kill_session", "send_keys", "set_permission_mode",
  "escape", "rewind", "rewind_files", "hibernate_session", "retire_on_live", "switch_claude_backend", "quiesce_session", "release_session",
]);

/** The commands that begin a session, whose folder decides the server. */
const STARTS = new Set(["start_session", "resume_session", "fork_session"]);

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
    if (!entry || !token) return false;
    try {
      const response = await fetch(`${siteOf(entry.url)}/cli/command-claim`, {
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
};

const siteOf = (url: string): string => url.replace(".cloud", ".site");

function argsOf(cmd: LaneCommand): Record<string, unknown> {
  try {
    const parsed = cmd.args ? JSON.parse(cmd.args) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Why `server` may not run `cmd`, or null when it may. The owner a conversation is pinned to comes first, the folder's rule only for a start that names no known conversation. */
export function commandRefusal(deps: Pick<LaneDeps, "routed" | "rules" | "home">, server: string, cmd: LaneCommand): string | null {
  if (server !== DEFAULT_SERVER && !LANE_COMMANDS.has(cmd.command)) return `${cmd.command} acts on the whole machine, which only the default server runs: it is not available from server ${server}`;
  const args = argsOf(cmd);
  const conversation = typeof args.conversation_id === "string" ? args.conversation_id : undefined;
  const owner = conversation ? deps.routed.ledger.serverOfConversation(conversation) : undefined;
  if (owner && owner !== server) return `conversation ${conversation!.slice(0, 12)} syncs to server ${owner}, not ${server}: one session, one server`;
  if (owner || !STARTS.has(cmd.command)) return null;
  const folder = typeof args.project_path === "string" && args.project_path ? args.project_path : deps.home();
  if (deps.routed.heldAll()) return `${deps.routed.problem()}, so ${folder} cannot be matched to a server and no session starts there until it is fixed: cast server ls`;
  const ruled = resolveServerForFolder(deps.rules(), folder);
  if (ruled === server && deps.routed.held() && folderIsRuled(deps.rules(), folder)) return `${folder} is under a server rule, and the server rules cannot be applied (${deps.routed.problem()}): cast server ls`;
  const where = ruled === DEFAULT_SERVER ? "the default server" : `server ${ruled}`;
  return ruled === server ? null : `${folder} is set to ${where}, so ${server === DEFAULT_SERVER ? "the default server" : server} cannot start a session there. Set it with: cast server rule add ${folder} ${server}`;
}

export function startServerLanes(deps: LaneDeps): () => void {
  const timers = new Set<ReturnType<typeof setInterval | typeof setTimeout>>();
  const unsubs = new Map<string, () => void>();
  /** The lanes in motion, each with what stops it, and the address and sign-in it was started with. */
  const running = new Map<string, () => void>();
  const started = new Map<string, string>();
  const refused = new Set<string>();
  const warned = new Set<string>();
  let stopped = false;

  const laneConfig = (name: string, token: string): Config => {
    const entry = deps.routed.laneEntry(name)!;
    const config: Config = { ...(deps.defaultConfig() ?? {}), convex_url: entry.url, auth_token: token, user_id: entry.userId, team_id: entry.teamId };
    laneConfigs.set(config, name);
    return config;
  };

  const run = async (name: string, cmds: LaneCommand[], source: string): Promise<void> => {
    const entry = deps.routed.laneEntry(name);
    const token = entry?.token();
    if (!entry || !token || !Array.isArray(cmds) || cmds.length === 0) return;
    const ok: LaneCommand[] = [];
    for (const cmd of cmds) {
      const why = commandRefusal(deps, name, cmd);
      if (why) {
        if (refused.has(cmd.id)) continue;
        refused.add(cmd.id);
        deps.log(`[SERVERS] ${name}: ${cmd.command} refused: ${why}`);
        await postCommandResult(siteOf(entry.url), token, cmd.id, undefined, why).catch(() => {});
        continue;
      }
      const conversation = argsOf(cmd).conversation_id;
      if (typeof conversation === "string") deps.routed.ledger.pin(undefined, conversation, name);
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
    try {
      const body = JSON.stringify({ api_token: token, ...(await deps.machine(name)) });
      const response = await fetch(`${siteOf(entry.url)}/cli/heartbeat`, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15_000), body });
      if (response.status === 401) { deps.routed.noteRejected(name); return; }
      if (!response.ok) { deps.log(`[SERVERS] ${name}: heartbeat failed: ${response.status}`); return; }
      deps.routed.noteAccepted(name);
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
    return entry ? `${entry.url}\0${entry.token() ?? ""}\0${entry.userId ?? ""}` : "";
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
  return () => {
    stopped = true;
    unwatch();
    for (const t of timers) clearTimeout(t as ReturnType<typeof setTimeout>);
    for (const u of unsubs.values()) { try { u(); } catch { /* already gone */ } }
  };
}
