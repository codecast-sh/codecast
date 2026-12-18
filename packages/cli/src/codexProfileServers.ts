// One Codex app-server process per profile home, beside the machine's own.
//
// Codex keeps its login, config and threads in CODEX_HOME, so a session under a
// profile runs in a server started with that profile's home, and its thread
// can only be resumed by a server of the same home. A conversation that has a
// profile never reaches the machine's own server unless the profile IS the
// account signed in there: a profile that cannot be resolved or started is an
// error, not a fallback.

import * as fs from "fs";
import * as path from "path";
import { codexHomeProbesEnded } from "./codexUsage.js";
import { CodexAppServer, type CodexAppServerOptions } from "./codexAppServer.js";
import { collectCodexProfileHomes, onCodexProfileHomes } from "./codexProfileInventory.js";
import { CodexProfileUnavailableError, type ResolvedCodexProfile } from "./codexProfileLaunch.js";
import type { CodexHomePin } from "./profileShared.js";

const START_TIMEOUT_MS = 20_000;
/** A server nobody has asked for or bound a conversation to for this long, with
 *  no live thread, is stopped at the next inventory refresh. */
const IDLE_MS = 10 * 60_000;

export const profileServerMessage = (profileId: string): string =>
  `Codex profile "${profileId}" could not be started on this machine. Check that codex runs under it, then try again.`;

/** The profile's server could not be brought up. The message names the id only.
 *  Not terminal for a message: the next delivery tries again, and the profile
 *  is still never swapped for the machine's own login. */
export class CodexProfileServerError extends Error {
  constructor(profileId: string) {
    super(profileServerMessage(profileId));
    this.name = "CodexProfileServerError";
  }
}

/** Why a server's live threads were let go: its home moved (the account signed
 *  in or out of the machine's own home), its profile is gone, or nobody used it. */
export type RetireReason = "moved" | "gone" | "idle";

export interface CodexProfileServersOptions {
  /** The conversation has a live thread. */
  live?: (conversationId: string) => boolean;
  /** Called, before the server is stopped, with the conversations that had a
   *  live thread in it, so their registrations go with it. */
  retire?: (conversationIds: string[], reason: RetireReason, profileId: string) => void;
  now?: () => number;
  /** How long a usage probe in the profile's home may keep the server waiting before it is killed. */
  probeWaitMs?: number;
}

/** `retiring` is set while the server drains for a stop: it takes no new turn from then on. */
type Entry = { home: string; server: CodexAppServer; touchedAt: number; retiring?: Promise<void> };

export class CodexProfileServers {
  private entries = new Map<string, Entry>();
  private bound = new Map<string, CodexHomePin>();

  constructor(
    private readonly create: (profile: { id: string; home: string }) => CodexAppServer,
    private readonly opts: CodexProfileServersOptions = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** The profile's running server, started now if there is none. A server made
   *  for another home (the profile's account moved between the machine's login
   *  and its own snapshot) is replaced, and its threads retired first. Null
   *  when it does not come up. */
  async ensure(profile: Pick<ResolvedCodexProfile, "id" | "home">): Promise<CodexAppServer | null> {
    let entry = this.entries.get(profile.id);
    if (entry?.retiring) {
      // On its way out (for whatever reason): wait for the stop, then start the profile's next server.
      await entry.retiring;
      entry = this.entries.get(profile.id);
    }
    if (entry && path.resolve(entry.home) !== path.resolve(profile.home)) {
      await this.stopWhenIdle(profile.id, "moved");
      entry = this.entries.get(profile.id);
    }
    if (!entry) {
      entry = { home: profile.home, server: this.create({ id: profile.id, home: profile.home }), touchedAt: this.now() };
      this.entries.set(profile.id, entry);
    }
    entry.touchedAt = this.now();
    const { server } = entry;
    if (server.binaryMissing) return null;
    if (server.running) return server;
    // A usage probe may be running its own app-server in this home: it has ended (killed, if it would not) before the profile's server starts.
    const probing = codexHomeProbesEnded(profile.home, this.opts.probeWaitMs);
    if (probing) {
      await probing;
      if (server.binaryMissing) return null;
      if (server.running) return server;
    }
    server.start();
    return await new Promise<CodexAppServer | null>((resolve) => {
      const done = (value: CodexAppServer | null): void => {
        clearTimeout(timer);
        server.off("ready", onReady);
        server.off("binaryNotFound", onMissing);
        resolve(value);
      };
      const onReady = (): void => done(server);
      const onMissing = (): void => done(null);
      const timer = setTimeout(() => done(server.running ? server : null), START_TIMEOUT_MS);
      server.on("ready", onReady);
      server.on("binaryNotFound", onMissing);
      if (server.running) done(server);
    });
  }

  /** The conversation now runs under `pin`'s profile in that home, or under
   *  none (null). */
  bind(conversationId: string, pin: CodexHomePin | null): void {
    if (!pin) {
      this.bound.delete(conversationId);
      return;
    }
    this.bound.set(conversationId, pin);
    const entry = this.entries.get(pin.id);
    if (entry) entry.touchedAt = this.now();
  }

  pinOf(conversationId: string): CodexHomePin | undefined {
    return this.bound.get(conversationId);
  }

  profileOf(conversationId: string): string | undefined {
    return this.bound.get(conversationId)?.id;
  }

  /** The server a profile conversation's live thread runs in: the profile's
   *  own, or undefined when the conversation runs in the machine's home. */
  serverOf(conversationId: string): CodexAppServer | undefined {
    const pin = this.bound.get(conversationId);
    return pin?.home === "profile" ? this.entries.get(pin.id)?.server : undefined;
  }

  /** The drain the conversation's profile server is in, if it is on its way out. A turn started on it
   *  would be cut by the stop, so a new operation waits for this and then looks again where it belongs. */
  drainOf(conversationId: string): Promise<void> | undefined {
    const pin = this.bound.get(conversationId);
    return pin?.home === "profile" ? this.entries.get(pin.id)?.retiring : undefined;
  }

  /** For the usage probe: how to read a profile's rate limits through its server in the pool, undefined when it has
   *  none. A probe starts its own `codex app-server` in the home it asks about and can rotate the grant's refresh
   *  token, so it must not run beside the pool's: it reads through this one (null while the server is not up). */
  rateLimitReader(profileId: string): (() => Promise<unknown | null>) | undefined {
    const server = this.entries.get(profileId)?.server;
    return server && (() => (server.running ? server.rateLimitsRead() : Promise.resolve(null)));
  }

  all(): CodexAppServer[] {
    return [...this.entries.values()].map((entry) => entry.server);
  }

  /** Stops the profile's server, if there is one. Its conversations stop being
   *  bound to it and the ones with a live thread are retired, before the stop,
   *  so none is left registered on a process that is gone. */
  stop(profileId: string, reason: RetireReason): void {
    const entry = this.entries.get(profileId);
    const mine = [...this.bound].filter(([, pin]) => pin.id === profileId && pin.home === "profile").map(([id]) => id);
    for (const id of mine) this.bound.delete(id);
    this.entries.delete(profileId);
    if (!entry) return;
    const live = this.opts.live;
    const gone = live ? mine.filter(live) : mine;
    if (gone.length) this.opts.retire?.(gone, reason, profileId);
    entry.server.stop();
  }

  /** stop, after the server's in-flight turns finish (the wait a login restart makes). A turn that
   *  outlasts it is cut: the account must not run in two homes. From the first call on the server is
   *  retiring (drainOf, ensure): it takes no new turn. A second call joins the same drain, and another
   *  call that stopped the server meanwhile leaves nothing to do. */
  stopWhenIdle(profileId: string, reason: RetireReason): Promise<void> {
    const entry = this.entries.get(profileId);
    if (!entry) return Promise.resolve();
    entry.retiring ??= (async () => {
      await Promise.resolve().then(() => entry.server.drainTurns()).catch(() => {}); // a drain that fails still ends in the stop
      if (this.entries.get(profileId) === entry) this.stop(profileId, reason);
    })();
    return entry.retiring;
  }

  /** Brings the servers in step with the profiles found on disk: a server whose
   *  profile is gone is stopped, one whose home moved is stopped once its turns
   *  finish, and so is one with no live thread that nobody has used for a while.
   *  The gone ones go first and the drains run side by side, so a server that
   *  must stop is not kept running behind another's wait. */
  async reconcile(found: ReadonlyArray<{ id: string; home: string }>): Promise<void> {
    const drains: Promise<void>[] = [];
    for (const [id, entry] of [...this.entries]) {
      const now = found.find((profile) => profile.id === id);
      if (!now) this.stop(id, "gone");
      else if (path.resolve(now.home) !== path.resolve(entry.home)) drains.push(this.stopWhenIdle(id, "moved"));
      else if (this.now() - entry.touchedAt >= IDLE_MS && ![...this.bound].some(([conversationId, pin]) => pin.id === id && pin.home === "profile" && (this.opts.live?.(conversationId) ?? true))) drains.push(this.stopWhenIdle(id, "idle"));
    }
    await Promise.all(drains);
  }

  stopAll(): void {
    for (const { server } of this.entries.values()) server.stop();
    this.entries.clear();
    this.bound.clear();
  }
}

/**
 * The server a conversation's next thread operation belongs to.
 * - `profile` given: the profile's server, or the machine's own when the profile is the
 *   account signed in there (null: a start that named none, so the machine's own).
 * - a conversation with a live thread: the server that thread runs in.
 * - otherwise the conversation's profile is resolved now (from this machine's record of
 *   its thread, else the server row), because this is where a process would be started.
 * Throws when a profile cannot be resolved or started: the machine's own login
 * is never a substitute. Null when the machine's own server is not up.
 */
export async function selectCodexServer(deps: {
  pool: CodexProfileServers;
  main: () => CodexAppServer | null;
  /** The conversation has a live thread, in whichever server. */
  live: (conversationId: string) => boolean;
  resolve: (conversationId: string) => Promise<ResolvedCodexProfile | null>;
  /** Before a profile gets a server of its own: the machine's server drops a
   *  login it no longer holds, so one account never runs in both homes. */
  settleMain?: () => Promise<unknown>;
}, conversationId: string | undefined, profile?: ResolvedCodexProfile | null): Promise<CodexAppServer | null> {
  const { pool } = deps;
  const startUnder = async (resolved: ResolvedCodexProfile): Promise<CodexAppServer> => {
    let server: CodexAppServer | null;
    if (resolved.homeKind === "machine") {
      // The account is signed in to the machine's own home and runs there. A
      // server of its own, from when it was not, goes first: two processes
      // must never rotate one refresh token.
      await pool.stopWhenIdle(resolved.id, "moved");
      await deps.settleMain?.(); // the machine's server may still hold the login it had before
      server = deps.main();
    } else {
      await deps.settleMain?.();
      server = await pool.ensure(resolved);
    }
    if (!server) throw new CodexProfileServerError(resolved.id);
    if (conversationId) {
      pool.bind(conversationId, { id: resolved.id, home: resolved.homeKind });
    }
    return server;
  };
  if (profile !== undefined) {
    if (profile) return await startUnder(profile);
    if (conversationId) pool.bind(conversationId, null);
    return deps.main();
  }
  if (!conversationId) return deps.main();
  if (deps.live(conversationId)) {
    // A server on its way out takes no new turn: wait for the stop and look again, so a thread it
    // had is resumed where its profile runs now (never on the machine's own login).
    const draining = pool.drainOf(conversationId);
    await draining;
    if (deps.live(conversationId) && (!draining || pool.serverOf(conversationId))) return pool.serverOf(conversationId) ?? deps.main();
  }
  const resolved = await deps.resolve(conversationId);
  if (resolved) return await startUnder(resolved);
  pool.bind(conversationId, null);
  return deps.main();
}

// What a server emits about its threads. The daemon handles these on its own
// server's emitter, so a profile server's are forwarded there and every
// handler serves both. ready, exited, closed, error and binaryNotFound are
// about the process itself and stay with the server that emitted them.
const THREAD_EVENTS = [
  "approvalRequested", "commandOutputDelta", "fileChangeDelta", "itemCompleted", "itemStarted", "messageDelta",
  "policyConfirmed", "policyInvalidated", "statusChanged", "threadNameUpdated", "threadStarted", "turnCompleted", "turnStarted",
] as const;

export function forwardCodexEvents(from: CodexAppServer, to: CodexAppServer): void {
  for (const event of THREAD_EVENTS) from.on(event, (...args: unknown[]) => { to.emit(event, ...args); });
}

/** A line from a profile's server, tagged with the profile id. The home is
 *  local, so wherever it shows up in a line it is replaced, under the name it
 *  was given and under its resolved one (a temp home under /var is /private/var
 *  to the process that reports it). */
export function profileServerLog(log: (line: string) => void, profile: { id: string; home: string }): (line: string) => void {
  return (line) => {
    let real: string | undefined;
    try { real = fs.realpathSync(profile.home); } catch { /* the home is gone: only its given name can show up */ }
    // The resolved path first: the given one can be a tail of it.
    if (real && real !== profile.home) line = line.split(real).join("<home>");
    return log(line.split(profile.home).join("<home>").replace(/^\[codex-app-server\]/, `[codex-app-server:${profile.id}]`));
  };
}

/** Ties a profile's server to the daemon: its thread events reach the daemon's
 *  handlers, a ready server wakes the recovery queue, and an exit retires the
 *  threads that were running in it (and only those). */
export function wireProfileServer(server: CodexAppServer, profile: { id: string; home: string }, deps: {
  main: () => CodexAppServer | null;
  onReady: () => void;
  retireThreadsOf: (server: CodexAppServer) => void;
  log: (line: string) => void;
}): CodexAppServer {
  const main = deps.main();
  if (main) forwardCodexEvents(server, main);
  server.on("ready", deps.onReady);
  server.on("exited", () => deps.retireThreadsOf(server));
  // A Codex error can quote the profile's home (a path it could not read): it goes through the same filter as every other line.
  const log = profileServerLog(deps.log, profile);
  server.on("error", (err: Error) => log(`[codex-app-server:${profile.id}] error: ${err.message}`));
  return server;
}

/** The pool the daemon runs profile servers from: each is a CodexAppServer of
 *  the daemon's own kind, started under the profile's home and wired in as
 *  wireProfileServer says, and the pool is kept in step with the profiles found
 *  at every inventory refresh. */
export function createCodexProfilePool(deps: {
  options: () => CodexAppServerOptions;
  main: () => CodexAppServer | null;
  log: (line: string) => void;
  onReady: () => void;
  live: (conversationId: string) => boolean;
  /** Takes the live threads of the conversations `owns` picks out of the daemon's registrations. */
  retireThreads: (owns: (conversationId: string) => boolean) => void;
  sessionError: (conversationId: string, message: string) => void;
}): CodexProfileServers {
  const pool: CodexProfileServers = new CodexProfileServers((profile) => wireProfileServer(
    new CodexAppServer({ ...deps.options(), log: profileServerLog(deps.log, profile), codexHome: profile.home }),
    profile,
    { main: deps.main, onReady: deps.onReady, log: deps.log, retireThreadsOf: (server) => deps.retireThreads((id) => pool.serverOf(id) === server) },
  ), {
    live: deps.live,
    retire: (ids, reason, profileId) => {
      deps.retireThreads((id) => ids.includes(id));
      // A profile that is gone says so on each session, the way a message to it would.
      if (reason === "gone") for (const id of ids) deps.sessionError(id, new CodexProfileUnavailableError(profileId).message);
    },
  });
  onCodexProfileHomes((homes) => { pool.reconcile(homes.map(({ profile, home }) => ({ id: profile.id, home }))).catch((err) => deps.log(`[codex-app-server] profile reconcile failed: ${err instanceof Error ? err.message : String(err)}`)); });
  return pool;
}

/** Brings the pool in step with the profiles on this machine's disk. Nothing to do with no pool server,
 *  and a profile index that cannot be read leaves the servers as they are (never a reason to stop them).
 *  Never throws: it runs ahead of a delivery. */
export async function reconcileProfileServers(pool: CodexProfileServers | null, log: (line: string) => void, collect: typeof collectCodexProfileHomes = collectCodexProfileHomes): Promise<void> {
  if (!pool?.all().length) return;
  try {
    await pool.reconcile((await collect()).map(({ profile, home }) => ({ id: profile.id, home })));
  } catch (err) {
    log(`[codex-app-server] profile reconcile skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}
